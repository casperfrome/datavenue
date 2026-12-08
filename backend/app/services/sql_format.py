"""Conservative Spark SQL layout: retain source tokens and comment text verbatim."""
import sqlglot
from sqlglot import exp
from sqlglot.errors import SqlglotError

DIALECT = sqlglot.Dialect.get_or_raise('spark')
CLAUSES = {'FROM', 'WHERE', 'GROUP_BY', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER_BY',
           'LIMIT', 'OFFSET', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'INTO'}
CONDITION_CLAUSES = {'WHERE', 'HAVING', 'QUALIFY', 'ON'}
JOIN_KEYWORDS = {'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS',
                 'SEMI', 'ANTI', 'NATURAL', 'LATERAL'}


class FormatError(ValueError):
    pass


def _scan_block_comment(text: str, in_block: bool) -> bool:
    i = 0
    n = len(text)
    while i < n:
        if not in_block:
            if text.startswith('--', i):
                break
            if text.startswith('/*', i):
                in_block = True
                i += 2
                continue
        elif text.startswith('*/', i):
            in_block = False
            i += 2
            continue
        i += 1
    return in_block


def _reindent_gap(gap: str, indent: str) -> str:
    if not indent or '\n' not in gap:
        return gap
    parts = gap.split('\n')
    result = [parts[0]]
    in_block = _scan_block_comment(parts[0], False)
    last_idx = len(parts) - 1
    for idx in range(1, len(parts)):
        part = parts[idx]
        if in_block:
            result.append(part)
        elif not part.strip():
            if idx == last_idx:
                result.append(indent if len(part.expandtabs(4)) < len(indent) else part)
            else:
                result.append('')
        else:
            lead = part[:len(part) - len(part.lstrip(' \t'))]
            result.append(indent + part.lstrip(' \t') if len(lead.expandtabs(4)) < len(indent) else part)
        in_block = _scan_block_comment(part, in_block)
    return '\n'.join(result)


def _trees(sql):
    trees = [s for s in sqlglot.parse(sql, read='spark') if s is not None and not isinstance(s, exp.Semicolon)]
    supported = (exp.Query, exp.DDL, exp.DML, exp.Drop, exp.Alter, exp.Set, exp.Use,
                 exp.Describe, exp.Show, exp.TruncateTable)
    if any(not isinstance(s, supported) for s in trees):
        raise FormatError('请选择完整且支持的 SQL 语句')
    if any(not node.expressions for tree in trees for node in tree.find_all(exp.Select)):
        raise FormatError("SELECT 缺少字段")
    return trees


def format_sql(sql: str) -> str:
    try:
        tokens = DIALECT.tokenize(sql)
        if not tokens:
            return sql
        before = _trees(sql)
        if not before:
            return sql
        # Each bracket has its own SELECT list state; only query brackets add indentation.
        stack = []
        depth = 0
        lists = {}
        queries = set()
        clauses = {}
        between = set()
        case_depth = {}
        out = ''
        end = 0
        previous = None
        for i, token in enumerate(tokens):
            kind = token.token_type.name
            raw = sql[token.start:token.end + 1]
            gap = sql[end:token.start]
            if kind in {'R_PAREN', 'R_BRACKET', 'R_BRACE'}:
                queries.discard(len(stack))
                lists.pop(len(stack), None)
                clauses.pop(len(stack), None)
                between.discard(len(stack))
                case_depth.pop(len(stack), None)
                if not stack:
                    raise FormatError('括号不完整')
                is_query = stack.pop()
                depth -= int(is_query)
            else:
                is_query = False
            indent = '    ' * depth
            level = len(stack)
            state = lists.get(level)
            prefix = None
            if kind == 'SELECT':
                prefix = '\n' + indent
                lists[level] = 'first'
                queries.add(level)
                clauses[level] = 'SELECT'
                between.discard(level)
            elif kind == 'WITH':
                prefix = '\n' + indent
                clauses[level] = 'WITH'
                between.discard(level)
            elif kind in CLAUSES and level in queries:
                lists.pop(level, None)
                clauses[level] = kind
                between.discard(level)
                prefix = '\n' + indent
            elif state == 'first' and kind not in {'DISTINCT', 'ALL', 'HINT'}:
                prefix = '\n' + indent + ' '
                lists[level] = 'fields'
            elif kind == 'COMMA' and state == 'fields':
                prefix = '\n' + indent
            elif previous == 'COMMA' and state == 'fields':
                prefix = ''
            elif is_query:
                prefix = '\n' + indent
            elif kind in {'AND', 'OR'} and clauses.get(level) in CONDITION_CLAUSES and case_depth.get(level, 0) == 0:
                if kind == 'AND' and level in between:
                    between.discard(level)
                else:
                    prefix = '\n' + indent
            if kind == 'ON' and level in queries:
                clauses[level] = 'ON'
                between.discard(level)
            elif kind in JOIN_KEYWORDS and clauses.get(level) == 'ON':
                clauses[level] = 'FROM'
                between.discard(level)
            if kind == 'BETWEEN':
                between.add(level)
            elif kind == 'CASE':
                case_depth[level] = case_depth.get(level, 0) + 1
            elif kind == 'END' and case_depth.get(level, 0) > 0:
                case_depth[level] -= 1
            if previous == 'COMMA' and (kind in CLAUSES or kind == 'SEMICOLON'):
                raise FormatError('逗号后缺少字段')
            if kind == 'SEMICOLON':
                prefix = '\n'
                lists.clear()
                queries.clear()
                clauses.clear()
                between.clear()
                case_depth.clear()
            elif previous == 'SEMICOLON':
                prefix = '\n\n' + indent
            if prefix is not None:
                if gap.strip():
                    # Gap text is comments (tokens already cover literals and hints).
                    leading = gap[:len(gap) - len(gap.lstrip())]
                    separator = '\n' + indent if '\n' in leading else ' '
                    out += separator + _reindent_gap(gap.strip(), indent) + '\n' + prefix.lstrip('\n')
                else:
                    out += prefix if out else prefix.lstrip('\n')
            else:
                out += _reindent_gap(gap, indent)
            out += raw
            if kind in {'L_PAREN', 'L_BRACKET', 'L_BRACE'}:
                query = kind == 'L_PAREN' and i + 1 < len(tokens) and tokens[i + 1].token_type.name in {'SELECT', 'WITH'}
                stack.append(query)
                depth += int(query)
            previous, end = kind, token.end + 1
        if previous == 'COMMA':
            raise FormatError('逗号后缺少字段')
        if stack:
            raise FormatError('括号不完整')
        tail = sql[end:]
        if previous == 'SEMICOLON':
            if tail.strip():
                out = out[:-1].rstrip() + '\n' + tail.strip() + '\n;'
        else:
            out += (' ' + tail.rstrip() if tail.strip() else '') + '\n;'
        result = out.strip()
        # Do not apply a partial or semantically different result.
        if before != _trees(result):
            raise FormatError('无法可靠排版此 SQL，已保留原文')
        return result
    except SqlglotError as e:
        raise FormatError('SQL 不完整或语法无法识别：' + str(e).split('\n')[0]) from e
