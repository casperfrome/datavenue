/**
 * Jumps between the metric page and the ontology page. Both stay mounted, so a jump is a request the other page
 * picks up while rendering: `seq` tells a new request from one it has already followed.
 */
import { useSyncExternalStore } from 'react'
import { navigate } from './route'

export type OntologyTarget =
  /** An object type on the graph, optionally opened down to its warehouse tables. */
  | { object: string; dataLayer?: boolean }
  /** A grain's master data. */
  | { grain: string }

interface Links {
  ontology: (OntologyTarget & { seq: number }) | null
  metric: { id: string; seq: number } | null
  sql: { sql: string; title?: string; seq: number } | null
}

let links: Links = { ontology: null, metric: null, sql: null }
let seq = 0
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
function set(patch: Partial<Links>) {
  links = { ...links, ...patch }
  listeners.forEach((l) => l())
}

/** Whether the metric page may leave what it shows; it asks when there are unsaved edits. */
let metricGuard = () => true
export function setMetricGuard(guard: () => boolean) { metricGuard = guard }

export function openInOntology(target: OntologyTarget) {
  set({ ontology: { ...target, seq: ++seq } })
  navigate('ontology')
}

export function openMetric(id: string) {
  if (!metricGuard()) return
  set({ metric: { id, seq: ++seq } })
  navigate('metrics')
}

export function openSqlInDev(sql: string, title?: string) {
  set({ sql: { sql, title, seq: ++seq } })
  navigate('home')
}

export const useOntologyTarget = () => useSyncExternalStore(subscribe, () => links.ontology)
export const useMetricTarget = () => useSyncExternalStore(subscribe, () => links.metric)
export const useSqlTarget = () => useSyncExternalStore(subscribe, () => links.sql)
