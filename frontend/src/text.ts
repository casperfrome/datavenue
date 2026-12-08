/** Approximate display width in Latin-width units, counting CJK/supplementary code points double. */
export function displayWidth(s: string) {
  let units = 0
  for (const ch of s) {
    units += (ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1
  }
  return units
}

/** Shorten to about `max` Latin-width units, counting CJK/supplementary code points double. */
export function clip(s: string, max: number) {
  let units = 0
  let i = 0
  for (const ch of s) {
    units += (ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1
    if (units > max) return s.slice(0, i) + '…'
    i += ch.length
  }
  return s
}
