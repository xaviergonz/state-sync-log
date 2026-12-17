/** Shared UTF-8 encoder and fatal UTF-8 decoder. */
export const utf8Encoder = new TextEncoder()
export const utf8Decoder = new TextDecoder("utf-8", { fatal: true })
