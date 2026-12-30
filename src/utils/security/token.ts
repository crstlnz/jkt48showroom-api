import type { Context } from 'hono'
import type { ShowroomLogin } from '@/types/auth'
import { createMiddleware } from 'hono/factory'
import jwt from 'jsonwebtoken'
import { FetchError, ofetch } from 'ofetch'
import { decryptSecret, encryptSecret, isAdmin } from '.'
import { parseSetCookieHeaders } from '..'
import { createError } from '../errorResponse'
import { accessTokenTime, deleteAccessToken, getAccessToken, setAccessToken } from './cookies/accessToken'
import { deleteRefreshToken, getRefreshToken, refreshTokenTime, setRefreshToken } from './cookies/refreshToken'

const SHOWROOM_TIMEOUT_MS = Number(process.env.SHOWROOM_TIMEOUT_MS ?? 10_000)
const REFRESH_GRACE_MS = 10_000
const REFRESH_GRACE_MAX_SIZE = 200

class InvalidRefreshTokenError extends Error {
  constructor(message = 'Invalid refresh token') {
    super(message)
    this.name = 'InvalidRefreshTokenError'
  }
}

interface EncryptedUserToken {
  typ: 'access'
  id: string
  name: string
  account_id: string
  image: string
  avatar_id: string
  is_admin: boolean
  exp: number
  sr_id_enc: string
}

interface EncryptedRefreshToken {
  typ: 'refresh'
  id: string
  sr_id_enc: string
  exp: number
}

interface TokenResult {
  accessToken: string
  refreshToken: string
  sessionData: ShowroomLogin.User
}

const refreshFlights = new Map<string, Promise<TokenResult>>()
const refreshGraceCache = new Map<string, { result: TokenResult, expiresAt: number }>()

function getGraceCachedRefresh(refreshToken: string): TokenResult | null {
  const entry = refreshGraceCache.get(refreshToken)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    refreshGraceCache.delete(refreshToken)
    return null
  }
  return entry.result
}

function setGraceCachedRefresh(refreshToken: string, result: TokenResult) {
  const now = Date.now()
  if (refreshGraceCache.size >= REFRESH_GRACE_MAX_SIZE) {
    for (const [key, entry] of refreshGraceCache) {
      if (entry.expiresAt <= now) refreshGraceCache.delete(key)
    }
    if (refreshGraceCache.size >= REFRESH_GRACE_MAX_SIZE) {
      const oldestKey = refreshGraceCache.keys().next().value
      if (oldestKey !== undefined) refreshGraceCache.delete(oldestKey)
    }
  }
  refreshGraceCache.set(refreshToken, {
    result,
    expiresAt: now + REFRESH_GRACE_MS,
  })
}

function verifyToken<T extends object>(token: string, secret: string): T {
  const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] })
  if (!decoded || typeof decoded === 'string') {
    throw new Error('Invalid token payload')
  }
  return decoded as T
}

function hydrateUserToken(payload: EncryptedUserToken): ShowroomLogin.User | null {
  if (payload.typ !== 'access') return null
  const sr_id = decryptSecret(payload.sr_id_enc)
  if (!sr_id) return null
  const { sr_id_enc: _, typ: __, ...rest } = payload
  return {
    ...rest,
    sr_id,
  }
}

export function publicUser(user: ShowroomLogin.User): Omit<ShowroomLogin.User, 'sr_id'> {
  const { sr_id: _, ...rest } = user
  return rest
}

export function getDecodedToken(c: Context): ShowroomLogin.User | null {
  const token = getAccessToken(c)
  if (!token) return null
  try {
    const verified = verifyToken<EncryptedUserToken>(token, process.env.AUTH_SECRET!)
    if (!verified?.sr_id_enc) return null
    return hydrateUserToken(verified)
  }
  catch {
    return null
  }
}

export function checkToken(mustAuth: boolean = true) {
  return createMiddleware(async (c, next) => {
    const token = getAccessToken(c)
    const refreshToken = getRefreshToken(c)
    let decodedToken: ShowroomLogin.User | null = null
    let shouldClearToken = false
    let transientRefreshError = false

    if (token || refreshToken) {
      if (token) {
        try {
          const verified = verifyToken<EncryptedUserToken>(token, process.env.AUTH_SECRET!)
          decodedToken = hydrateUserToken(verified)
        }
        catch {
          decodedToken = null
        }
      }

      if (!decodedToken && refreshToken) {
        try {
          decodedToken = await getRefreshedToken(c, refreshToken)
        }
        catch (err) {
          decodedToken = null
          if (err instanceof InvalidRefreshTokenError) {
            shouldClearToken = true
          }
          else {
            transientRefreshError = true
          }
        }
      }
      else if (!decodedToken && token && !refreshToken) {
        shouldClearToken = true
      }

      if (decodedToken) {
        c.set('user', decodedToken)
        return await next()
      }

      if (shouldClearToken) {
        clearToken(c)
      }
    }

    if (mustAuth) {
      if (transientRefreshError) {
        throw createError({ status: 503, message: 'Authentication service temporarily unavailable!' })
      }
      throw createError({ status: 401, message: 'Unauthorized!' })
    }
    return await next()
  })
}

async function issueTokenPair(user_id: string, initialSrId: string): Promise<TokenResult> {
  let sr_id = initialSrId
  let userProfile: ShowroomAPI.UserProfile
  const profileUrl = `https://www.showroom-live.com/api/user/profile?user_id=${encodeURIComponent(user_id)}`
  const requestUrl = process.env.PROXY_URL
    ? `${process.env.PROXY_URL}${encodeURIComponent(profileUrl)}`
    : profileUrl
  try {
    userProfile = await ofetch<ShowroomAPI.UserProfile>(requestUrl, {
      timeout: SHOWROOM_TIMEOUT_MS,
      headers: {
        Cookie: sr_id ? `sr_id=${sr_id}` : '',
      },
      async onResponse({ response }) {
        const cookies = parseSetCookieHeaders(response.headers)
        if (cookies.sr_id?.value) {
          sr_id = cookies.sr_id.value
        }
      },
    })
  }
  catch (err) {
    if (err instanceof FetchError && (err.status === 401 || err.status === 403)) {
      throw new InvalidRefreshTokenError('Showroom session expired')
    }
    throw err
  }

  const isShowroomJson = Boolean(
    userProfile
    && typeof userProfile === 'object'
    && ('account_id' in userProfile || 'user_id' in userProfile || 'name' in userProfile || 'errors' in userProfile),
  )

  if (!isShowroomJson) {
    throw new Error('Unexpected Showroom profile response')
  }

  if (!userProfile.account_id) {
    throw new InvalidRefreshTokenError('Unauthorized!')
  }

  const currentTime = Math.floor(Date.now() / 1000)
  const sessionData: ShowroomLogin.User = {
    id: user_id,
    name: userProfile.name,
    account_id: userProfile.account_id,
    image: userProfile.image,
    avatar_id: String(userProfile.avatar_id),
    is_admin: isAdmin(user_id),
    sr_id,
    exp: currentTime + accessTokenTime,
  }

  const sr_id_enc = encryptSecret(sr_id)
  const { sr_id: _, ...tokenBase } = sessionData

  const accessToken = jwt.sign({
    typ: 'access',
    ...tokenBase,
    sr_id_enc,
  } satisfies EncryptedUserToken, process.env.AUTH_SECRET!)

  const refreshToken = jwt.sign({
    typ: 'refresh',
    id: user_id,
    sr_id_enc,
    exp: currentTime + refreshTokenTime,
  } satisfies EncryptedRefreshToken, process.env.AUTH_SECRET!)

  return {
    accessToken,
    refreshToken,
    sessionData,
  }
}

export async function getRefreshedToken(c: Context, refreshToken: string) {
  let decodedRefreshToken: EncryptedRefreshToken | null = null
  try {
    decodedRefreshToken = verifyToken<EncryptedRefreshToken>(refreshToken, process.env.AUTH_SECRET!)
  }
  catch {
    decodedRefreshToken = null
  }

  const sr_id = decodedRefreshToken?.typ === 'refresh'
    ? decryptSecret(decodedRefreshToken.sr_id_enc)
    : null

  if (!decodedRefreshToken?.id || !sr_id) {
    throw new InvalidRefreshTokenError('Failed to refresh token!')
  }

  const graceCached = getGraceCachedRefresh(refreshToken)
  if (graceCached) {
    setAccessToken(c, graceCached.accessToken)
    setRefreshToken(c, graceCached.refreshToken)
    return graceCached.sessionData
  }

  let flight = refreshFlights.get(refreshToken)
  if (!flight) {
    flight = issueTokenPair(decodedRefreshToken.id, sr_id)
      .then((result) => {
        setGraceCachedRefresh(refreshToken, result)
        return result
      })
      .finally(() => {
        refreshFlights.delete(refreshToken)
      })
    refreshFlights.set(refreshToken, flight)
  }

  const { accessToken, refreshToken: newRefreshToken, sessionData } = await flight
  setAccessToken(c, accessToken)
  setRefreshToken(c, newRefreshToken)
  return sessionData
}

export async function createToken(
  c: Context,
  user_id: string,
  sr_id: string,
) {
  try {
    const result = await issueTokenPair(user_id, sr_id)
    setAccessToken(c, result.accessToken)
    setRefreshToken(c, result.refreshToken)
    return result
  }
  catch (err) {
    if (err instanceof InvalidRefreshTokenError) {
      throw createError({ status: 401, message: 'Unauthorized!' })
    }
    throw err
  }
}

export function clearToken(c: Context) {
  deleteAccessToken(c)
  deleteRefreshToken(c)
}
