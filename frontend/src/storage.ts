const LEGACY_PREFIX = 'gdw.'
const CURRENT_PREFIX = 'dv.'

/** One-time migration of browser localStorage keys from legacy `gdw.*` to `dv.*`. */
export function migrateLegacyStorage() {
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(LEGACY_PREFIX)) keys.push(k)
    }
    for (const oldKey of keys) {
      const newKey = CURRENT_PREFIX + oldKey.slice(LEGACY_PREFIX.length)
      if (localStorage.getItem(newKey) === null) {
        const val = localStorage.getItem(oldKey)
        if (val !== null) localStorage.setItem(newKey, val)
      }
      localStorage.removeItem(oldKey)
    }
  } catch {
    // Ignore storage access errors (private browsing / disabled storage).
  }
}
