import type * as Monaco from 'monaco-editor'
import { ident } from './api'
import { columnsOf, knownDataset, onNamesLoaded, resolveDataset } from './completion'
import { findStar, renderExpansion, starEnds, starSources } from './sqlStar'

const STAR_CLASS = 'dv-star-expand'

interface Options {
  /** The current tab's dataset bindings (name → id), consulted before the catalog. */
  bindings: () => Record<string, string>
  say: (text: string, pos: Monaco.Position) => void
}

const REASONS = { subquery: '子查询', cte: 'CTE', lateral: 'LATERAL VIEW' }

/** Tab right after a select-list `*` replaces it with the table's columns. */
export function installStarExpand(editor: Monaco.editor.IStandaloneCodeEditor, monaco: typeof Monaco, opts: Options) {
  const key = editor.createContextKey<boolean>('gdwStarBefore', false)
  const update = () => {
    const model = editor.getModel(), pos = editor.getPosition()
    if (!model || !pos) return key.set(false)
    const line = model.getLineContent(pos.lineNumber).slice(0, pos.column - 1)
    if (!line.endsWith('*')) return key.set(false)
    key.set(findStar(model.getValue(), model.getOffsetAt(pos)) !== null)
  }
  editor.onDidChangeCursorPosition(update)
  editor.onDidChangeModel(update)

  // A red squiggle under every `*` that Tab can expand; hovering it shows the app's tooltip.
  const marks = editor.createDecorationsCollection()
  let timer: ReturnType<typeof setTimeout> | undefined
  const mark = () => {
    const model = editor.getModel()
    if (!model) return marks.clear()
    const text = model.getValue(), bindings = opts.bindings()
    const ranges: Monaco.editor.IModelDeltaDecoration[] = []
    for (const end of starEnds(text)) {
      const info = findStar(text, end)
      const sources = info && starSources(info)
      if (!sources?.length || !sources.every((s) => s.name !== null && knownDataset(s.name, bindings))) continue
      const a = model.getPositionAt(end - 1)
      ranges.push({ range: new monaco.Range(a.lineNumber, a.column, a.lineNumber, a.column + 1),
        options: { inlineClassName: STAR_CLASS, stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } })
    }
    marks.set(ranges)
  }
  const schedule = () => { clearTimeout(timer); timer = setTimeout(mark, 150) }
  editor.onDidChangeModelContent(schedule)
  editor.onDidChangeModel(schedule)
  const unsubscribe = onNamesLoaded(schedule)
  editor.onDidDispose(() => { clearTimeout(timer); unsubscribe() })
  schedule()
  // The tooltip layer reads data-tooltip on pointerover at the document; label the span first, while capturing.
  editor.getDomNode()?.addEventListener('pointerover', (e) => {
    if (e.target instanceof HTMLElement && e.target.classList.contains(STAR_CLASS)) e.target.dataset.tooltip = '按Tab展开所有字段'
  }, true)

  const run = async () => {
    const model = editor.getModel(), pos = editor.getPosition()
    if (!model || !pos) return
    const text = model.getValue()
    const info = findStar(text, model.getOffsetAt(pos))
    if (!info) return editor.trigger('keyboard', 'tab', null)
    const sources = starSources(info)
    if (!sources.length) return opts.say('未找到 ' + info.qualifier + ' 对应的表', pos)
    const odd = sources.find((s) => s.name === null)
    if (odd) return opts.say(`${REASONS[odd.reason!]} 的 * 暂不支持展开`, pos)
    const version = model.getVersionId()
    const items: string[] = []
    try {
      for (const s of sources) {
        const found = await resolveDataset(s.name!, opts.bindings())
        if ('error' in found) {
          return opts.say(found.error === 'ambiguous' ? `数据集重名：${s.name}，请先执行一次选定` : '未找到数据集：' + s.name, pos)
        }
        const cols = await columnsOf(found.id)
        if (!cols?.length) return opts.say('字段加载失败：' + s.name, pos)
        const prefix = info.qualifier !== null ? text.slice(info.start, info.end - 1).trim()
          : sources.length > 1 ? ident(s.alias ?? s.name!) + '.' : ''
        for (const c of cols) items.push(prefix + ident(c.name))
      }
    } catch (e) {
      return opts.say(e instanceof Error ? e.message : String(e), pos)
    }
    if (editor.getModel() !== model || model.getVersionId() !== version) return
    const edit = renderExpansion(text, info, items)
    const a = model.getPositionAt(edit.start), b = model.getPositionAt(edit.end)
    editor.pushUndoStop()
    editor.executeEdits('dv-star-expand', [{ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column),
      text: edit.text, forceMoveMarkers: true }])
    editor.pushUndoStop()
    editor.setPosition(model.getPositionAt(edit.start + edit.caret))
    editor.revealPosition(editor.getPosition()!)
  }
  editor.addCommand(monaco.KeyCode.Tab, () => { void run() },
    'gdwStarBefore && editorTextFocus && !editorHasSelection && !suggestWidgetVisible && !inSnippetMode && !inlineSuggestionVisible && !editorReadonly')
}
