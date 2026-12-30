interface Value {
  value: any
  expireIn: number
  date: number
}

function setValue(value: string | object | number, ms: number): Value {
  return {
    value,
    expireIn: ms,
    date: Date.now(),
  }
}

class LocalCacheManager {
  map: Map<string | number, Value>
  private maxSize: number
  private lastCleanupAt = 0

  constructor(maxSize = 500) {
    this.map = new Map()
    this.maxSize = maxSize
  }

  private cleanup(now: number) {
    if (now - this.lastCleanupAt < 60_000) return
    this.lastCleanupAt = now
    for (const [k, entry] of this.map) {
      if (now - entry.date >= entry.expireIn) {
        this.map.delete(k)
      }
    }
  }

  set(key: string | number, value: any, ms = 3600000) {
    if (!key) throw new Error('No Key')
    const now = Date.now()
    this.cleanup(now)

    if (this.map.has(key)) {
      this.map.delete(key)
    }
    else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }

    this.map.set(key, setValue(value, ms))
  }

  get<T>(key: string | number): T | null {
    const entry = this.map.get(key)
    if (!entry) return null
    if (Date.now() - entry.date >= entry.expireIn) {
      this.map.delete(key)
      return null
    }
    // Refresh recency (LRU)
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value as T
  }

  delete(key: string | number) {
    return this.map.delete(key)
  }

  clear() {
    this.map.clear()
  }

  has(key: string | number) {
    return this.map.has(key)
  }

  valid(key: string | number) {
    const d = this.map.get(key)
    if (!d) return false
    if (Date.now() - d.date < d.expireIn) {
      return true
    }
    this.map.delete(key)
    return false
  }
}

export default LocalCacheManager
export type { Value }
