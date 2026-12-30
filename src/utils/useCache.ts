import type { Context } from 'hono'
import type { CacheOptions } from './factory'
import dayjs from 'dayjs'
import duration from 'dayjs/plugin/duration'
import { createMiddleware } from 'hono/factory'
import cache from './cache'

dayjs.extend(duration)

const dayjsDurationUnits = ['milliseconds', 'seconds', 'minutes', 'hours', 'days', 'months', 'years', 'weeks']
export function getDurationObject(opts: CacheOptions) {
  const duration = {} as Record<string, number>
  for (const key of Object.keys(opts)) {
    if (dayjsDurationUnits.includes(key)) duration[key] = opts[key as keyof CacheOptions] as number
  }
  return duration
}

const bodyCache = new Map<string, { headers: { key: string, value: string }[], data: ArrayBuffer, expiresAt: number }>()
const BODY_CACHE_MAX_SIZE = 100

function getBodyCache(key: string) {
  const entry = bodyCache.get(key)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    bodyCache.delete(key)
    return null
  }
  bodyCache.delete(key)
  bodyCache.set(key, entry)
  return entry
}

function setBodyCache(key: string, value: { headers: { key: string, value: string }[], data: ArrayBuffer, expiresAt: number }) {
  if (bodyCache.has(key)) {
    bodyCache.delete(key)
  }
  else if (bodyCache.size >= BODY_CACHE_MAX_SIZE) {
    const oldestKey = bodyCache.keys().next().value
    if (oldestKey !== undefined) bodyCache.delete(oldestKey)
  }
  bodyCache.set(key, value)
}

export function useCache(cacheOpts?: ((c: Context) => CacheOptions) | CacheOptions) {
  return createMiddleware(async (c, next) => {
    if (process.env.NODE_ENV === 'development' && !c.get('devCache')) return await next()
    if (c.get('cacheClientOnly')) return await next()
    const cc = cacheOpts ?? { seconds: 0 }
    const opts = typeof cc === 'function' ? cc(c) : cc
    const cacheName = opts.name ?? c.req.url
    let ms = dayjs.duration(getDurationObject(opts)).asMilliseconds()
    if (Number.isNaN(ms)) ms = 0
    if (ms === 0) return await next()
    const useJson = c.get('useJson')
    if (useJson) {
      const res = await cache.get(cacheName)
      if (res) {
        return c.json(res)
      }
    }
    else {
      const res = getBodyCache(cacheName)
      if (res) {
        for (const header of res.headers) {
          c.header(header.key, header.value)
        }
        return c.body(res.data)
      }
    }

    await next()

    if (!c.res || c.res.status !== 200) return

    if (useJson) {
      try {
        const data = await c.res.clone().json()
        if (data !== undefined) {
          void cache.set(cacheName, data as object, ms)
        }
      }
      catch {
        // Ignore non-JSON responses
      }
    }
    else {
      let headerArray: { key: string, value: string }[] = []
      try {
        headerArray = JSON.parse(c.get('custom_headers')) ?? []
        for (const header of headerArray) {
          c.header(header.key, header.value)
        }
      }
      catch {
        headerArray = []
      }
      const data = await c.res.clone().arrayBuffer()
      setBodyCache(cacheName, {
        headers: headerArray,
        data,
        expiresAt: Date.now() + ms,
      })
    }
  })
}
