import type { Context } from 'hono'
import { createHash } from 'node:crypto'
import { dbConnect } from '@/database'
import { ApiKeyModel } from '@/database/schema/config/ApiKey'
import { getIp } from './index'

interface CachedApiKey {
  id: string
  active: boolean
  expiresAt: number | null
}

interface PendingUsage {
  count: number
  lastUsedAt: Date
  lastUsedPath?: string
  lastUsedIp?: string
}

interface ApiKeyUsageMeta {
  path?: string
  ip?: string
}

const CACHE_TTL_MS = 5 * 60_000
const RETRY_COOLDOWN_MS = 15_000
const FLUSH_INTERVAL_MS = 30_000

let keyCache = new Map<string, CachedApiKey>()
let cacheExpiresAt = 0
let lastFailedLoadAt = 0
let loadFlight: Promise<void> | null = null

const pendingUsage = new Map<string, PendingUsage>()
let flushFlight: Promise<void> | null = null
let flushTimer: ReturnType<typeof setInterval> | null = null

export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('hex')
}

export function getApiKeyPrefix(rawKey: string): string {
  return rawKey.slice(0, 6)
}

function ensureFlushTimer() {
  if (flushTimer) return
  flushTimer = setInterval(() => {
    void flushApiKeyUsage()
  }, FLUSH_INTERVAL_MS)
  if (typeof flushTimer.unref === 'function') {
    flushTimer.unref()
  }
}

async function loadApiKeysIntoCache(): Promise<void> {
  const now = Date.now()
  if (now < cacheExpiresAt) return
  if (lastFailedLoadAt && now - lastFailedLoadAt < RETRY_COOLDOWN_MS) return

  if (!loadFlight) {
    loadFlight = (async () => {
      try {
        await dbConnect('liveDB')
        const docs = await ApiKeyModel.find({ active: true })
          .select('_id keyHash active expiresAt')
          .lean()

        const nextCache = new Map<string, CachedApiKey>()
        for (const doc of docs) {
          nextCache.set(doc.keyHash, {
            id: String(doc._id),
            active: doc.active,
            expiresAt: doc.expiresAt ? new Date(doc.expiresAt).getTime() : null,
          })
        }
        keyCache = nextCache
        cacheExpiresAt = Date.now() + CACHE_TTL_MS
        lastFailedLoadAt = 0
      }
      catch (err) {
        lastFailedLoadAt = Date.now()
        console.error('[apiKey] Failed to load API keys from database:', err)
      }
      finally {
        loadFlight = null
      }
    })()
  }

  await loadFlight
}

function queueUsage(keyHash: string, meta?: ApiKeyUsageMeta) {
  ensureFlushTimer()
  const now = new Date()
  const existing = pendingUsage.get(keyHash)
  if (existing) {
    existing.count += 1
    existing.lastUsedAt = now
    if (meta?.path) existing.lastUsedPath = meta.path
    if (meta?.ip) existing.lastUsedIp = meta.ip
  }
  else {
    pendingUsage.set(keyHash, {
      count: 1,
      lastUsedAt: now,
      lastUsedPath: meta?.path,
      lastUsedIp: meta?.ip,
    })
  }
}

export async function flushApiKeyUsage(): Promise<void> {
  if (pendingUsage.size === 0) return
  if (flushFlight) return await flushFlight

  const batch = Array.from(pendingUsage.entries())
  pendingUsage.clear()

  flushFlight = (async () => {
    try {
      await dbConnect('liveDB')
      const ops = batch.map(([keyHash, usage]) => ({
        updateOne: {
          filter: { keyHash },
          update: {
            $inc: { usageCount: usage.count },
            $set: {
              lastUsedAt: usage.lastUsedAt,
              ...(usage.lastUsedPath ? { lastUsedPath: usage.lastUsedPath.slice(0, 200) } : {}),
              ...(usage.lastUsedIp ? { lastUsedIp: usage.lastUsedIp.slice(0, 100) } : {}),
            },
          },
        },
      }))
      await ApiKeyModel.bulkWrite(ops, { ordered: false })
    }
    catch (err) {
      // Re-queue counts so transient DB errors don't drop usage metrics
      for (const [keyHash, usage] of batch) {
        const current = pendingUsage.get(keyHash)
        if (current) {
          current.count += usage.count
          if (usage.lastUsedAt > current.lastUsedAt) {
            current.lastUsedAt = usage.lastUsedAt
            current.lastUsedPath = usage.lastUsedPath
            current.lastUsedIp = usage.lastUsedIp
          }
        }
        else {
          pendingUsage.set(keyHash, usage)
        }
      }
      console.error('[apiKey] Failed to flush API key usage:', err)
    }
    finally {
      flushFlight = null
    }
  })()

  await flushFlight
}

export function invalidateApiKeyCache(): void {
  cacheExpiresAt = 0
  lastFailedLoadAt = 0
}

export async function verifyApiKey(rawKey?: string | null, meta?: ApiKeyUsageMeta): Promise<boolean> {
  if (!rawKey) return false
  await loadApiKeysIntoCache()

  const keyHash = hashApiKey(rawKey)
  const entry = keyCache.get(keyHash)
  if (!entry || !entry.active) return false
  if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) return false

  queueUsage(keyHash, meta)
  return true
}

export async function hasValidApiKey(c: Context): Promise<boolean> {
  const incomingApiKey = c.req.header('x-api-key') || c.req.query('api_key')
  if (!incomingApiKey) return false
  return await verifyApiKey(incomingApiKey, {
    path: c.req.path,
    ip: getIp(c),
  })
}
