import type { Context } from 'hono'
import type { ShowroomLogin } from '@/types/auth'
import { createMiddleware } from 'hono/factory'
import { sign, verify } from 'jsonwebtoken'
import { ofetch } from 'ofetch'
import { parseSetCookieHeaders } from '.'
import { createError } from './errorResponse'
import { decryptSecret, encryptSecret } from './security'
import { deleteShowroomSess, getShowroomSess, setShowroomSess, showroomTokenTime } from './security/cookies/showroomSess'
import { getDecodedToken } from './security/token'

const SHOWROOM_TIMEOUT_MS = Number(process.env.SHOWROOM_TIMEOUT_MS ?? 10_000)

interface EncryptedShowroomSessionToken {
  sr_id_enc: string
  csrf_token_enc: string
  exp: number
}

function verifyShowroomSessionToken(token?: string | null): ShowroomLogin.Session | null {
  if (!token) {
    return null
  }

  try {
    const decoded = verify(token, process.env.SECRET!, { algorithms: ['HS256'] }) as EncryptedShowroomSessionToken | string
    if (!decoded || typeof decoded === 'string' || !decoded.exp) {
      return null
    }
    const sr_id = decryptSecret(decoded.sr_id_enc)
    const csrf_token = decryptSecret(decoded.csrf_token_enc)
    if (!sr_id || !csrf_token) {
      return null
    }
    return {
      sr_id,
      csrf_token,
      exp: decoded.exp,
    }
  }
  catch {
    return null
  }
}

export function clearShowroomSession(c: Context) {
  deleteShowroomSess(c)
}

export async function createShowroomSession(c: Context): Promise<ShowroomLogin.Session> {
  const user = c.get('user') || getDecodedToken(c)
  let sr_id = user?.sr_id
  const res = await ofetch(`${process.env.PROXY_URL ?? ''}${process.env.SHOWROOM_API}/api/csrf_token`, {
    timeout: SHOWROOM_TIMEOUT_MS,
    headers: {
      Cookie: sr_id ? `sr_id=${sr_id};` : '',
    },
    onResponse({ response }) {
      const cookies = parseSetCookieHeaders(response.headers)
      if (cookies.sr_id?.value) {
        sr_id = cookies.sr_id.value
      }
    },
  })

  const csrf_token = res.csrf_token
  return {
    sr_id,
    csrf_token,
  }
}

export async function getShowroomSession(c: Context): Promise<{ session: ShowroomLogin.Session, setCookie: boolean }> {
  let sess = verifyShowroomSessionToken(getShowroomSess(c))
  let setCookie = false
  const user = c.get('user')

  const sr_id = sess?.sr_id || c.get('showroom_session')?.sr_id
  if ((user?.sr_id && user.sr_id !== sr_id) || (sr_id == null)) {
    sess = await createShowroomSession(c).catch(() => null)
    setCookie = true
  }

  if (!sess?.sr_id || !sess?.csrf_token) {
    throw createError({
      status: 503,
      message: 'Failed to initialize showroom session',
    })
  }

  return {
    session: sess,
    setCookie,
  }
}

export function useShowroomSession() {
  return createMiddleware(async (c, next) => {
    const sess = await getShowroomSession(c)
    if (sess.setCookie) {
      const currentTime = Math.floor(Date.now() / 1000)
      const sessToken = sign({
        sr_id_enc: encryptSecret(sess.session.sr_id),
        csrf_token_enc: encryptSecret(sess.session.csrf_token),
        exp: currentTime + showroomTokenTime,
      } satisfies EncryptedShowroomSessionToken, process.env.SECRET!)
      setShowroomSess(c, sessToken)
    }
    c.set('showroom_session', sess.session)
    await next()
  })
}
