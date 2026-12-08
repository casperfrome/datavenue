import { ArrowRight, KeyRound, Trash2, Waypoints, X } from 'lucide-react'
import { useState } from 'react'
import { keyProp, objectOf, ontology, useOntology, type MasterRecord, type ObjectType } from '../../ontology'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { IconButton } from '../Tooltip'

const INPUT_TYPE: Record<string, string> = { DATE: 'date', INT: 'number', DECIMAL: 'number' }

/** What stops a record from being saved, if anything. `others` are the keys already taken. */
function recordError(o: ObjectType, rec: MasterRecord, others: string[]) {
  const key = keyProp(o)!
  const missing = o.props.filter((p) => (p.required || p.key) && !rec[p.code]?.trim())
  if (missing.length) return `必填项为空：${missing.map((p) => p.name).join('、')}`
  return others.includes(rec[key.code].trim()) ? `${key.name} ${rec[key.code]} 已存在` : ''
}

/** One input per property of the object type, so the form follows the schema layer. */
function RecordForm({ object, value, onChange, lockKey }: {
  object: ObjectType
  value: MasterRecord
  onChange: (r: MasterRecord) => void
  lockKey?: boolean
}) {
  return (
    <div className="form-grid onto-form">
      {object.props.map((p) => {
        const v = value[p.code] ?? ''
        const set = (x: string) => onChange({ ...value, [p.code]: x })
        const locked = lockKey && p.key
        return [
          <label key={p.code + ':l'} title={p.code + (p.field ? `\n${p.field}` : '')}>
            {p.key && <KeyRound size={11} className="mfield-pk" />}{p.name}{(p.required || p.key) && <i>*</i>}
          </label>,
          p.options && !locked ? (
            <select key={p.code} value={v} onChange={(e) => set(e.target.value)}>
              <option value="">（未填）</option>
              {[...new Set([...p.options, ...(v ? [v] : [])])].map((x) => <option key={x}>{x}</option>)}
            </select>
          ) : (
            <input key={p.code} className={p.key ? 'mono' : undefined} type={INPUT_TYPE[p.type] ?? 'text'} value={v} readOnly={locked}
              onChange={(e) => set(e.target.value)} />
          ),
        ]
      })}
    </div>
  )
}

/** One master data record, editable, with what the knowledge graph says it points at. */
export default function RecordPanel({ object, record, onClose, onOpenObject }: {
  object: ObjectType
  record: MasterRecord
  onClose: () => void
  onOpenObject: (id: string) => void
}) {
  const s = useOntology()
  const [draft, setDraft] = useState(record)
  const key = keyProp(object)!
  const id = record[key.code]
  const dirty = object.props.some((p) => (draft[p.code] ?? '') !== (record[p.code] ?? ''))
  const error = dirty ? recordError(object, draft, []) : ''
  const out = s.relations.filter((r) => r.from === object.id && r.via)

  return (
    <aside className="panel onto-record">
      <div className="panel-head">
        <span className="panel-title"><code>{id}</code> {record[object.props.find((p) => !p.key)?.code ?? '']}</span>
        <IconButton label="删除这条记录" onClick={() => {
          if (!window.confirm(`删除 ${object.name} ${id}？`)) return
          ontology.removeRecord(object.id, id)
          onClose()
        }}><Trash2 size={14} /></IconButton>
        <IconButton label="关闭" onClick={onClose}><X size={14} /></IconButton>
      </div>
      <div className="mdetail-body onto-detail">
        <RecordForm object={object} value={draft} onChange={setDraft} lockKey />
        {out.length > 0 && (
          <div className="etl-section">
            <div className="etl-title"><Waypoints size={13} />图谱关联</div>
            {out.map((r) => {
              const to = objectOf(s, r.to)
              return (
                <div key={r.id} className="etl-row clickable" title={`在知识图谱中查看「${to?.name}」`} onClick={() => onOpenObject(r.to)}>
                  <span className="muted">{r.name}</span>
                  <ArrowRight size={12} className="muted" />
                  <span className="clickable-text">{to?.name}</span>
                  <span className="grow" />
                  <span>{record[r.via!] || <span className="onto-missing">缺失</span>}</span>
                </div>
              )
            })}
          </div>
        )}
      </div>
      <div className="modal-foot">
        {error ? <span className="bad-text small">{error}</span> : dirty && <span className="muted small">有未保存的修改</span>}
        <span className="grow" />
        <button className="btn" disabled={!dirty} onClick={() => setDraft(record)}>还原</button>
        <button className="btn primary" disabled={!dirty || !!error} onClick={() => ontology.saveRecord(object.id, id, draft)}>保存</button>
      </div>
    </aside>
  )
}

/** Add a record to a grain's master data. */
export function RecordDialog({ object, onClose, onCreated }: { object: ObjectType; onClose: () => void; onCreated: (key: string) => void }) {
  const s = useOntology()
  const [draft, setDraft] = useState<MasterRecord>({})
  const [tried, setTried] = useState(false)
  const key = keyProp(object)!
  const error = recordError(object, draft, (s.records[object.id] ?? []).map((r) => r[key.code]))

  const create = () => {
    setTried(true)
    if (error) return
    const rec = Object.fromEntries(object.props.map((p) => [p.code, (draft[p.code] ?? '').trim()]))
    ontology.addRecord(object.id, rec)
    onCreated(rec[key.code])
  }

  return (
    <ModalBackdrop className="modal-bg" onClose={onClose}>
      <ModalDialog className="modal onto-record-dialog" aria-label="新增记录">
        <div className="panel-head">
          <span className="panel-title">新增{object.name}</span>
          <IconButton label="关闭" onClick={onClose}><X size={14} /></IconButton>
        </div>
        <div className="onto-dialog-scroll"><RecordForm object={object} value={draft} onChange={setDraft} /></div>
        <div className="modal-foot">
          {tried && error && <span className="bad-text small">{error}</span>}
          <span className="grow" />
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" onClick={create}>创建</button>
        </div>
      </ModalDialog>
    </ModalBackdrop>
  )
}
