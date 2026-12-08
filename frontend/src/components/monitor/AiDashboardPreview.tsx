import { AlertTriangle, Sparkles, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MonitorGroupDashboardData } from '../../api'

function safeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value ?? null)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function escapeInlineScriptEnd(code: string): string {
  return (code || '').replace(/<\/script/gi, '<\\/script')
}

function escapeInlineStyleEnd(code: string): string {
  return (code || '').replace(/<\/style/gi, '<\\/style')
}

function buildSrcDoc(html: string, css: string, js: string, data: MonitorGroupDashboardData | null): string {
  const dataJson = safeJsonForScriptTag(data)
  const safeCss = escapeInlineStyleEnd(css)
  const safeJs = escapeInlineScriptEnd(js)

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    background: #f4f6fa;
    color: #0f172a;
    -webkit-font-smoothing: antialiased;
  }
</style>
<style id="gd-user-css">
${safeCss}
</style>
</head>
<body>
${html || ''}
<script>
(function () {
  var listeners = [];
  window.GD_MONITOR_DATA = ${dataJson};
  function reportErr(err, line, col) {
    var msg = '';
    if (err && typeof err === 'object') {
      msg = err.message ? String(err.message) : String(err);
      if (err.stack) msg = String(err.stack).split('\\n').slice(0, 4).join('\\n');
    } else {
      msg = String(err || '脚本执行异常');
    }
    try {
      window.parent.postMessage({
        type: 'gd-ai-preview-error',
        message: msg,
        line: line || null,
        col: col || null
      }, '*');
    } catch (_) {}
  }
  window.__gdReportError = reportErr;
  window.GDMonitor = {
    getData: function () { return window.GD_MONITOR_DATA; },
    onData: function (fn) {
      if (typeof fn !== 'function') return;
      listeners.push(fn);
      if (window.GD_MONITOR_DATA) {
        try { fn(window.GD_MONITOR_DATA); } catch (err) { reportErr(err); }
      }
    }
  };
  window.addEventListener('error', function (ev) {
    reportErr(ev.error || ev.message || 'Runtime Error', ev.lineno, ev.colno);
  });
  window.addEventListener('unhandledrejection', function (ev) {
    reportErr(ev.reason || 'Unhandled Promise Rejection');
  });
  window.addEventListener('message', function (ev) {
    var payload = ev && ev.data;
    if (payload && payload.type === 'gd-ai-update-data') {
      window.GD_MONITOR_DATA = payload.data;
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](payload.data); } catch (err) { reportErr(err); }
      }
    }
  });
})();
</script>
<script id="gd-user-js">
try {
${safeJs}
} catch (err) {
  if (window.__gdReportError) window.__gdReportError(err);
}
</script>
</body>
</html>`
}

export default function AiDashboardPreview({
  html,
  css,
  js,
  data,
  reloadKey = 0,
  onFixRuntimeError,
}: {
  html: string
  css: string
  js: string
  data: MonitorGroupDashboardData | null
  reloadKey?: number
  onFixRuntimeError?: (errorMessage: string) => void
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [errorEntry, setErrorEntry] = useState<{ key: string; message: string } | null>(null)

  const srcDoc = useMemo(
    () => buildSrcDoc(html, css, js, data),
    [html, css, js, data],
  )
  const docKey = `${reloadKey}:${srcDoc.length}:${html.length}:${css.length}:${js.length}`
  const runtimeError = errorEntry && errorEntry.key === docKey ? errorEntry.message : null

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return
      const payload = ev.data as { type?: string; message?: string; line?: number | null } | null
      if (payload && payload.type === 'gd-ai-preview-error' && payload.message) {
        const suffix = payload.line ? ` (line ${payload.line})` : ''
        setErrorEntry({ key: docKey, message: `${payload.message}${suffix}` })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [docKey])

  return (
    <div className="mon-ai-preview-wrap">
      {runtimeError && (
        <div className="mon-ai-runtime-err" role="alert">
          <AlertTriangle size={14} style={{ flex: 'none', marginTop: 1 }} />
          <div className="mon-ai-runtime-err-text">
            <strong>看板脚本运行报错：</strong>
            <code>{runtimeError}</code>
          </div>
          {onFixRuntimeError && (
            <button
              type="button"
              className="btn primary"
              style={{ height: 26, flex: 'none' }}
              onClick={() => onFixRuntimeError(runtimeError)}
            >
              <Sparkles size={11} />让 AI 修复
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24, flex: 'none' }}
            onClick={() => setErrorEntry(null)}
            aria-label="忽略报错提示"
          >
            <X size={13} />
          </button>
        </div>
      )}
      <iframe
        key={reloadKey}
        ref={iframeRef}
        className="mon-ai-preview-iframe"
        title="AI 生成监控看板预览"
        sandbox="allow-scripts"
        srcDoc={srcDoc}
      />
    </div>
  )
}
