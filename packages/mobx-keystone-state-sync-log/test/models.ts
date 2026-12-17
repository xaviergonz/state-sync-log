import { computed } from "mobx"
import { idProp, Model, model, modelAction, tProp, types } from "mobx-keystone"

@model("todos/Todo")
export class Todo extends Model({
  id: idProp,
  text: tProp(types.string),
  done: tProp(types.boolean, false),
}) {
  @modelAction
  toggle(): void {
    this.done = !this.done
  }

  @modelAction
  setText(text: string): void {
    this.text = text
  }
}

@model("todos/TodoList")
export class TodoList extends Model({
  title: tProp(types.string, "untitled"),
  todos: tProp(types.array(types.model(Todo)), () => []),
}) {
  @computed
  get pending(): number {
    return this.todos.filter((todo) => !todo.done).length
  }

  @modelAction
  add(text: string): Todo {
    const todo = new Todo({ text })
    this.todos.push(todo)
    return todo
  }

  @modelAction
  addFirst(text: string): Todo {
    const todo = new Todo({ text })
    this.todos.unshift(todo)
    return todo
  }

  @modelAction
  insertAt(index: number, text: string): Todo {
    const todo = new Todo({ text })
    this.todos.splice(index, 0, todo)
    return todo
  }

  /** Takes it out and puts it back at the end, as two splices. */
  @modelAction
  moveToEnd(todo: Todo): void {
    this.todos.splice(this.todos.indexOf(todo), 1)
    this.todos.push(todo)
  }

  @modelAction
  setTitle(title: string): void {
    this.title = title
  }

  @modelAction
  remove(todo: Todo): void {
    this.todos.splice(this.todos.indexOf(todo), 1)
  }

  @modelAction
  addMany(texts: string[]): void {
    for (const text of texts) this.todos.push(new Todo({ text }))
  }
}
