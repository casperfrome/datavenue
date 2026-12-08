import pytest
import sqlglot
from sqlglot import exp

from backend.app.services.sql_format import FormatError, format_sql


def test_layout():
    assert format_sql('SELECT order_no,amount,shop_id FROM dwd_order;') == (
        'SELECT\n order_no\n,amount\n,shop_id\nFROM dwd_order\n;')
    assert format_sql('select a from (select x,y from t) s') == (
        'select\n a\nfrom (\n    select\n     x\n    ,y\n    from t\n) s\n;')


def test_subquery_where_and_or_indentation():
    source = """SELECT
 ly_product_code
,product_name
FROM (
    SELECT
     product_code as ly_product_code
    ,mat_name as product_name
    ,ROW_NUMBER() OVER (PARTITION BY product_code ORDER BY last_modified_time DESC) as rn
    FROM ga_dwd_prod_tb_product_info_df
    where status<>40
and product_code is not null
and upper(product_code) not like '%CANCEL%'
and upper(product_code) not like '%CANCLE%'
) T
WHERE T.rn=1
;"""
    expected = """SELECT
 ly_product_code
,product_name
FROM (
    SELECT
     product_code as ly_product_code
    ,mat_name as product_name
    ,ROW_NUMBER() OVER (PARTITION BY product_code ORDER BY last_modified_time DESC) as rn
    FROM ga_dwd_prod_tb_product_info_df
    where status<>40
    and product_code is not null
    and upper(product_code) not like '%CANCEL%'
    and upper(product_code) not like '%CANCLE%'
) T
WHERE T.rn=1
;"""
    assert format_sql(source) == expected
    assert format_sql(expected) == expected


def test_condition_clause_breaks_and_exclusions():
    # Single-line AND / OR auto-break in outer and inner WHERE
    assert format_sql('select a from (select x from t where a=1 and b=2 or c=3) s where s.x>0 and s.x<10') == (
        'select\n a\nfrom (\n    select\n     x\n    from t\n    where a=1\n    and b=2\n    or c=3\n) s\n'
        'where s.x>0\nand s.x<10\n;'
    )
    # BETWEEN ... AND ... must not split, while following AND still splits
    assert format_sql('select a from t where x between 1 and 2 and y = 3') == (
        'select\n a\nfrom t\nwhere x between 1 and 2\nand y = 3\n;'
    )
    # Parenthesized boolean group and CASE WHEN ... AND ... END must not split internally
    assert format_sql(
        'select a from t where (a = 1 and b = 2) or case when c = 1 and d = 2 then 1 else 0 end = 1 and e = 3'
    ) == (
        'select\n a\nfrom t\nwhere (a = 1 and b = 2)\n'
        'or case when c = 1 and d = 2 then 1 else 0 end = 1\nand e = 3\n;'
    )
    # ON / HAVING / QUALIFY conditions auto-break; subsequent JOIN exits ON clause
    assert format_sql(
        'select a.id from (select a.id from t1 a left join t2 b on a.id = b.id and b.flag = 1 '
        'left join t3 c on a.id = c.id and c.flag = 1 group by a.id having count(*) > 1 and sum(a.v) > 0) s'
    ) == (
        'select\n a.id\nfrom (\n    select\n     a.id\n    from t1 a left join t2 b on a.id = b.id\n'
        '    and b.flag = 1 left join t3 c on a.id = c.id\n    and c.flag = 1\n    group by a.id\n'
        '    having count(*) > 1\n    and sum(a.v) > 0\n) s\n;'
    )


def test_subquery_multiline_gap_fallback_and_comments():
    source = """SELECT a
FROM (
    SELECT
     case
when x = 1 then 'a'
        else 'b'
end as a
    FROM t1
left join t2
-- join comment
        on t1.id = t2.id
    /* multi
line comment */
    where t1.v = 1
-- line 1
-- line 2
and t2.v = 2
) s
;"""
    expected = """SELECT
 a
FROM (
    SELECT
     case
    when x = 1 then 'a'
        else 'b'
    end as a
    FROM t1
    left join t2
    -- join comment
        on t1.id = t2.id
    /* multi
line comment */
    where t1.v = 1
    -- line 1
    -- line 2
    and t2.v = 2
) s
;"""
    assert format_sql(source) == expected
    assert format_sql(expected) == expected


@pytest.mark.parametrize('source', [
    'select a from t',
    'select * from (with x as (select a,b from t) select a,b from x) s',
    'SELECT DISTINCT `颜色`, `a``b` FROM `商品表`',
    'select /*+ BROADCAST(t) */ a,b from t',
    "select concat('a,b;', x), array(1,2), array[3,4] from t",
    'with x as (select a,b from t) select a,b from x union all select c,d from y;',
    'select a -- 字段;注释\n,b /* 块,注释 */ from t; -- 尾注释;',
    'select a, -- 后置注释\n b from t',
    'select a from t\n-- 独立尾注释\n;',
    'select a from t; select b from x;',
    'select a from t; -- 前一条注释\nselect b from x;',
    'select row_number() over (partition by x order by y), count(*) from t',
    'select (select max(x) from t), y from z',
    'select case when a=1 then b else c end as x,d from t',
    'drop table if exists x; create table x as select a,b from t;',
])
def test_preserves_tokens_comments_semantics_and_is_idempotent(source):
    result = format_sql(source)
    assert format_sql(result) == result
    dialect = sqlglot.Dialect.get_or_raise('spark')
    def lexemes(text):
        return [text[t.start:t.end+1] for t in dialect.tokenize(text) if t.token_type.name != 'SEMICOLON']
    assert lexemes(result) == lexemes(source)
    def trees(text):
        return [s for s in sqlglot.parse(text, read='spark') if s is not None and not isinstance(s, exp.Semicolon)]
    assert trees(source) == trees(result)
    for token in dialect.tokenize(source):
        for comment in token.comments:
            assert comment in result
    assert result.endswith('\n;')


@pytest.mark.parametrize('source', ['', '  \n', '-- comment;', '/* only comment */'])
def test_no_sql(source):
    assert format_sql(source) == source


@pytest.mark.parametrize('source', ['a,b', 'a + b', 'select a,', 'select from t', 'select a from (', "select 'unterminated", 'select a, from t'])
def test_incomplete(source):
    with pytest.raises(FormatError):
        format_sql(source)


def test_api(client):
    response = client.post('/api/sql/format', json={'sql': 'select a,b from t'})
    assert response.status_code == 200
    assert response.json()['sql'] == 'select\n a\n,b\nfrom t\n;'
    assert client.post('/api/sql/format', json={'sql': 'select a,'}).status_code == 400
