import type { Context } from 'hono'
// import { cache } from 'hono/cache'
import dayjs from 'dayjs'

import defu from 'defu'
import { createFactory } from 'hono/factory'
import { ApiError, unauthorized } from './errorResponse'
import { isJWTValid } from './security/jwt'
import { isTooManyRequest } from './security/rateLimitter'
import { verifySignature } from './security/signature'
import { isValidTurnstileProof } from './security/turnstile'
import { getIp } from './security'
import { getDurationObject, useCache } from './useCache'
import { useRateLimitSingleProcess } from './useSingleProcess'

const factory = createFactory()

export const createMiddleware = factory.createMiddleware
export const createHandlers = factory.createHandlers

export interface CacheOptions extends Utils.DurationUnits {
  name?: string
  useRateLimit?: boolean
  useSingleProcess?: boolean
  useJson?: boolean
  cacheClientOnly?: boolean
  checkApiKey?: boolean
  checkSignature?: boolean
  checkTurnstile?: boolean
  devCache?: boolean
  rateLimit?: { // rate limit by ip
    maxRequest: number
    limitTimeWindow: number
  }
}

const defaultConfig = {
  useSingleProcess: true,
  useRateLimit: false,
  useJson: true,
  cacheClientOnly: false,
  checkApiKey: false,
  devCache: false,
  checkSignature: false,
  checkTurnstile: false,
}

const nonceMap = new Map<string, number>()
const SIGNATURE_TTL_SECONDS = 240
const NONCE_MAP_MAX_SIZE = 5000
let lastNonceCleanupAt = 0

function cleanupExpiredNonces(nowMs: number, force = false) {
  if (!force && nowMs - lastNonceCleanupAt < 60_000) return
  lastNonceCleanupAt = nowMs
  for (const [nonce, expiresAt] of nonceMap) {
    if (expiresAt <= nowMs) nonceMap.delete(nonce)
  }
}

function getAllowedOrigins() {
  return (process.env.SECONDARY_ORIGINS ?? '')
    .split(',')
    .map(i => i.trim())
    .filter(Boolean)
}

function getRequestOrigin(c: Context) {
  const origin = c.req.header('origin')
  if (origin) return origin

  const referer = c.req.header('referer')
  if (!referer) return null

  try {
    return new URL(referer).origin
  }
  catch {
    return null
  }
}

function canBypassSignature(c: Context) {
  const origin = getRequestOrigin(c)
  return !!origin && getAllowedOrigins().includes(origin)
}

function hasValidStaticApiKey(c: Context) {
  const apiKey = process.env.API_KEY
  if (!apiKey) return false

  const incomingApiKey = c.req.header('x-api-key') || c.req.query('api_key')
  return incomingApiKey === apiKey
}

export function handler(fetch: (c: Context) => Promise<any>, opts?: ((c: Context) => CacheOptions) | CacheOptions) {
  return createHandlers(createMiddleware(async (c, next) => {
    const config = defu(typeof opts === 'function' ? opts(c) : opts ?? {}, defaultConfig)
    c.set('useRateLimit' as never, config.useRateLimit as never)
    c.set('useSingleProcess' as never, config.useSingleProcess as never)
    c.set('useJson' as never, config.useJson as never)
    c.set('cacheClientOnly' as never, config.cacheClientOnly as never)
    c.set('devCache' as never, config.devCache as never)
    const ms = dayjs.duration(getDurationObject(config ?? {})).asSeconds()

    if (config.checkApiKey) {
      const incomingApiKey = c.req.header('x-api-key') || c.req.query('api_key')
      if (!isJWTValid(incomingApiKey ?? '', process.env.JWT_SECRET)) {
        if (process.env.NODE_ENV !== 'development') throw unauthorized()
      }
    }

    if (config.checkTurnstile && process.env.TURNSTILE_ENFORCE === 'true' && !hasValidStaticApiKey(c)) {
      const proofToken = c.req.header('x-turnstile-proof')
      if (!isValidTurnstileProof(proofToken, getIp(c))) {
        throw new ApiError({ status: 403, message: 'Turnstile verification required!' })
      }
    }

    if (config.checkSignature && !canBypassSignature(c) && !hasValidStaticApiKey(c)) {
      const signature = c.req.header('x-signature')
      const nonce = c.req.header('x-nonce')
      const source = c.req.header('x-source')
      const timestamp = c.req.header('x-timestamp')
      if (!signature || !nonce || !timestamp) throw unauthorized()

      const timestampSeconds = Number(timestamp)
      const currentTimestampSeconds = Math.floor(Date.now() / 1000)
      if (!Number.isSafeInteger(timestampSeconds)) throw unauthorized()
      if (Math.abs(currentTimestampSeconds - timestampSeconds) > SIGNATURE_TTL_SECONDS) throw unauthorized()

      const nowMs = Date.now()
      cleanupExpiredNonces(nowMs)
      const existingExpiry = nonceMap.get(nonce)
      if (existingExpiry && existingExpiry > nowMs) throw unauthorized()
      if (!await verifySignature(`${nonce}.${timestamp}`, signature, source)) {
        throw unauthorized()
      }
      if (nonceMap.size >= NONCE_MAP_MAX_SIZE) {
        cleanupExpiredNonces(nowMs, true)
        if (nonceMap.size >= NONCE_MAP_MAX_SIZE) {
          const oldestKey = nonceMap.keys().next().value
          if (oldestKey !== undefined) nonceMap.delete(oldestKey)
        }
      }
      nonceMap.set(nonce, nowMs + SIGNATURE_TTL_SECONDS * 1000)
    }

    if (config.rateLimit && isTooManyRequest(c, config.rateLimit.maxRequest, config.rateLimit.limitTimeWindow)) {
      throw new ApiError({ message: 'Too many request!', status: 409 })
    }

    if (process.env.NODE_ENV === 'development' && !config.devCache) return await next()
    if (ms === 0) return await next()
    c.header('Cache-Control', `max-age=${ms}, must-revalidate`)
    return await next()
  }), useCache(opts), useRateLimitSingleProcess(fetch))
}
