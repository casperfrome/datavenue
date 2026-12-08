import { STATUS_HINT, STATUS_LABEL, type Status } from '../../metrics'

export function StatusBadge({ status }: { status: Status }) {
  return <span className={'status-badge ' + status} title={STATUS_HINT[status]}>{STATUS_LABEL[status]}</span>
}

export function StatusDot({ status }: { status: Status }) {
  return <span className={'status-dot ' + status} title={`${STATUS_LABEL[status]}：${STATUS_HINT[status]}`} />
}
