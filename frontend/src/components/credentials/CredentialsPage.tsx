import { CheckCircle2, KeyRound, Loader2, LogIn, PlugZap, RefreshCw, Save, Trash2, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errorText, type Credentials } from '../../api'
import RequestMonitor from '../RequestMonitor'
import TopNav from '../TopNav'

const time = (iso: string | null) => (iso ? iso.replace('T', ' ').slice(0, 16) : '未知')

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <><dt className="muted">{label}</dt><dd>{children}</dd></>
}

/** 凭证管理: Guandata login, Feishu app credentials, and DeepSeek API key (stored locally in SQLite, shown in clear). */
export default function CredentialsPage({ active }: { active: boolean }) {
  const [cred, setCred] = useState<Credentials | null>(null)
  const [loading, setLoading] = useState(false)
  const [startingLogin, setStartingLogin] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [test, setTest] = useState<{ ok: boolean; message: string } | 'running' | null>(null)
  const [deepseekInput, setDeepseekInput] = useState('')
  const [deepseekSaving, setDeepseekSaving] = useState(false)
  const [deepseekFeedback, setDeepseekFeedback] = useState<{ ok: boolean; message: string } | 'testing' | null>(null)
  const [dingtalkTest, setDingtalkTest] = useState<{ ok: boolean; message: string } | 'running' | null>(null)
  const inFlightRef = useRef(false)
  const hasCredRef = useRef(false)
  const prevFeishuKeyRef = useRef<string | null>(null)
  const deepseekDirtyRef = useRef(false)

  const load = useCallback(async (opts: { manual?: boolean; notifyAuth?: boolean } = {}) => {
    if (inFlightRef.current) return null
    inFlightRef.current = true
    if (opts.manual || !hasCredRef.current) setLoading(true)
    if (opts.manual) {
      setTest((cur) => (cur === 'running' ? cur : null))
      setDeepseekFeedback((cur) => (cur === 'testing' ? cur : null))
      setDingtalkTest((cur) => (cur === 'running' ? cur : null))
    }
    try {
      const next = await api.credentials()
      const feishuKey = `${next.feishu.configured}:${next.feishu.appId ?? ''}:${next.feishu.secretMasked ?? ''}`
      if (prevFeishuKeyRef.current !== null && prevFeishuKeyRef.current !== feishuKey) {
        setTest((cur) => (cur === 'running' ? cur : null))
      }
      prevFeishuKeyRef.current = feishuKey
      if (!deepseekDirtyRef.current || opts.manual) {
        setDeepseekInput(next.deepseek.apiKey ?? '')
        deepseekDirtyRef.current = false
      }
      hasCredRef.current = true
      setCred(next)
      setError(null)
      if (opts.notifyAuth) window.dispatchEvent(new CustomEvent('dv:auth-changed'))
      return next
    } catch (e) {
      setError(errorText(e))
      return null
    } finally {
      inFlightRef.current = false
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (active) void load()
  }, [active, load])

  // Poll only while this page is active AND QR login is running, sequentially without stacking slow requests.
  const loggingIn = !!cred?.guan.loggingIn
  useEffect(() => {
    if (!active || !loggingIn) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      const next = await load({ notifyAuth: true })
      if (stopped) return
      if (next && !next.guan.loggingIn) {
        window.dispatchEvent(new CustomEvent('dv:auth-changed'))
        return
      }
      timer = setTimeout(() => { void tick() }, 2000)
    }
    timer = setTimeout(() => { void tick() }, 2000)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [active, loggingIn, load])

  const login = async () => {
    if (startingLogin || cred?.guan.loggingIn) return
    setStartingLogin(true)
    setError(null)
    try {
      await api.login()
      await load({ notifyAuth: true })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setStartingLogin(false)
    }
  }

  const testFeishu = async () => {
    setTest('running')
    try {
      setTest(await api.testFeishu())
    } catch (e) {
      setTest({ ok: false, message: errorText(e) })
    }
  }

  const saveDeepseek = async (value: string) => {
    if (deepseekSaving) return
    setDeepseekSaving(true)
    setDeepseekFeedback(null)
    try {
      const saved = await api.saveDeepseek(value)
      setCred((cur) => (cur ? { ...cur, deepseek: saved } : cur))
      setDeepseekInput(saved.apiKey ?? '')
      deepseekDirtyRef.current = false
      setDeepseekFeedback({ ok: true, message: saved.configured ? '已保存 DeepSeek API Key' : '已清空 DeepSeek API Key' })
    } catch (e) {
      setDeepseekFeedback({ ok: false, message: errorText(e) })
    } finally {
      setDeepseekSaving(false)
    }
  }

  const testDeepseek = async () => {
    setDeepseekFeedback('testing')
    try {
      setDeepseekFeedback(await api.testDeepseek())
    } catch (e) {
      setDeepseekFeedback({ ok: false, message: errorText(e) })
    }
  }

  const testDingtalk = async () => {
    setDingtalkTest('running')
    try {
      setDingtalkTest(await api.testDingtalk())
    } catch (e) {
      setDingtalkTest({ ok: false, message: errorText(e) })
    }
  }

  const g = cred?.guan
  const f = cred?.feishu
  const d = cred?.deepseek
  const dt = cred?.dingtalk
  const guanBusy = startingLogin || !!g?.loggingIn
  const deepseekTrimmed = deepseekInput.trim()
  const deepseekDirty = deepseekTrimmed !== (d?.apiKey ?? '')
  const deepseekBusy = deepseekSaving || deepseekFeedback === 'testing'
  return (
    <div className="app">
      <header className="topbar">
        <TopNav page="credentials" />
        <span className="grow" />
        <RequestMonitor />
      </header>
      <div className="cred-page">
        <div className="cred-head">
          <h1><KeyRound size={18} />凭证管理</h1>
          <button className="btn" disabled={loading} onClick={() => { void load({ manual: true, notifyAuth: true }) }}>
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />{loading ? '刷新中…' : '刷新'}
          </button>
        </div>
        {error && (
          <div role="alert" className="error-box">
            {error}{' '}
            <button className="link" onClick={() => { void load({ manual: true }) }}>重试</button>
          </div>
        )}
        {!cred ? (!error && <div className="center muted"><Loader2 size={16} className="spin" /></div>) : (
          <div className="cred-cards">
            <section className="cred-card">
              <div className="cred-card-head">
                <h2>观远凭证</h2>
                <span className={'cred-state ' + (g!.valid ? 'ok' : 'bad')}>
                  <span className={'dot ' + (g!.valid ? 'ok' : 'bad')} />
                  {g!.valid ? '有效' : g!.statusError ? '检测失败' : '未登录或已过期'}
                </span>
              </div>
              <dl className="cred-fields">
                <Row label="账号">{g!.name ?? '—'}</Row>
                <Row label="有效期至">{g!.valid ? time(g!.expiresAt) : '—'}</Row>
                <Row label="凭证文件"><code>{g!.path}</code></Row>
              </dl>
              {g!.statusError && <div className="cred-result bad"><XCircle size={13} /><span>{g!.statusError}</span></div>}
              {g!.loginError && <div className="cred-result bad"><XCircle size={13} /><span>{g!.loginError}</span></div>}
              <div className="cred-actions">
                <button className={'btn' + (g!.valid ? '' : ' primary')} onClick={() => { void login() }} disabled={guanBusy}>
                  {guanBusy ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}
                  {startingLogin ? '正在启动…' : g!.loggingIn ? '等待扫码…' : g!.valid ? '重新登录' : '扫码登录'}
                </button>
                <span className="muted small">用钉钉扫码登录观远，会打开一个单独的浏览器窗口。</span>
              </div>
            </section>

            <section className="cred-card">
              <div className="cred-card-head">
                <h2>飞书凭证</h2>
                <span className={'cred-state ' + (f!.configured ? 'ok' : 'bad')}><span className={'dot ' + (f!.configured ? 'ok' : 'bad')} />{f!.configured ? '已配置' : '未配置'}</span>
              </div>
              <dl className="cred-fields">
                <Row label="App ID">{f!.appId ? <code>{f!.appId}</code> : '—'}</Row>
                <Row label="App Secret">{f!.secretMasked ? <code>{f!.secretMasked}</code> : '—'}</Row>
                <Row label="来源">{f!.source === 'env' ? '后端进程环境变量' : f!.source ?? '—'}</Row>
                <Row label="Skill"><code>{f!.skillPath}</code></Row>
              </dl>
              {test && test !== 'running' && (
                <div className={'cred-result ' + (test.ok ? 'ok' : 'bad')}>
                  {test.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}<span>{test.message}</span>
                </div>
              )}
              <div className="cred-actions">
                <button className="btn primary" onClick={testFeishu} disabled={test === 'running' || !f!.configured}>
                  {test === 'running' ? <Loader2 size={13} className="spin" /> : <PlugZap size={13} />}测试连接
                </button>
                <span className="muted small">使用本机 lark-api skill 的应用凭证（FEISHU_APP_ID / FEISHU_APP_SECRET），在此只读；修改请编辑 ~/.zshrc。</span>
              </div>
            </section>

            <section className="cred-card">
              <div className="cred-card-head">
                <h2>DeepSeek 凭证</h2>
                <span className={'cred-state ' + (d!.configured ? 'ok' : 'bad')}>
                  <span className={'dot ' + (d!.configured ? 'ok' : 'bad')} />
                  {d!.configured ? '已配置' : '未配置'}
                </span>
              </div>
              <dl className="cred-fields">
                <Row label="API Key">
                  <input
                    type="text"
                    className="cred-input"
                    value={deepseekInput}
                    placeholder="sk-..."
                    spellCheck={false}
                    autoComplete="off"
                    disabled={deepseekSaving}
                    onChange={(e) => {
                      setDeepseekInput(e.target.value)
                      deepseekDirtyRef.current = e.target.value.trim() !== (d?.apiKey ?? '')
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && deepseekDirty && deepseekTrimmed) {
                        void saveDeepseek(deepseekInput)
                      }
                    }}
                  />
                </Row>
                <Row label="更新时间">{d!.configured ? time(d!.updatedAt) : '—'}</Row>
                <Row label="存储位置"><code>{d!.storage}</code></Row>
              </dl>
              {deepseekFeedback && deepseekFeedback !== 'testing' && (
                <div className={'cred-result ' + (deepseekFeedback.ok ? 'ok' : 'bad')}>
                  {deepseekFeedback.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  <span>{deepseekFeedback.message}</span>
                </div>
              )}
              <div className="cred-actions">
                <button
                  className={'btn' + (deepseekDirty || !d!.configured ? ' primary' : '')}
                  disabled={deepseekBusy || !deepseekDirty || !deepseekTrimmed}
                  onClick={() => { void saveDeepseek(deepseekInput) }}
                >
                  {deepseekSaving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}保存
                </button>
                <button
                  className="btn"
                  disabled={deepseekBusy || !d!.configured || deepseekDirty}
                  onClick={() => { void testDeepseek() }}
                  title={deepseekDirty ? '请先保存修改后再测试连接' : undefined}
                >
                  {deepseekFeedback === 'testing' ? <Loader2 size={13} className="spin" /> : <PlugZap size={13} />}测试连接
                </button>
                <button
                  className="btn"
                  disabled={deepseekBusy || !d!.configured}
                  onClick={() => { void saveDeepseek('') }}
                >
                  <Trash2 size={13} />清空
                </button>
                <span className="muted small">明文保存于本机 SQLite（meta 表），修改后点击保存生效。</span>
              </div>
            </section>

            {dt && (
              <section className="cred-card">
                <div className="cred-card-head">
                  <h2>钉钉通讯录（dws CLI）</h2>
                  <span className={'cred-state ' + (dt.authenticated ? 'ok' : 'bad')}>
                    <span className={'dot ' + (dt.authenticated ? 'ok' : 'bad')} />
                    {dt.authenticated ? '已登录' : dt.installed ? '未登录或已过期' : '未安装'}
                  </span>
                </div>
                <dl className="cred-fields">
                  <Row label="当前账号">{dt.userName ?? '—'}</Row>
                  <Row label="所属组织">{dt.corpName ?? '—'}</Row>
                  <Row label="有效期至">{dt.authenticated ? time(dt.expiresAt) : '—'}</Row>
                  <Row label="CLI 路径">{dt.path ? <code>{dt.path}{dt.cliVersion ? ` (${dt.cliVersion})` : ''}</code> : '—'}</Row>
                </dl>
                {dt.error && !dt.authenticated && (
                  <div className="cred-result bad"><XCircle size={13} /><span>{dt.error}</span></div>
                )}
                {dingtalkTest && dingtalkTest !== 'running' && (
                  <div className={'cred-result ' + (dingtalkTest.ok ? 'ok' : 'bad')}>
                    {dingtalkTest.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                    <span>{dingtalkTest.message}</span>
                  </div>
                )}
                <div className="cred-actions">
                  <button
                    className="btn primary"
                    onClick={() => { void testDingtalk() }}
                    disabled={dingtalkTest === 'running' || !dt.installed}
                  >
                    {dingtalkTest === 'running' ? <Loader2 size={13} className="spin" /> : <PlugZap size={13} />}
                    测试连接
                  </button>
                  <span className="muted small">
                    只读调用本机 dws CLI，用于「性能分析」识别 ETL 责任人所在部门与岗位；登录过期请在终端运行 <code>dws auth login</code>。
                  </span>
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
