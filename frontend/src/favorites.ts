import { useSyncExternalStore } from 'react'
import { api, errorText, type FavoriteKind, type FavoriteRef } from './api'
import { withOwner } from './requests'

interface State {
  keys: ReadonlySet<string>
  pending: ReadonlySet<string>
  loaded: boolean
  error: string | null
  retry?: () => void
  revision: number
}

let state: State = { keys: new Set(), pending: new Set(), loaded: false, error: null, revision: 0 }
const listeners = new Set<() => void>()
const keyOf = (kind: FavoriteKind, id: string | number) => `${kind}:${id}`
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const commit = (patch: Partial<State>) => { state = { ...state, ...patch }; listeners.forEach((l) => l()) }
export const useFavorites = () => useSyncExternalStore(subscribe, () => state)
export const isFavorite = (s: State, kind: FavoriteKind, id: string | number) => s.keys.has(keyOf(kind, id))
export const favoritePending = (s: State, kind: FavoriteKind, id: string | number) => s.pending.has(keyOf(kind, id))

let generation = 0
export async function refreshFavorites(quiet = false) {
  if (state.pending.size) return
  const seq = ++generation
  try {
    const refs = await withOwner({ key: 'favorites-load', label: '读取收藏', retry: () => refreshFavorites(), quiet }, () => api.favorites())
    if (seq !== generation) return
    const keys = new Set(refs.map((r) => keyOf(r.kind, r.id)))
    const changed = keys.size !== state.keys.size || [...keys].some((k) => !state.keys.has(k))
    commit({ keys, loaded: true, error: null, retry: undefined, revision: state.revision + Number(changed) })
  } catch (e) {
    if (seq === generation && !quiet) commit({ error: errorText(e), retry: () => refreshFavorites() })
  }
}

export function clearFavoriteError() {
  if (state.error) commit({ error: null, retry: undefined })
}

export async function setFavorite(kind: FavoriteKind, id: string | number, value: boolean) {
  const key = keyOf(kind, id)
  if (!state.loaded || state.pending.has(key)) return
  ++generation // An earlier list response must not overwrite this mutation.
  commit({ pending: new Set(state.pending).add(key), error: null })
  try {
    const ref: FavoriteRef = { kind, id: String(id) }
    await withOwner({ key: 'favorite:' + key, label: value ? '收藏' : '取消收藏',
      retry: () => setFavorite(kind, id, value) }, () => api.setFavorite(ref, value))
    const keys = new Set(state.keys)
    if (value) keys.add(key)
    else keys.delete(key)
    commit({ keys, revision: state.revision + 1 })
  } catch (e) {
    commit({ error: errorText(e), retry: () => setFavorite(kind, id, value) })
  } finally {
    const pending = new Set(state.pending)
    pending.delete(key)
    commit({ pending })
  }
}

/** Local resource deletes already cascade in SQLite; update all open controls at the same time. */
export function forgetFavorites(kind: FavoriteKind, ids: (string | number)[]) {
  ++generation
  const keys = new Set(state.keys)
  ids.forEach((id) => keys.delete(keyOf(kind, id)))
  commit({ keys, revision: state.revision + 1 })
}

window.addEventListener('focus', () => { if (!state.pending.size) refreshFavorites(true) })
