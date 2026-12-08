import { Info, KeyRound, Plug, Plus } from 'lucide-react'
import { useState } from 'react'
import { shortTime } from '../../metrics'
import { SCOPE_LABEL, ontology, useOntology, type Scope } from '../../ontology'
import { ENDPOINTS, GROUP_LABEL, MCP_URL, REST_BASE, endpointOf, type Endpoint } from '../../ontologyApi'
import ApiConsole, { CopyButton } from './ApiConsole'

export type ApiTab = 'endpoints' | 'access' | 'logs'
const TABS: [ApiTab, string][] = [['endpoints', '接口'], ['access', '接入与凭证'], ['logs', '调用日志']]

const MCP_CONFIG = JSON.stringify({
  mcpServers: { 'dv-ontology': { type: 'http', url: MCP_URL, headers: { Authorization: 'Bearer <访问凭证>' } } },
}, null, 2)

function EndpointPage({ endpoint: e }: { endpoint: Endpoint }) {
  const s = useOntology()
  const enabled = !s.disabled.includes(e.id)
  return (
    <>
      <div className="mcard onto-card">
        <div className="onto-ep-head">
          <span className="status run">{e.method}</span>
          <code className="onto-ep-path">{REST_BASE}{e.path}</code>
          <span className="grow" />
          <label className="onto-switch" title={enabled ? 'AI 客户端可以调用；点击停用' : '已停用，调用会返回 403；点击启用'}>
            <input type="checkbox" checked={enabled} onChange={(ev) => ontology.setEndpoint(e.id, ev.target.checked)} />
            <i />{enabled ? '已启用' : '已停用'}
          </label>
        </div>
        <h2 className="onto-ep-title">{e.title}<span className="tag mono">{e.id}</span><span className="tag">{GROUP_LABEL[e.group]}</span></h2>
        <p className="onto-ep-desc">{e.desc}</p>
        {e.params.length > 0 && (
          <div className="catalog-wrap">
            <table className="catalog">
              <thead><tr><th>参数</th><th>位置</th><th>类型</th><th>必填</th><th>说明</th></tr></thead>
              <tbody>
                {e.params.map((p) => (
                  <tr key={p.name}>
                    <td><code>{p.name}</code></td>
                    <td className="muted">{p.in === 'path' ? '路径' : '查询串'}</td>
                    <td className="muted">{p.type}</td>
                    <td>{p.required ? '是' : <span className="muted">否</span>}</td>
                    <td>{p.desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <div className="mcard onto-card">
        <div className="sec-head"><h2>在线调试</h2><span className="muted small">返回值按当前的知识图谱和主数据实时计算，改了图谱或主数据再发一次就能看到变化</span></div>
        <ApiConsole key={e.id} endpoint={e} />
      </div>
    </>
  )
}

function AccessPage() {
  const s = useOntology()
  const [name, setName] = useState('')
  const [scope, setScope] = useState<Scope>('all')
  const [fresh, setFresh] = useState<string | null>(null)
  const line = (label: string, value: string) => (
    <div className="onto-access-line"><span className="muted">{label}</span><code>{value}</code><CopyButton text={value} /></div>
  )
  return (
    <>
      <div className="mcard onto-card">
        <div className="sec-head"><h2>接入地址</h2></div>
        {line('MCP Server', MCP_URL)}
        {line('REST API', location.origin + REST_BASE)}
        <div className="step-label">MCP 客户端配置</div>
        <div className="onto-snippet"><pre className="raw">{MCP_CONFIG}</pre><CopyButton text={MCP_CONFIG} /></div>
        <div className="muted small">MCP 工具和 REST 接口一一对应，共 {ENDPOINTS.length} 个，其中 {ENDPOINTS.length - s.disabled.length} 个已启用。</div>
      </div>
      <div className="mcard onto-card">
        <div className="sec-head"><h2>访问凭证</h2><span className="muted small">每个 AI 客户端用一个，按权限范围限制它能读什么</span></div>
        <div className="onto-add onto-key-add">
          <input className="cell-input" placeholder="凭证名称，如「补货建议 Agent」" value={name} onChange={(e) => setName(e.target.value)} />
          <select value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
            {(Object.keys(SCOPE_LABEL) as Scope[]).map((k) => <option key={k} value={k}>{SCOPE_LABEL[k]}</option>)}
          </select>
          <button className="btn primary" disabled={!name.trim()} onClick={() => { setFresh(ontology.addKey(name.trim(), scope)); setName('') }}>
            <Plus size={13} />新建凭证
          </button>
        </div>
        {fresh && (
          <div className="onto-fresh">
            <KeyRound size={13} />
            <div>
              <div>新凭证只显示这一次，请现在复制保存：</div>
              <code>{fresh}</code>
            </div>
            <CopyButton text={fresh} />
            <button className="link" onClick={() => setFresh(null)}>我已保存</button>
          </div>
        )}
        <div className="catalog-wrap">
          <table className="catalog">
            <thead><tr><th>名称</th><th>凭证</th><th>权限范围</th><th>创建时间</th><th>最近使用</th><th>状态</th><th /></tr></thead>
            <tbody>
              {s.keys.map((k) => (
                <tr key={k.id} className={k.revoked ? 'onto-revoked' : undefined}>
                  <td>{k.name}</td>
                  <td><code>{k.masked}</code></td>
                  <td>{SCOPE_LABEL[k.scope]}</td>
                  <td className="muted nowrap">{shortTime(k.createdAt)}</td>
                  <td className="muted nowrap">{k.lastUsed ? shortTime(k.lastUsed) : '从未使用'}</td>
                  <td><span className={'status ' + (k.revoked ? '' : 'ok')}>{k.revoked ? '已吊销' : '有效'}</span></td>
                  <td className="nowrap">
                    {!k.revoked && <button className="link" onClick={() => { if (window.confirm(`吊销凭证「${k.name}」？使用它的客户端会立即失去访问。`)) ontology.revokeKey(k.id) }}>吊销</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}

function LogsPage({ onOpen }: { onOpen: (id: string) => void }) {
  const s = useOntology()
  return (
    <div className="catalog-wrap">
      <table className="catalog">
        <thead><tr><th>时间</th><th>调用方</th><th>接口</th><th>状态</th><th>耗时</th><th>摘要</th></tr></thead>
        <tbody>
          {s.logs.map((l) => (
            <tr key={l.id}>
              <td className="muted nowrap num">{shortTime(l.at)}</td>
              <td className="nowrap">{l.caller}</td>
              <td>{endpointOf(l.endpoint) ? <button className="link mono" onClick={() => onOpen(l.endpoint)}>{l.endpoint}</button> : <code>{l.endpoint}</code>}</td>
              <td><span className={'status ' + (l.status < 300 ? 'ok' : 'bad')}>{l.status}</span></td>
              <td className="muted nowrap num">{l.ms} ms</td>
              <td>{l.summary}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!s.logs.length && <div className="tree-empty catalog-empty">还没有调用记录</div>}
    </div>
  )
}

/** Interface management: what AI clients can call, how they connect, and what they have called. */
export default function ApiView({ tab, onTab, endpointId, onEndpoint }: {
  tab: ApiTab
  onTab: (t: ApiTab) => void
  endpointId: string
  onEndpoint: (id: string) => void
}) {
  const s = useOntology()
  const endpoint = endpointOf(endpointId) ?? ENDPOINTS[0]
  return (
    <div className="mws">
      <div className="tabs mtoolbar">
        <Plug size={14} className="muted" />
        <span className="mtoolbar-title">接口管理</span>
        <div className="seg mini">
          {TABS.map(([t, label]) => (
            <button key={t} className={tab === t ? 'on' : ''} onClick={() => onTab(t)}>{label}{t === 'logs' && <span className="muted"> {s.logs.length}</span>}</button>
          ))}
        </div>
        <span className="grow" />
        <span className="muted small nowrap">让 AI 读取业务知识图谱和主数据</span>
      </div>
      <div className="mws-body mpage onto-api">
        <div className="formula-note onto-notice">
          <Info size={13} />
          <span>这是前端示例：接口还没有在后端实现，地址、凭证和调用日志都是演示数据；「在线调试」的返回值由本页面按当前数据算出。</span>
        </div>
        {tab === 'endpoints' && <EndpointPage endpoint={endpoint} />}
        {tab === 'access' && <AccessPage />}
        {tab === 'logs' && <LogsPage onOpen={onEndpoint} />}
      </div>
    </div>
  )
}
