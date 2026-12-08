import { Check, Copy, Loader2, Play } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { getOntology, ontology, useOntology } from '../../ontology'
import { callEndpoint, requestUrl, type ApiResult, type Endpoint } from '../../ontologyApi'

const CALLERS = ['在线调试', 'Claude 桌面端', '观远 ChatBI 问数']

/** A button that copies text and says so for a moment. */
export function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async () => {
    try { await navigator.clipboard.writeText(text) } catch { return }
    setDone(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setDone(false), 1500)
  }
  return <button className="btn onto-copy" onClick={() => void copy()}>{done ? <Check size={12} /> : <Copy size={12} />}{done ? '已复制' : label}</button>
}

/** Try an interface: fill in the parameters, send, and read what the current ontology answers. */
export default function ApiConsole({ endpoint: e }: { endpoint: Endpoint }) {
  const s = useOntology()
  const [args, setArgs] = useState<Record<string, string>>(() => Object.fromEntries(e.params.map((p) => [p.name, p.example])))
  const [caller, setCaller] = useState(CALLERS[0])
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<(ApiResult & { ms: number }) | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  const url = requestUrl(e, args)
  const mcp = JSON.stringify({
    method: 'tools/call',
    params: { name: e.id, arguments: Object.fromEntries(e.params.map((p) => [p.name, (args[p.name] ?? '').trim()]).filter(([, v]) => v)) },
  }, null, 2)

  const send = () => {
    const ms = 60 + Math.round(Math.random() * 320)
    setRunning(true)
    timer.current = setTimeout(() => {
      // Answer from the store as it is when the reply lands, not as it was when this was rendered.
      const r = callEndpoint(getOntology(), e, args)
      ontology.log({ caller, endpoint: e.id, status: r.status, ms, summary: r.summary })
      setResult({ ...r, ms })
      setRunning(false)
    }, ms)
  }
  const body = result ? JSON.stringify(result.body, null, 2) : ''

  return (
    <div className="onto-console">
      <div className="onto-console-form">
        {e.params.map((p) => {
          const options = p.options?.(s)
          const v = args[p.name] ?? ''
          const set = (x: string) => setArgs({ ...args, [p.name]: x })
          return (
            <label key={p.name} className="tech-field" title={p.desc}>
              <span><code>{p.name}</code>{p.required && <i className="bad-text">*</i>}</span>
              {options ? (
                <select value={v} onChange={(ev) => set(ev.target.value)}>
                  {!p.required && <option value="">（不传）</option>}
                  {[...new Set([...options, ...(v ? [v] : [])])].map((x) => <option key={x}>{x}</option>)}
                </select>
              ) : <input className="mono" value={v} placeholder={p.required ? '必填' : '可选'} spellCheck={false} onChange={(ev) => set(ev.target.value)}
                onKeyDown={(ev) => { if (ev.key === 'Enter' && !running) send() }} />}
            </label>
          )
        })}
        {!e.params.length && <span className="muted small">这个接口不需要参数</span>}
      </div>
      <div className="onto-console-req">
        <div>
          <div className="step-label">REST</div>
          <pre className="raw">{e.method} {url}</pre>
        </div>
        <div>
          <div className="step-label">MCP</div>
          <pre className="raw">{mcp}</pre>
        </div>
      </div>
      <div className="onto-console-send">
        <label className="tech-field">
          <span>调用方</span>
          <select value={caller} onChange={(ev) => setCaller(ev.target.value)}>{CALLERS.map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <span className="grow" />
        <button className="btn primary" disabled={running} onClick={send}>
          {running ? <Loader2 size={13} className="spin" /> : <Play size={13} />}发送
        </button>
      </div>
      {result && (
        <div className="onto-console-res">
          <div className="onto-console-status">
            <span className={'status ' + (result.status < 300 ? 'ok' : 'bad')}>{result.status}</span>
            <span className="muted small num">{result.ms} ms · {new Blob([body]).size.toLocaleString()} 字节</span>
            <span className="small">{result.summary}</span>
            <span className="grow" />
            <CopyButton text={body} />
          </div>
          <pre className="raw onto-json">{body}</pre>
        </div>
      )}
    </div>
  )
}
