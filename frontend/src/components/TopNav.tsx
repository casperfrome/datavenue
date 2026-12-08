import { navigate, PAGE_PATH, type Page } from '../route'

/** A plain click navigates in place; modified clicks keep the browser's own new-tab behaviour. */
function go(to: Page) {
  return (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(to)
  }
}

const LINKS: [Page, string][] = [
  ['home', '数据开发'],
  ['metrics', '指标管理'],
  ['ontology', 'Ontology'],
  ['docs', '文档'],
  ['credentials', '凭证管理'],
  ['monitor', '数据监控'],
  ['common_tables', '常用表管理'],
  ['performance', '性能分析'],
]

/** Brand plus the page links shown at the left of every top bar. */
export default function TopNav({ page }: { page: Page }) {
  return (
    <>
      <a className="brand" href={PAGE_PATH.home} onClick={go('home')}>
        <img className="brand-icon" src="/icons/datavenue-64.png" alt="" width={28} height={28} />datavenue
      </a>
      <nav className="top-nav">
        {LINKS.map(([to, label]) => (
          <a key={to} href={PAGE_PATH[to]} className={'top-link' + (page === to ? ' on' : '')}
            aria-current={page === to ? 'page' : undefined} onClick={go(to)}>{label}</a>
        ))}
      </nav>
    </>
  )
}
