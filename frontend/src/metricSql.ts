/**
 * A small Spark SQL reader for metric definitions. It splits one SELECT into clauses and parses expressions well
 * enough to show a metric's formula and its parts; it is not a full grammar and never runs anything.
 */

export interface Tok {
  t: 'word' | 'qid' | 'str' | 'num' | 'op' | 'lp' | 'rp' | 'comma' | 'dot' | 'semi' | 'other'
  v: string
  /** Character offsets into the source. */
  s: number
  e: number
}

export class SqlError extends Error {
  pos: number
  constructor(message: string, pos: number) {
    super(message)
    this.pos = pos
  }
}

interface Span { s: number; e: number }
export type Node = Span & (
  | { k: 'num'; v: string }
  | { k: 'str'; v: string }
  | { k: 'id'; parts: string[] }
  | { k: 'star' }
  | { k: 'kw'; v: string }
  | { k: 'interval'; v: string; unit: string }
  | { k: 'call'; name: string; args: Node[]; distinct: boolean; over: boolean }
  | { k: 'bin'; op: string; l: Node; r: Node }
  | { k: 'unary'; op: string; x: Node }
  | { k: 'paren'; x: Node }
  | { k: 'between'; x: Node; lo: Node; hi: Node; not: boolean }
  | { k: 'in'; x: Node; list: Node[]; not: boolean }
  | { k: 'is'; x: Node; v: string; not: boolean }
  | { k: 'case'; base: Node | null; whens: [Node, Node][]; other: Node | null }
  | { k: 'cast'; x: Node; type: string }
  | { k: 'raw' }
)

const WORD_START = /[\p{L}_$]/u
const WORD_CHAR = /[\p{L}\p{N}_$]/u
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y
const OPS = ['<=>', '<=', '>=', '<>', '!=', '==', '||', '=', '<', '>', '+', '-', '*', '/', '%', '!', '&', '|', '^', '~']
const PUNCT: Record<string, Tok['t']> = { '(': 'lp', ')': 'rp', ',': 'comma', '.': 'dot', ';': 'semi' }

export function tokenize(sql: string): Tok[] {
  const out: Tok[] = []
  const n = sql.length
  let i = 0
  while (i < n) {
    const c = sql[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === '-' && sql[i + 1] === '-') { while (i < n && sql[i] !== '\n') i++; continue }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    const s = i
    if (c === '`') {
      let v = ''
      for (i++; ; ) {
        if (i >= n) throw new SqlError('反引号没有闭合', s)
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') { v += '`'; i += 2; continue }
          i++
          break
        }
        v += sql[i++]
      }
      out.push({ t: 'qid', v, s, e: i })
      continue
    }
    if (c === "'" || c === '"') {
      let v = ''
      for (i++; ; ) {
        if (i >= n) throw new SqlError('字符串没有闭合', s)
        const ch = sql[i]
        if (ch === '\\' && i + 1 < n) { v += sql[i + 1]; i += 2; continue }
        if (ch === c) {
          if (sql[i + 1] === c) { v += c; i += 2; continue }
          i++
          break
        }
        v += ch
        i++
      }
      out.push({ t: 'str', v, s, e: i })
      continue
    }
    NUMBER.lastIndex = i
    const num = /[\d.]/.test(c) ? NUMBER.exec(sql) : null
    if (num && !WORD_CHAR.test(sql[i + num[0].length] ?? '')) {
      i += num[0].length
      out.push({ t: 'num', v: num[0], s, e: i })
      continue
    }
    // Words may start with a digit, e.g. 26fw_supply_qty.
    if (WORD_START.test(c) || num) {
      while (i < n && WORD_CHAR.test(sql[i])) i++
      out.push({ t: 'word', v: sql.slice(s, i), s, e: i })
      continue
    }
    const op = OPS.find((o) => sql.startsWith(o, i))
    if (op) {
      i += op.length
      out.push({ t: 'op', v: op, s, e: i })
      continue
    }
    i++
    out.push({ t: PUNCT[c] ?? 'other', v: c, s, e: i })
  }
  return out
}

const isWord = (t: Tok | undefined, ...words: string[]) => t?.t === 'word' && words.includes(t.v.toUpperCase())

const COMPARE = new Set(['=', '==', '<=>', '<>', '!=', '<', '>', '<=', '>='])
const LIKES = ['LIKE', 'RLIKE', 'ILIKE', 'REGEXP']

class Parser {
  private i = 0
  private toks: Tok[]
  private end: number

  constructor(toks: Tok[], end: number) {
    this.toks = toks
    this.end = end
  }

  peek(k = 0) { return this.toks[this.i + k] as Tok | undefined }
  next() { return this.toks[this.i++] as Tok | undefined }
  done() { return this.i >= this.toks.length }
  private last() { return this.toks[this.i - 1].e }
  private fail(message: string): never { throw new SqlError(message, this.peek()?.s ?? this.end) }

  expect(t: Tok['t'], what: string) {
    const k = this.peek()
    if (k?.t !== t) this.fail(`这里缺少 ${what}`)
    return this.next()!
  }

  expectWord(w: string) {
    if (!isWord(this.peek(), w)) this.fail(`这里缺少 ${w}`)
    return this.next()!
  }

  /** Consume a parenthesised group whose `(` is the current token. */
  skipGroup() {
    const open = this.expect('lp', '(')
    let depth = 1
    while (depth) {
      const t = this.next()
      if (!t) throw new SqlError('括号没有闭合', open.s)
      if (t.t === 'lp') depth++
      else if (t.t === 'rp') depth--
    }
    return this.last()
  }

  /** Left binding power of the operator at the cursor; 0 ends the expression. */
  private infix(): number {
    const t = this.peek()
    if (!t) return 0
    if (t.t === 'op') {
      if (COMPARE.has(t.v)) return 4
      if (t.v === '+' || t.v === '-' || t.v === '||') return 5
      if (t.v === '*' || t.v === '/' || t.v === '%') return 6
      return 0
    }
    if (t.t !== 'word') return 0
    const w = t.v.toUpperCase()
    if (w === 'OR') return 1
    if (w === 'AND') return 2
    if (w === 'DIV') return 6
    if (w === 'IN' || w === 'BETWEEN' || w === 'IS' || LIKES.includes(w)) return 4
    if (w === 'NOT' && isWord(this.peek(1), 'IN', 'BETWEEN', ...LIKES)) return 4
    return 0
  }

  expr(min = 0): Node {
    let left = this.prefix()
    for (;;) {
      const bp = this.infix()
      if (bp <= min) return left
      const t = this.next()!
      const s = left.s
      let w = t.t === 'word' ? t.v.toUpperCase() : t.v
      let not = false
      if (w === 'NOT') { not = true; w = this.next()!.v.toUpperCase() }
      if (w === 'BETWEEN') {
        const lo = this.expr(4)
        this.expectWord('AND')
        const hi = this.expr(4)
        left = { k: 'between', x: left, lo, hi, not, s, e: hi.e }
      } else if (w === 'IN') {
        if (isWord(this.peek(1), 'SELECT', 'WITH')) {
          const e = this.skipGroup()
          left = { k: 'in', x: left, list: [{ k: 'raw', s: t.e, e }], not, s, e }
        } else {
          this.expect('lp', '(')
          const list = [this.expr()]
          while (this.peek()?.t === 'comma') { this.next(); list.push(this.expr()) }
          this.expect('rp', ')')
          left = { k: 'in', x: left, list, not, s, e: this.last() }
        }
      } else if (w === 'IS') {
        const neg = isWord(this.peek(), 'NOT')
        if (neg) this.next()
        const v = this.peek()
        if (!isWord(v, 'NULL', 'TRUE', 'FALSE')) this.fail('IS 后面应该是 NULL / TRUE / FALSE')
        this.next()
        left = { k: 'is', x: left, v: v!.v.toUpperCase(), not: neg, s, e: v!.e }
      } else {
        const op = LIKES.includes(w) ? (not ? 'NOT ' : '') + w : w
        const r = this.expr(bp)
        left = { k: 'bin', op, l: left, r, s, e: r.e }
      }
    }
  }

  private prefix(): Node {
    const t = this.peek()
    if (!t) this.fail('表达式不完整')
    const s = t.s
    if (t.t === 'num') { this.next(); return { k: 'num', v: t.v, s, e: t.e } }
    if (t.t === 'str') { this.next(); return { k: 'str', v: t.v, s, e: t.e } }
    if (t.t === 'lp') {
      if (isWord(this.peek(1), 'SELECT', 'WITH')) return { k: 'raw', s, e: this.skipGroup() }
      this.next()
      const x = this.expr()
      this.expect('rp', ')')
      return { k: 'paren', x, s, e: this.last() }
    }
    if (t.t === 'op' && (t.v === '-' || t.v === '+' || t.v === '~' || t.v === '!')) {
      this.next()
      const x = this.expr(7)
      return { k: 'unary', op: t.v === '!' ? 'NOT' : t.v, x, s, e: x.e }
    }
    if (t.t === 'op' && t.v === '*') { this.next(); return { k: 'star', s, e: t.e } }
    if (t.t === 'qid') return this.name()
    if (t.t !== 'word') this.fail(`无法识别「${t.v}」`)
    const w = t.v.toUpperCase()
    const next = this.peek(1)
    if (w === 'NOT') {
      this.next()
      const x = this.expr(3)
      return { k: 'unary', op: 'NOT', x, s, e: x.e }
    }
    if (w === 'CASE') return this.caseExpr()
    if ((w === 'CAST' || w === 'TRY_CAST') && next?.t === 'lp') {
      this.next()
      this.next()
      const x = this.expr()
      this.expectWord('AS')
      const type: string[] = []
      let depth = 0
      while (!this.done() && !(depth === 0 && this.peek()!.t === 'rp')) {
        const k = this.next()!
        if (k.t === 'lp') depth++
        else if (k.t === 'rp') depth--
        type.push(k.v)
      }
      this.expect('rp', ')')
      return { k: 'cast', x, type: type.join('').toUpperCase(), s, e: this.last() }
    }
    if (w === 'EXISTS' && next?.t === 'lp') { this.next(); return { k: 'raw', s, e: this.skipGroup() } }
    if (w === 'INTERVAL') {
      this.next()
      let v = ''
      if (this.peek()?.t === 'op' && this.peek()!.v === '-') { this.next(); v = '-' }
      const val = this.peek()
      if (val?.t !== 'num' && val?.t !== 'str') this.fail('INTERVAL 后面需要数值')
      this.next()
      const unit = this.peek()
      if (unit?.t !== 'word') this.fail('INTERVAL 缺少单位')
      this.next()
      return { k: 'interval', v: v + val!.v, unit: unit!.v.toUpperCase(), s, e: unit!.e }
    }
    if (w === 'NULL' || w === 'TRUE' || w === 'FALSE') { this.next(); return { k: 'kw', v: w, s, e: t.e } }
    if ((w === 'DATE' || w === 'TIMESTAMP') && next?.t === 'str') {
      this.next()
      this.next()
      return { k: 'str', v: next.v, s, e: next.e }
    }
    if ((w === 'CURRENT_DATE' || w === 'CURRENT_TIMESTAMP') && next?.t !== 'lp') {
      this.next()
      return { k: 'call', name: w, args: [], distinct: false, over: false, s, e: t.e }
    }
    if (next?.t === 'lp') return this.call()
    return this.name()
  }

  private name(): Node {
    const first = this.next()!
    const parts = [first.v]
    while (this.peek()?.t === 'dot') {
      const k = this.peek(1)
      if (k?.t === 'word' || k?.t === 'qid') parts.push(k.v)
      else if (k?.t === 'op' && k.v === '*') parts.push('*')
      else break
      this.next()
      this.next()
    }
    return { k: 'id', parts, s: first.s, e: this.last() }
  }

  private call(): Node {
    const t = this.next()!
    this.next()
    const args: Node[] = []
    let distinct = false
    if (this.peek()?.t !== 'rp') {
      if (isWord(this.peek(), 'DISTINCT', 'ALL')) distinct = this.next()!.v.toUpperCase() === 'DISTINCT'
      args.push(this.expr())
      while (this.peek()?.t === 'comma') { this.next(); args.push(this.expr()) }
    }
    this.expect('rp', ')')
    let over = false
    if (isWord(this.peek(), 'FILTER') && this.peek(1)?.t === 'lp') { this.next(); this.skipGroup() }
    if (isWord(this.peek(), 'OVER')) {
      over = true
      this.next()
      if (this.peek()?.t === 'lp') this.skipGroup()
      else this.next()
    }
    return { k: 'call', name: t.v.toUpperCase(), args, distinct, over, s: t.s, e: this.last() }
  }

  private caseExpr(): Node {
    const s = this.next()!.s
    const base = isWord(this.peek(), 'WHEN') ? null : this.expr()
    const whens: [Node, Node][] = []
    while (isWord(this.peek(), 'WHEN')) {
      this.next()
      const cond = this.expr()
      this.expectWord('THEN')
      whens.push([cond, this.expr()])
    }
    if (!whens.length) this.fail('CASE 缺少 WHEN')
    let other: Node | null = null
    if (isWord(this.peek(), 'ELSE')) { this.next(); other = this.expr() }
    this.expectWord('END')
    return { k: 'case', base, whens, other, s, e: this.last() }
  }
}

/** Every direct child of a node. */
function children(n: Node): Node[] {
  switch (n.k) {
    case 'call': return n.args
    case 'bin': return [n.l, n.r]
    case 'unary': case 'paren': case 'is': case 'cast': return [n.x]
    case 'between': return [n.x, n.lo, n.hi]
    case 'in': return [n.x, ...n.list]
    case 'case': return [...(n.base ? [n.base] : []), ...n.whens.flat(), ...(n.other ? [n.other] : [])]
    default: return []
  }
}

export function walk(n: Node, fn: (n: Node) => void) {
  fn(n)
  for (const c of children(n)) walk(c, fn)
}

/** Column names (last part, as written) an expression reads, in order of first appearance. */
export function columnsIn(n: Node): string[] {
  const out: string[] = []
  walk(n, (x) => {
    if (x.k === 'id') {
      const name = x.parts.at(-1)!
      if (name !== '*' && !out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name)
    }
  })
  return out
}

/** The node inside any parentheses. */
export const unwrap = (n: Node): Node => (n.k === 'paren' ? unwrap(n.x) : n)

/** The source text of a node with whitespace collapsed. */
export const textOf = (sql: string, n: Span) => sql.slice(n.s, n.e).replace(/\s+/g, ' ').trim()

const CLAUSE_WORDS = ['FROM', 'WHERE', 'HAVING', 'LIMIT', 'QUALIFY', 'WINDOW']
const BY_WORDS = ['GROUP', 'ORDER', 'SORT', 'CLUSTER', 'DISTRIBUTE']

interface Clauses {
  select: Tok[]
  from: Tok[] | null
  where: Tok[] | null
  groupBy: Tok[] | null
  /** Other clauses present, by keyword, e.g. ORDER BY. */
  ignored: string[]
}

function splitClauses(all: Tok[], end: number): Clauses {
  const toks = [...all]
  while (toks.at(-1)?.t === 'semi') toks.pop()
  if (!toks.length) throw new SqlError('还没有写 SQL', 0)
  const first = toks[0]
  if (isWord(first, 'WITH')) throw new SqlError('暂不支持 WITH，请把子查询写进 FROM', first.s)
  if (!isWord(first, 'SELECT')) throw new SqlError('指标 SQL 需要以 SELECT 开头', first.s)
  const parts: Record<string, Tok[]> = { SELECT: [] }
  let current = 'SELECT'
  let depth = 0
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]
    if (t.t === 'lp') depth++
    else if (t.t === 'rp') depth--
    if (depth < 0) throw new SqlError('多了一个右括号', t.s)
    if (depth === 0) {
      if (t.t === 'semi') throw new SqlError('一个指标只能写一条 SELECT 语句', t.s)
      if (isWord(t, 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS')) throw new SqlError(`暂不支持 ${t.v.toUpperCase()}`, t.s)
      let key: string | null = null
      if (isWord(t, ...CLAUSE_WORDS)) key = t.v.toUpperCase()
      else if (isWord(t, ...BY_WORDS) && isWord(toks[i + 1], 'BY')) { key = t.v.toUpperCase() + ' BY'; i++ }
      if (key) {
        if (parts[key]) throw new SqlError(`${key} 重复出现`, t.s)
        parts[key] = []
        current = key
        continue
      }
    }
    parts[current].push(t)
  }
  if (depth > 0) throw new SqlError('括号没有闭合', end)
  if (isWord(parts.SELECT[0], 'DISTINCT', 'ALL')) parts.SELECT.shift()
  if (!parts.SELECT.length) throw new SqlError('SELECT 缺少字段', first.e)
  for (const k of ['FROM', 'WHERE', 'GROUP BY']) {
    if (parts[k] && !parts[k].length) throw new SqlError(`${k} 后面是空的`, end)
  }
  return {
    select: parts.SELECT, from: parts.FROM ?? null, where: parts.WHERE ?? null, groupBy: parts['GROUP BY'] ?? null,
    ignored: Object.keys(parts).filter((k) => !['SELECT', 'FROM', 'WHERE', 'GROUP BY'].includes(k)),
  }
}

function splitComma(toks: Tok[]): Tok[][] {
  const out: Tok[][] = [[]]
  let depth = 0
  for (const t of toks) {
    if (t.t === 'lp') depth++
    else if (t.t === 'rp') depth--
    if (t.t === 'comma' && depth === 0) out.push([])
    else out.at(-1)!.push(t)
  }
  return out.filter((x) => x.length)
}

function parseExpr(toks: Tok[], end: number): Node {
  const p = new Parser(toks, end)
  const n = p.expr()
  if (!p.done()) throw new SqlError(`无法解析「${p.peek()!.v}」`, p.peek()!.s)
  return n
}

export interface Alias { name: string; s: number; e: number }
interface Item { expr: Node; alias: Alias | null }

function parseItem(toks: Tok[], end: number): Item {
  const p = new Parser(toks, end)
  const expr = p.expr()
  let tok: Tok | undefined
  if (isWord(p.peek(), 'AS')) {
    p.next()
    tok = p.next()
    if (!tok || !['word', 'qid', 'str'].includes(tok.t)) throw new SqlError('AS 后面需要别名', tok?.s ?? end)
  } else if (p.peek()?.t === 'word' || p.peek()?.t === 'qid') {
    tok = p.next()
  }
  if (!p.done()) throw new SqlError(`无法解析「${p.peek()!.v}」`, p.peek()!.s)
  return { expr, alias: tok ? { name: tok.v, s: tok.s, e: tok.e } : null }
}

/** Table names in a FROM clause: the first item, anything after a JOIN or a top-level comma, and subqueries' tables. */
function tablesIn(toks: Tok[]): string[] {
  const out: string[] = []
  const read = (i: number) => {
    const parts: string[] = []
    while (toks[i]?.t === 'word' || toks[i]?.t === 'qid') {
      parts.push(toks[i].v)
      if (toks[i + 1]?.t !== 'dot') break
      i += 2
    }
    const name = parts.join('.')
    if (name && !out.includes(name)) out.push(name)
  }
  read(0)
  let depth = 0
  toks.forEach((t, i) => {
    if (t.t === 'lp') depth++
    else if (t.t === 'rp') depth--
    if (isWord(t, 'FROM', 'JOIN') || (t.t === 'comma' && depth === 0)) read(i + 1)
  })
  return out
}

/** The terms of a top-level AND chain, looking through parentheses. */
function conjuncts(n: Node): Node[] {
  const u = unwrap(n)
  return u.k === 'bin' && u.op === 'AND' ? [...conjuncts(u.l), ...conjuncts(u.r)] : [n]
}

const AGGS: Record<string, string> = {
  SUM: '累加', COUNT: '计数', AVG: '平均', MIN: '取最小', MAX: '取最大', APPROX_COUNT_DISTINCT: '近似去重计数',
  COUNT_IF: '条件计数', SUM_DISTINCT: '去重累加', PERCENTILE: '分位数', PERCENTILE_APPROX: '近似分位数', MEDIAN: '中位数',
  STDDEV: '标准差', VARIANCE: '方差', FIRST: '取首个', LAST: '取末个', MAX_BY: '按最大取值', MIN_BY: '按最小取值',
  COLLECT_SET: '去重收集', COLLECT_LIST: '收集',
}
export const aggLabel = (fn: string, distinct: boolean) => (distinct && fn === 'COUNT' ? '去重计数' : AGGS[fn] ?? fn)
export const isAgg = (n: Node) => n.k === 'call' && !n.over && n.name in AGGS

const DATE_FUNCS = new Set(['CURRENT_DATE', 'CURRENT_TIMESTAMP', 'NOW', 'DATE_SUB', 'DATE_ADD', 'ADD_MONTHS', 'DATE_TRUNC',
  'TRUNC', 'TO_DATE', 'LAST_DAY', 'DATEDIFF', 'MONTHS_BETWEEN', 'YEAR', 'MONTH', 'QUARTER', 'WEEKOFYEAR', 'DAYOFMONTH',
  'DATE_FORMAT', 'FROM_UNIXTIME', 'UNIX_TIMESTAMP', 'NEXT_DAY'])
const DATE_LIT = /^\d{4}-?\d{2}(-?\d{2})?([ T].*)?$/

/** Whether a condition is about dates at all: a date function or a date literal. */
function dateish(n: Node) {
  let yes = false
  walk(n, (x) => {
    if ((x.k === 'call' && DATE_FUNCS.has(x.name)) || (x.k === 'str' && DATE_LIT.test(x.v))) yes = true
  })
  return yes
}

const num = (n: Node): number | null => {
  const u = unwrap(n)
  if (u.k === 'num') return Number(u.v)
  if (u.k === 'unary' && u.op === '-') { const v = num(u.x); return v === null ? null : -v }
  return null
}

/** How many days before today an expression is, for the usual CURRENT_DATE arithmetic; null otherwise. */
function daysAgo(n: Node): number | null {
  const u = unwrap(n)
  if (u.k === 'call' && (u.name === 'CURRENT_DATE' || u.name === 'CURRENT_TIMESTAMP' || u.name === 'NOW') && !u.args.length) return 0
  if (u.k === 'call' && u.name === 'TO_DATE' && u.args.length === 1) return daysAgo(u.args[0])
  if (u.k === 'call' && (u.name === 'DATE_SUB' || u.name === 'DATE_ADD') && u.args.length === 2) {
    const base = daysAgo(u.args[0]), k = num(u.args[1])
    if (base === null || k === null) return null
    return u.name === 'DATE_SUB' ? base + k : base - k
  }
  if (u.k === 'bin' && (u.op === '-' || u.op === '+') && unwrap(u.r).k === 'interval') {
    const iv = unwrap(u.r) as Extract<Node, { k: 'interval' }>
    const base = daysAgo(u.l), k = Number(iv.v)
    if (base === null || !/^DAYS?$/.test(iv.unit) || Number.isNaN(k)) return null
    return u.op === '-' ? base + k : base - k
  }
  return null
}

const TRUNC_UNITS: Record<string, string> = {
  YEAR: '本年', YYYY: '本年', YY: '本年', QUARTER: '本季', Q: '本季', MONTH: '本月', MM: '本月', MON: '本月', WEEK: '本周',
}

/** `本月` for DATE_TRUNC('MONTH', CURRENT_DATE()) or TRUNC(CURRENT_DATE(), 'MM'). */
function truncOfToday(n: Node): string | null {
  const u = unwrap(n)
  if (u.k !== 'call' || u.args.length !== 2) return null
  const [a, b] = u.args.map(unwrap)
  if (u.name === 'DATE_TRUNC' && a.k === 'str' && daysAgo(b) === 0) return TRUNC_UNITS[a.v.toUpperCase()] ?? null
  if (u.name === 'TRUNC' && b.k === 'str' && daysAgo(a) === 0) return TRUNC_UNITS[b.v.toUpperCase()] ?? null
  return null
}

const dateLit = (n: Node) => { const u = unwrap(n); return u.k === 'str' && DATE_LIT.test(u.v) ? u.v : null }

function ago(k: number) {
  return k === 0 ? '今日' : k === 1 ? '昨日' : `${k}天前`
}

/** A readable name for a time-range condition, or null to show its SQL. */
export function periodLabel(n: Node): string | null {
  const u = unwrap(n)
  if (u.k === 'between' && !u.not) {
    const a = daysAgo(u.lo), b = daysAgo(u.hi)
    if (a !== null && b !== null && a >= b) {
      const count = a - b + 1
      return b === 1 ? `近${count}天（截至昨日）` : b === 0 ? `近${count}天（含今日）` : `${ago(a)} ~ ${ago(b)}`
    }
    const lo = dateLit(u.lo), hi = dateLit(u.hi)
    if (lo && hi) return `${lo} ~ ${hi}`
    if (lo && b !== null) return `${lo} ~ ${ago(b)}`
    return null
  }
  if (u.k !== 'bin' || !COMPARE.has(u.op)) return null
  // Read `col OP value` with the column on either side.
  const flip: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' }
  const leftIsValue = daysAgo(u.l) !== null || dateLit(u.l) !== null || truncOfToday(u.l) !== null
  const op = leftIsValue ? flip[u.op] ?? u.op : u.op
  const value = leftIsValue ? u.l : u.r
  const field = unwrap(leftIsValue ? u.r : u.l)
  if (field.k === 'call' && (field.name === 'YEAR' || field.name === 'DATE_FORMAT') && (op === '=' || op === '==')) {
    const v = unwrap(value)
    if (v.k === 'num' || v.k === 'str') return field.name === 'YEAR' ? `${v.v}年` : v.v
  }
  const k = daysAgo(value), lit = dateLit(value), trunc = truncOfToday(value)
  if (op === '>=' || op === '>') {
    if (k !== null) return `${ago(op === '>=' ? k : k - 1)}至今`
    if (trunc) return `${trunc}至今`
    if (lit) return `${lit} 起`
  }
  if (op === '<=' || op === '<') {
    if (k !== null) return `截至${ago(op === '<=' ? k : k + 1)}`
    if (lit) return `截至 ${lit}`
  }
  if (op === '=' || op === '==') {
    if (k !== null) return ago(k)
    if (lit) return lit
  }
  return null
}

export interface Condition {
  node: Node
  /** The SQL as written, whitespace collapsed. */
  text: string
  cols: string[]
}
export interface Period extends Condition { label: string | null }
/** A business restriction; `col`/`op`/`values` are set when it is a plain comparison against literals. */
export interface Qualifier extends Condition { col?: string; op?: string; values?: string[] }

const literal = (n: Node) => {
  const u = unwrap(n)
  return u.k === 'str' || u.k === 'num' ? u.v : u.k === 'kw' ? u.v : null
}

function qualifier(sql: string, n: Node): Qualifier {
  const base = { node: n, text: textOf(sql, n), cols: columnsIn(n) }
  const u = unwrap(n)
  const colOf = (x: Node) => { const c = unwrap(x); return c.k === 'id' ? c.parts.at(-1)! : null }
  if (u.k === 'bin' && (COMPARE.has(u.op) || u.op.endsWith('LIKE'))) {
    const col = colOf(u.l), v = literal(u.r)
    if (col && v !== null) return { ...base, col, op: u.op === '!=' ? '<>' : u.op === '==' ? '=' : u.op, values: [v] }
  }
  if (u.k === 'in') {
    const col = colOf(u.x), values = u.list.map(literal)
    if (col && values.every((v) => v !== null)) return { ...base, col, op: u.not ? 'NOT IN' : 'IN', values: values as string[] }
  }
  if (u.k === 'is') {
    const col = colOf(u.x)
    if (col) return { ...base, col, op: `IS ${u.not ? 'NOT ' : ''}${u.v}`, values: [] }
  }
  return base
}

interface Base {
  sql: string
  error: SqlError | null
  expr: Node | null
  alias: Alias | null
  warnings: string[]
}

export interface AtomicInfo extends Base {
  aggs: { fn: string; distinct: boolean; arg: string; cols: string[] }[]
  facts: string[]
  filters: Condition[]
}

export interface DerivedInfo extends Base {
  /** Referenced metric codes as the metrics spell them, in order of appearance. */
  refs: string[]
  unknown: string[]
  dims: string[]
  periods: Period[]
  qualifiers: Qualifier[]
  grain: string[]
}

/** What the derived reader needs to know about the metrics it may reference. */
export interface MetricRefInfo { code: string; timeField: string }

export const aliasWarning = (alias: string, code: string) => `别名 ${alias} 与英文编码 ${code} 不一致`

function checkAlias(info: Base, code: string) {
  if (!info.alias) info.warnings.push('计算结果需要 AS 别名，并与英文编码一致')
  else if (code && info.alias.name.toLowerCase() !== code.toLowerCase()) info.warnings.push(aliasWarning(info.alias.name, code))
}

function attempt<T extends Base>(info: T, fn: () => void): T {
  try {
    fn()
  } catch (e) {
    if (!(e instanceof SqlError)) throw e
    info.error = e
  }
  return info
}

/** Read an atomic metric: one aggregate over a fact table, with optional filters that belong to its definition. */
export function parseAtomic(sql: string, opts: { code: string; timeField: string }): AtomicInfo {
  const info: AtomicInfo = { sql, error: null, expr: null, alias: null, warnings: [], aggs: [], facts: [], filters: [] }
  return attempt(info, () => {
    const c = splitClauses(tokenize(sql), sql.length)
    const items = splitComma(c.select)
    if (items.length > 1) info.warnings.push('原子指标只应有一个度量，只解析了第一个字段')
    const item = parseItem(items[0], sql.length)
    info.expr = item.expr
    info.alias = item.alias
    walk(item.expr, (n) => {
      if (n.k === 'call' && isAgg(n)) {
        info.aggs.push({ fn: n.name, distinct: n.distinct, arg: n.args.map((a) => textOf(sql, a)).join(', '),
          cols: n.args.flatMap(columnsIn) })
      }
    })
    if (!info.aggs.length) info.warnings.push('没有聚合函数：原子指标 = 业务事实 + 度量 + 聚合函数')
    if (c.from) info.facts = tablesIn(c.from)
    else info.warnings.push('缺少 FROM：原子指标需要指明业务事实表')
    if (c.where) {
      const time = opts.timeField.toLowerCase()
      for (const n of conjuncts(parseExpr(c.where, sql.length))) {
        const cols = columnsIn(n)
        info.filters.push({ node: n, text: textOf(sql, n), cols })
        if ((time && cols.some((x) => x.toLowerCase() === time)) || dateish(n)) {
          info.warnings.push(`「${textOf(sql, n)}」是日期条件，统计周期建议写到派生指标里`)
        }
      }
    }
    if (c.groupBy) info.warnings.push('原子指标不带 GROUP BY，统计粒度写到派生指标里')
    if (c.ignored.length) info.warnings.push(`${c.ignored.join(' / ')} 不属于指标口径，已忽略`)
    checkAlias(info, opts.code)
  })
}

/**
 * Read a derived metric: SELECT dims and one formula over atomic metric codes, WHERE period and qualifiers,
 * GROUP BY grain. A WHERE term is a period when it reads a referenced metric's time field, or, when none of
 * them has one, when it is about dates at all.
 */
export function parseDerived(sql: string, opts: { code: string; metrics: MetricRefInfo[] }): DerivedInfo {
  const info: DerivedInfo = {
    sql, error: null, expr: null, alias: null, warnings: [], refs: [], unknown: [], dims: [], periods: [], qualifiers: [], grain: [],
  }
  const byCode = new Map(opts.metrics.map((m) => [m.code.toLowerCase(), m]))
  return attempt(info, () => {
    const c = splitClauses(tokenize(sql), sql.length)
    if (c.from) info.warnings.push('派生指标不需要 FROM：原子指标已经指明了业务事实表')
    const items = splitComma(c.select).map((t) => parseItem(t, sql.length))
    // A plain column is a dimension, unless it is a metric or it is aliased as this metric's code.
    const isDim = (it: Item) => it.expr.k === 'id' && !byCode.has(it.expr.parts.at(-1)!.toLowerCase())
      && it.alias?.name.toLowerCase() !== opts.code.toLowerCase()
    for (const it of items) if (isDim(it)) info.dims.push((it.expr as Extract<Node, { k: 'id' }>).parts.at(-1)!)
    const formulas = items.filter((it) => !isDim(it))
    if (!formulas.length) {
      info.warnings.push('没有找到计算公式：在 SELECT 里用原子指标编码写公式，例如 sale_qty / NULLIF(buy_qty, 0)')
    } else {
      if (formulas.length > 1) info.warnings.push('一个派生指标只能有一个计算公式，其余已忽略')
      const f = formulas.find((it) => it.alias?.name.toLowerCase() === opts.code.toLowerCase()) ?? formulas[0]
      info.expr = f.expr
      info.alias = f.alias
      for (const col of columnsIn(f.expr)) {
        const m = byCode.get(col.toLowerCase())
        if (m) { if (!info.refs.includes(m.code)) info.refs.push(m.code) } else info.unknown.push(col)
      }
      if (info.unknown.length) info.warnings.push(`未识别的原子指标：${info.unknown.join('、')}`)
      if (!info.refs.length && !info.unknown.length) info.warnings.push('公式里没有引用任何原子指标')
      let guarded = true, aggregated = false
      walk(f.expr, (n) => {
        if (n.k === 'bin' && n.op === '/') {
          const d = unwrap(n.r)
          if (!(d.k === 'call' && d.name === 'NULLIF') && d.k !== 'case' && !(d.k === 'num' && Number(d.v) !== 0)) guarded = false
        }
        if (isAgg(n)) aggregated = true
      })
      if (!guarded) info.warnings.push('分母建议写成 NULLIF(分母, 0)，避免除零')
      if (aggregated) info.warnings.push('原子指标已经聚合过，公式里不需要再套 SUM / COUNT 等聚合函数')
      checkAlias(info, opts.code)
    }

    if (c.where) {
      const times = new Set(info.refs.map((r) => byCode.get(r.toLowerCase())!.timeField.toLowerCase()).filter(Boolean))
      for (const n of conjuncts(parseExpr(c.where, sql.length))) {
        const cols = columnsIn(n)
        const onTime = cols.some((x) => times.has(x.toLowerCase()))
        if (onTime || (!times.size && dateish(n))) {
          info.periods.push({ node: n, text: textOf(sql, n), cols, label: periodLabel(n) })
        } else {
          if (dateish(n)) {
            info.warnings.push(`「${textOf(sql, n)}」没有用原子指标的时间字段（${[...times].join('、')}），按业务限定处理`)
          }
          info.qualifiers.push(qualifier(sql, n))
        }
      }
    }

    if (c.groupBy) {
      for (const t of splitComma(c.groupBy)) {
        const n = parseExpr(t, sql.length)
        const pos = n.k === 'num' ? Number(n.v) : NaN
        const it = Number.isInteger(pos) ? items[pos - 1] : undefined
        const target = it ? it.expr : n
        info.grain.push(target.k === 'id' ? target.parts.at(-1)! : textOf(sql, target))
      }
    }
    const grain = new Set(info.grain.map((g) => g.toLowerCase()))
    const loose = info.dims.filter((d) => !grain.has(d.toLowerCase()))
    if (loose.length) info.warnings.push(`维度 ${loose.join('、')} 不在 GROUP BY 中`)
    if (c.ignored.length) info.warnings.push(`${c.ignored.join(' / ')} 不属于指标口径，已忽略`)
  })
}

/** Lowercased identifiers a SQL text mentions, ignoring strings and comments; tolerant of unfinished SQL. */
export function identifiers(sql: string): Set<string> {
  try {
    return new Set(tokenize(sql).filter((t) => t.t === 'word' || t.t === 'qid').map((t) => t.v.toLowerCase()))
  } catch {
    return new Set([...sql.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)].map((m) => m[0].toLowerCase()))
  }
}
