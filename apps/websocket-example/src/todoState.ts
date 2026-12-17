import {
  draft,
  failValidation,
  keyedList,
  memoValidation,
  type StateSyncLogDoc,
  type StateSyncLogSchema,
  type StateSyncLogValidate,
  update,
} from "state-sync-log"

export type Todo = { id: string; text: string; done: boolean }
export type TodoState = { todos: Todo[] }

// The document notes what the rules read, and runs them only for a tx that touches some of
// it: ticking a todo runs nothing, and editing a text checks that todo only.
const validTodo = memoValidation((todo: Todo) => {
  if (todo.text.trim() === "") {
    failValidation("a todo needs a text")
  }
})

/**
 * Every client that opens the document runs these rules, the bot too. They must be
 * deterministic: the same state gives the same answer everywhere. A rule that does not hold
 * rejects the tx by throwing, and its message reaches whoever made the edit.
 */
export const validateTodoState: StateSyncLogValidate<TodoState> = (state) => {
  if (state.todos.length > 1000) {
    failValidation("at most 1000 todos")
  }
  state.todos.forEach(validTodo)
}

/**
 * What this code knows of the document: its version (1 when left out) and its rules. A release
 * that changes the rules says `version: 2`; one that changes the shape of the state also gives
 * `migrations: { 2: migrate }` (see `docs/09-versions.md`).
 */
export const todoSchema: StateSyncLogSchema<TodoState> = {
  validate: validateTodoState,
}

/**
 * Removes the done todos in one tx. By key: if somebody moved the list meanwhile, each removal
 * still takes the todo that was seen, and not whatever is now in its position.
 */
export function archiveDoneTodos(doc: StateSyncLogDoc<TodoState>): number {
  const done = doc.getState().todos.filter((todo) => todo.done)
  update(() => {
    const todos = keyedList(draft(doc).todos, "id")
    for (const todo of done) todos.remove(todo.id)
  })
  return done.length
}
