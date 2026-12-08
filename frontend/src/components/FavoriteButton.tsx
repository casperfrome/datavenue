import { Loader2, Star } from 'lucide-react'
import { type FavoriteKind } from '../api'
import { favoritePending, isFavorite, setFavorite, useFavorites } from '../favorites'
import { IconButton } from './Tooltip'

export default function FavoriteButton({ kind, id, row = false }: { kind: FavoriteKind; id: string | number; row?: boolean }) {
  const s = useFavorites()
  const active = isFavorite(s, kind, id)
  const pending = favoritePending(s, kind, id)
  return <IconButton label={pending ? '正在更新收藏' : active ? '取消收藏' : '收藏'} aria-pressed={active}
    className={'icon-btn favorite-btn' + (active ? ' is-favorite' : '') + (row ? ' row-favorite' : '')}
    disabled={!s.loaded || pending} aria-busy={pending} draggable={false}
    onPointerDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}
    onDoubleClick={(e) => e.stopPropagation()} onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}
    onClick={(e) => { e.stopPropagation(); setFavorite(kind, id, !active) }}>
    {pending ? <Loader2 size={13} className="spin" /> : <Star size={13} fill={active ? 'currentColor' : 'none'} />}
  </IconButton>
}
