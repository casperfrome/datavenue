import DOMPurify from 'dompurify'
import { marked } from 'marked'

// Non-anchor links open in a new tab so clicking relative or external links never wipes SPA state.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const href = (node.getAttribute('href') ?? '').trim()
    if (href && !href.startsWith('#')) {
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener noreferrer')
    }
  }
})

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-')
}

/** Markdown (GitHub flavour) to HTML that is safe to put in the page, with heading ids for `#anchor` links. */
export function renderMarkdown(text: string): string {
  const counts = new Map<string, number>()
  const renderer = new marked.Renderer()
  renderer.heading = function ({ tokens, depth }) {
    const inner = this.parser.parseInline(tokens)
    const base = slugify(inner) || `section-${depth}`
    const n = counts.get(base) ?? 0
    counts.set(base, n + 1)
    const id = n ? `${base}-${n}` : base
    return `<h${depth} id="${id}">${inner}</h${depth}>\n`
  }
  const html = marked.parse(text, { gfm: true, async: false, renderer })
  return DOMPurify.sanitize(html, { ADD_ATTR: ['id', 'target', 'rel'] })
}
