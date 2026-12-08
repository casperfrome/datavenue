/** Locate a `*` in a SELECT list and lay its column expansion out in the project's leading-comma style. */

interface Token {
  kind: 'word' | 'quoted' | 'string' | 'sym'
  /** Identifier value: unquoted for backticks, as written otherwise. */
  value: string
  start: number
  end: number
  depth: number
}

/** One FROM/JOIN source; `name` is null when its columns cannot come from a dataset. */
export interface StarSource {
  name: string | null
  alias: string | null
  reason?: 'subquery' | 'cte' | 'lateral'
}

export interface StarInfo {
  /** The replaced item: from the qualifier (if any) through the `*`. */
  start: number
  end: number
  /** `t` in `t.*`, unquoted; null for a bare `*`. */
  qualifier: string | null
  sources: StarSource[]
  /** Offsets of the owning SELECT (start) and of the keyword the list starts after (SELECT, DISTINCT or ALL). */
  selectStart: number
  selectEnd: number
  /** Start of the comma before the item; null when the item is the list's first. */
  commaStart: number | null
  fromStart: number
}

const TERMINATORS = new Set(['WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS',
  'WINDOW', 'QUALIFY', 'CLUSTER', 'DISTRIBUTE', 'SORT'])
const NOT_ALIAS = new Set([...TERMINATORS, 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'FULL', 'CROSS', 'OUTER', 'SEMI', 'ANTI',
  'NATURAL', 'ON', 'USING', 'LATERAL', 'TABLESAMPLE', 'PIVOT', 'UNPIVOT'])

function tokenize(sql: string): Token[] {
  const out: Token[] = []
  const re = /(\s+)|(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(`(?:[^`]|``)*`?)|('(?:[^'\\]|\\[\s\S])*'?|"(?:[^"\\]|\\[\s\S])*"?)|([\w一-鿿]+)|([\s\S])/g
  for (const m of sql.matchAll(re)) {
    if (m[1] || m[2]) continue
    const start = m.index, end = start + m[0].length
    if (m[3]) out.push({ kind: 'quoted', value: m[3].replace(/^`|`$/g, '').replace(/``/g, '`'), start, end, depth: 0 })
    else if (m[4]) out.push({ kind: 'string', value: m[4], start, end, depth: 0 })
    else if (m[5]) out.push({ kind: 'word', value: m[5], start, end, depth: 0 })
    else out.push({ kind: 'sym', value: m[6], start, end, depth: 0 })
  }
  return out
}

const isWord = (t: Token | undefined, ...words: string[]) => t?.kind === 'word' && words.includes(t.value.toUpperCase())
const isSym = (t: Token | undefined, s: string) => t?.kind === 'sym' && t.value === s
const isName = (t: Token | undefined) => t?.kind === 'quoted' || t?.kind === 'word'

/** End offsets of every `*` outside strings and comments. */
export function starEnds(sql: string): number[] {
  return tokenize(sql).filter((t) => isSym(t, '*')).map((t) => t.end)
}

/** Cheap pre-check for the Tab keybinding: is the text right before the caret a select-list `*`? */
export function starBefore(textBefore: string): boolean {
  return /(?:\b(?:select|distinct|all)|,|[\w`一-鿿]\s*\.)\s*\*$/i.test(textBefore)
}

export function findStar(text: string, offset: number): StarInfo | null {
  const all = tokenize(text)
  const at = all.findIndex((t) => isSym(t, '*') && t.end === offset)
  if (at < 0) return null
  // Only the statement around the caret, with bracket depths counted from its own start.
  let a = at, b = at
  while (a > 0 && !isSym(all[a - 1], ';')) a--
  while (b < all.length && !isSym(all[b], ';')) b++
  const st = all.slice(a, b)
  let depth = 0
  for (const t of st) {
    if (isSym(t, ')')) depth = Math.max(0, depth - 1)
    t.depth = depth
    if (isSym(t, '(')) depth++
  }
  const k = at - a, star = st[k], d = star.depth
  let qualifier: Token | null = null
  let before = st[k - 1]
  if (isSym(before, '.') && isName(st[k - 2])) {
    qualifier = st[k - 2]
    before = st[k - 3]
  }
  if (!before || before.depth !== d || !(isWord(before, 'SELECT', 'DISTINCT', 'ALL') || isSym(before, ','))) return null

  let s = k - 1
  for (; s >= 0; s--) {
    const t = st[s]
    if (t.depth < d) return null
    if (t.depth === d && isWord(t, 'SELECT')) break
    if (t.depth === d && isWord(t, 'FROM', 'WHERE', 'ON', 'JOIN', 'GROUP', 'ORDER', 'HAVING', 'BY')) return null
  }
  if (s < 0) return null
  let f = k + 1
  for (; f < st.length; f++) {
    const t = st[f]
    if (t.depth < d) return null
    if (t.depth === d && isWord(t, 'FROM')) break
    if (t.depth === d && (TERMINATORS.has(t.value.toUpperCase()) && t.kind === 'word')) return null
  }
  if (f >= st.length) return null

  const ctes = new Set<string>()
  st.forEach((t, i) => {
    if (isName(t) && isWord(st[i + 1], 'AS') && isSym(st[i + 2], '(') && (isWord(st[i - 1], 'WITH', 'RECURSIVE') || isSym(st[i - 1], ',')))
      ctes.add(t.value.toLowerCase())
  })

  const sources: StarSource[] = []
  let p = f + 1
  const alias = (): string | null => {
    if (isWord(st[p], 'AS') && isName(st[p + 1])) { p += 2; return st[p - 1].value }
    if (isName(st[p]) && st[p].depth === d && !(st[p].kind === 'word' && NOT_ALIAS.has(st[p].value.toUpperCase()))) return st[p++].value
    return null
  }
  sourceLoop: while (p < st.length) {
    const t = st[p]
    if (t.depth !== d) break
    if (isSym(t, '(')) {
      p++
      while (p < st.length && st[p].depth > d) p++
      p++ // the closing bracket
      sources.push({ name: null, alias: alias(), reason: 'subquery' })
    } else if (isName(t)) {
      let name = t.value
      p++
      while (isSym(st[p], '.') && isName(st[p + 1])) { name += '.' + st[p + 1].value; p += 2 }
      const cte = ctes.has(name.toLowerCase())
      sources.push({ name: cte ? null : name, alias: alias(), ...(cte ? { reason: 'cte' as const } : {}) })
    } else break
    // Skip the rest of this source (join conditions, sampling, …) up to the next source or the end of FROM.
    for (; p < st.length; p++) {
      const u = st[p]
      if (u.depth < d) break sourceLoop
      if (u.depth > d) continue
      if (isSym(u, ',') || isWord(u, 'JOIN')) { p++; continue sourceLoop }
      if (isWord(u, 'LATERAL')) sources.push({ name: null, alias: null, reason: 'lateral' })
      if (u.kind === 'word' && TERMINATORS.has(u.value.toUpperCase())) break sourceLoop
    }
    break
  }
  if (!sources.length) return null

  const first = isWord(before, 'SELECT', 'DISTINCT', 'ALL')
  return {
    start: (qualifier ?? star).start,
    end: star.end,
    qualifier: qualifier?.value ?? null,
    sources,
    selectStart: st[s].start,
    selectEnd: first ? before.end : st[s].end,
    commaStart: first ? null : before.start,
    fromStart: st[f].start,
  }
}

/** The sources a star covers: the one its qualifier names, or every source for a bare `*`. */
export function starSources(info: StarInfo): StarSource[] {
  if (info.qualifier === null) return info.sources
  const q = info.qualifier.toLowerCase()
  const hit = info.sources.find((s) => s.alias?.toLowerCase() === q)
    ?? info.sources.find((s) => !s.alias && s.name !== null && (s.name.toLowerCase() === q || s.name.toLowerCase().endsWith('.' + q)))
  return hit ? [hit] : []
}

export interface StarEdit {
  start: number
  end: number
  text: string
  /** Caret offset inside `text`: right after the last column. */
  caret: number
}

/** Replace the star with `items` (already quoted and prefixed), one per line with leading commas. */
export function renderExpansion(text: string, info: StarInfo, items: string[]): StarEdit {
  const lineStart = (pos: number) => text.lastIndexOf('\n', pos - 1) + 1
  const indentAt = (pos: number) => /^[ \t]*/.exec(text.slice(lineStart(pos)))![0]
  const before = text.slice(lineStart(info.start), info.start)
  const rest = (list: string[], ind: string) => list.map((c) => `\n${ind},${c}`).join('')
  let start: number, ind: string, body: string
  if (/^[ \t]*,?[ \t]*$/.test(before)) {
    // The item already sits on its own line (` *` or `,t.*`): continue that column of commas.
    ind = before.includes(',') ? before.slice(0, before.indexOf(',')) : before.slice(0, -1)
    start = info.start
    body = items[0] + rest(items.slice(1), ind)
  } else if (info.commaStart === null) {
    // `select * from t`: break the list out under SELECT, like the formatter does.
    ind = indentAt(info.selectStart)
    start = info.selectEnd
    body = `\n${ind} ${items[0]}` + rest(items.slice(1), ind)
  } else {
    // `select a, * from t`: the comma moves down with the expanded columns.
    ind = indentAt(info.selectStart)
    start = info.commaStart
    body = rest(items, ind)
  }
  let end = info.end
  const caret = body.length
  const gap = text.slice(info.end, info.fromStart)
  const comma = /^[ \t]*,[ \t]*/.exec(gap)
  if (/^[ \t]*$/.test(gap) && lineStart(info.fromStart) === lineStart(info.end)) {
    end = info.fromStart
    body += `\n${ind}`
  } else if (comma) {
    // `a.*, b.x`: the following item continues the comma column too.
    end = info.end + comma[0].length
    body += `\n${ind},`
  }
  return { start, end, text: body, caret }
}
