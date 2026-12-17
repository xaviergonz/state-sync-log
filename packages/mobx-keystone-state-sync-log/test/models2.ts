import { observe } from "mobx"
import { type frozen, idProp, Model, model, modelAction, prop, tProp, types } from "mobx-keystone"

@model("cases/Tag")
export class Tag extends Model({
  id: idProp,
  name: tProp(types.string),
}) {}

@model("cases/Card")
export class Card extends Model({
  id: idProp,
  title: tProp(types.string),
  /** Filled in by onInit, so it is not in a snapshot written by a client without models. */
  slug: tProp(types.maybe(types.string)),
  tag: tProp(types.maybe(types.model(Tag))),
  meta: prop<ReturnType<typeof frozen<{ color: string }>> | undefined>(),
}) {
  protected onInit(): void {
    if (this.slug === undefined) this.slug = this.title.toLowerCase()
  }

  @modelAction
  setTitle(title: string): void {
    this.title = title
  }
}

/** A column with no id: its instance cannot be told apart, so it is never reused. */
@model("cases/Column")
export class Column extends Model({
  name: tProp(types.string),
  cards: tProp(types.array(types.model(Card)), () => []),
}) {}

@model("cases/Board")
export class Board extends Model({
  columns: tProp(types.array(types.model(Column)), () => []),
  cards: tProp(types.array(types.model(Card)), () => []),
  count: tProp(types.number, 0),
  extra: prop<Record<string, number>>(() => ({})),
}) {
  /** Keeps `count` equal to the number of cards, from a listener: a reentrant change. */
  keepCount(): () => void {
    return observe(this.cards, () => {
      this.setCount(this.cards.length)
    })
  }

  @modelAction
  setCount(count: number): void {
    this.count = count
  }

  @modelAction
  addCard(title: string): Card {
    const card = new Card({ title })
    this.cards.push(card)
    return card
  }

  @modelAction
  addColumn(name: string, cards: Card[]): void {
    this.columns.push(new Column({ name, cards }))
  }

  @modelAction
  move(from: number, to: number): void {
    const [card] = this.cards.splice(from, 1)
    this.cards.splice(to, 0, card)
  }

  @modelAction
  setExtra(key: string, value: number | undefined): void {
    if (value === undefined) delete this.extra[key]
    else this.extra[key] = value
  }

  @modelAction
  failHalfway(): void {
    this.addCard("kept")
    throw new Error("boom")
  }
}
