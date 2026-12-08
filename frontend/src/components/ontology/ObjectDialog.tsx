import { X } from 'lucide-react'
import { useState } from 'react'
import { KIND_LABEL, codeError, ontology, useOntology, type ObjectInput, type ObjectKind } from '../../ontology'
import ModalBackdrop from '../ModalBackdrop'
import ModalDialog from '../ModalDialog'
import { IconButton } from '../Tooltip'

/** Add an object type to the schema layer. */
export default function ObjectDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const s = useOntology()
  const [v, setV] = useState<ObjectInput>({ name: '', code: '', domain: s.domains[0].id, kind: 'entity', grain: false, desc: '' })
  const [tried, setTried] = useState(false)
  const set = (p: Partial<ObjectInput>) => setV({ ...v, ...p })
  const error = (!v.name.trim() && '名称必填') || codeError(v.code, s.objects.map((o) => o.code))

  const create = () => {
    setTried(true)
    if (!error) onCreated(ontology.addObject({ ...v, name: v.name.trim(), desc: v.desc.trim() }))
  }

  return (
    <ModalBackdrop className="modal-bg" onClose={onClose}>
      <ModalDialog className="modal" aria-label="新增对象类型">
        <div className="panel-head">
          <span className="panel-title">新增对象类型</span>
          <IconButton label="关闭" onClick={onClose}><X size={14} /></IconButton>
        </div>
        <div className="onto-dialog-scroll">
          <div className="form-grid onto-dialog-body" style={{ padding: 0 }}>
            <label>名称<i>*</i></label>
            <input autoFocus value={v.name} placeholder="如：会员" onChange={(e) => set({ name: e.target.value })} />
            <label>编码<i>*</i></label>
            <div>
              <input className="mono" value={v.code} placeholder="如：member" spellCheck={false} onChange={(e) => set({ code: e.target.value.trim() })} />
              <div className="hint muted">小写字母、数字和下划线；也是接口里引用它的名字。</div>
            </div>
            <label>业务域</label>
            <select value={v.domain} onChange={(e) => set({ domain: e.target.value })}>
              {s.domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <label>类型</label>
            <select value={v.kind} onChange={(e) => set({ kind: e.target.value as ObjectKind })}>
              {(['entity', 'event'] as const).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
            <label>粒度</label>
            <div>
              <label className="onto-check">
                <input type="checkbox" checked={v.grain} onChange={(e) => set({ grain: e.target.checked })} />
                作为主数据的维护粒度
              </label>
              <div className="hint muted">勾选后它会出现在「主数据管理」里，并预留一张 <code>dim_{v.code || '编码'}</code> 维表。</div>
            </div>
            <label>说明</label>
            <textarea rows={3} value={v.desc} placeholder="它在业务里指什么" onChange={(e) => set({ desc: e.target.value })} />
          </div>
        </div>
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
