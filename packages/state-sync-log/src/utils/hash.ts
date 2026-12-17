const C1 = 0x239b961b
const C2 = 0xab0e9789
const C3 = 0x38b34ae5
const C4 = 0xa1e38b93

/** The 32-bit finalizer of MurmurHash3. */
export function fmix(h: number): number {
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  return h ^ (h >>> 16)
}

const HEX: string[] = []
for (let byte = 0; byte < 256; byte++) {
  HEX.push(byte.toString(16).padStart(2, "0"))
}

const hex = (value: number) =>
  HEX[value >>> 24] + HEX[(value >>> 16) & 255] + HEX[(value >>> 8) & 255] + HEX[value & 255]

const unitAt = (text: string, at: number, length: number): number =>
  at < length ? text.charCodeAt(at) : 0

/** Mixes the length and four state words together into the 32-hex-character digest. */
function finish(h1: number, h2: number, h3: number, h4: number, length: number): string {
  h1 ^= length
  h2 ^= length
  h3 ^= length
  h4 ^= length
  h1 = (h1 + h2 + h3 + h4) | 0
  h2 = (h2 + h1) | 0
  h3 = (h3 + h1) | 0
  h4 = (h4 + h1) | 0
  h1 = fmix(h1)
  h2 = fmix(h2)
  h3 = fmix(h3)
  h4 = fmix(h4)
  h1 = (h1 + h2 + h3 + h4) | 0
  h2 = (h2 + h1) | 0
  h3 = (h3 + h1) | 0
  h4 = (h4 + h1) | 0
  return hex(h1) + hex(h2) + hex(h3) + hex(h4)
}

/**
 * A synchronous, non-cryptographic 128-bit hash of a string, as 32 hex characters. It is the
 * MurmurHash3 x86_128 mixing run over UTF-16 code units, two per word. It detects divergence,
 * not forgery (algorithm.md, State chunks).
 */
export function hash128(text: string): string {
  const length = text.length
  let h1 = 0
  let h2 = 0
  let h3 = 0
  let h4 = 0
  for (let i = 0; i < length; i += 8) {
    let k1: number
    let k2: number
    let k3: number
    let k4: number
    if (i + 8 <= length) {
      k1 = text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16)
      k2 = text.charCodeAt(i + 2) | (text.charCodeAt(i + 3) << 16)
      k3 = text.charCodeAt(i + 4) | (text.charCodeAt(i + 5) << 16)
      k4 = text.charCodeAt(i + 6) | (text.charCodeAt(i + 7) << 16)
    } else {
      // the last block, filled with zeros
      k1 = unitAt(text, i, length) | (unitAt(text, i + 1, length) << 16)
      k2 = unitAt(text, i + 2, length) | (unitAt(text, i + 3, length) << 16)
      k3 = unitAt(text, i + 4, length) | (unitAt(text, i + 5, length) << 16)
      k4 = unitAt(text, i + 6, length) | (unitAt(text, i + 7, length) << 16)
    }

    k1 = Math.imul(k1, C1)
    k1 = Math.imul((k1 << 15) | (k1 >>> 17), C2)
    h1 ^= k1
    h1 = (Math.imul((((h1 << 19) | (h1 >>> 13)) + h2) | 0, 5) + 0x561ccd1b) | 0
    k2 = Math.imul(k2, C2)
    k2 = Math.imul((k2 << 16) | (k2 >>> 16), C3)
    h2 ^= k2
    h2 = (Math.imul((((h2 << 17) | (h2 >>> 15)) + h3) | 0, 5) + 0x0bcaa747) | 0
    k3 = Math.imul(k3, C3)
    k3 = Math.imul((k3 << 17) | (k3 >>> 15), C4)
    h3 ^= k3
    h3 = (Math.imul((((h3 << 15) | (h3 >>> 17)) + h4) | 0, 5) + 0x96cd1c35) | 0
    k4 = Math.imul(k4, C4)
    k4 = Math.imul((k4 << 18) | (k4 >>> 14), C1)
    h4 ^= k4
    h4 = (Math.imul((((h4 << 13) | (h4 >>> 19)) + h1) | 0, 5) + 0x32ac3b17) | 0
  }
  return finish(h1, h2, h3, h4, length)
}
