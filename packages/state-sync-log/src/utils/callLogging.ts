/**
 * Calls `fn` with `args`. What it throws is logged and goes no further: for code of the
 * application or of a store (a listener, an unsubscribe) that must not break the step that calls
 * it.
 */
export function callLogging<Args extends unknown[]>(
  fn: (...args: Args) => void,
  ...args: Args
): void {
  try {
    fn(...args)
  } catch (error) {
    console.error(error)
  }
}
