import type { Context } from 'hono'
import type { ShowroomLogin } from '@/types/auth'
import { ofetch } from 'ofetch'
import { parseSetCookieHeaders } from '@/utils'
import { createError } from '@/utils/errorResponse'
import { createHandlers } from '@/utils/factory'
import { clearToken, createToken, publicUser } from '@/utils/security/token'
import { clearShowroomSession, getShowroomSession } from '@/utils/showroomSession'

const SHOWROOM_TIMEOUT_MS = Number(process.env.SHOWROOM_TIMEOUT_MS ?? 10_000)

export function login() {
  return createHandlers(async (c) => {
    const loginData = await c.req.parseBody()
    const body = new URLSearchParams()

    body.append('account_id', String(loginData.account_id || ''))
    body.append('password', String(loginData.password || ''))

    const sr_sess = c.get('showroom_session' as never) as ShowroomLogin.Session | null
    if (sr_sess?.csrf_token) body.append('csrf_token', sr_sess.csrf_token)

    if (loginData.captcha_word) body.append('captcha_word', String(loginData.captcha_word))

    let sr_id = sr_sess?.sr_id
    const data = await ofetch<ShowroomLogin.Data | ShowroomLogin.Error>(`${process.env.PROXY_URL ?? ''}https://www.showroom-live.com/user/login`, {
      method: 'POST',
      timeout: SHOWROOM_TIMEOUT_MS,
      headers: {
        'Cookie': sr_id ? `sr_id=${sr_id}` : '',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      async onResponse({ response }) {
        const cookies = parseSetCookieHeaders(response.headers)
        if (cookies.sr_id?.value) {
          sr_id = cookies.sr_id.value
        }
      },
    }).catch(e => e?.data)

    if (data?.error) {
      return c.json(data, 401)
    }

    if (sr_id && (data as ShowroomLogin.Data)?.ok === 1) {
      const userData = data as ShowroomLogin.Data
      const { accessToken, refreshToken, sessionData } = await createToken(c, String(userData.user_id), sr_id)
      // Pre-login X-SR-Token contains the old sr_id; clear it so the next
      // session-protected call mints a csrf_token paired with the new sr_id.
      clearShowroomSession(c)
      return c.json({
        access_token: accessToken,
        refresh_token: refreshToken,
        user: publicUser(sessionData),
      })
    }
    return c.json({ error: 'Please refresh and try again!' }, 401)
  })
}

export async function logoutHandler(c: Context, sr_id?: string) {
  try {
    const sess = c.get('showroom_session') || (await getShowroomSession(c))?.session
    if (sess) {
      const body = new URLSearchParams()
      body.append('csrf_token', sess.csrf_token || '')
      await ofetch(`${process.env.PROXY_URL ?? ''}${process.env.SHOWROOM_API}/user/logout_api`, {
        timeout: SHOWROOM_TIMEOUT_MS,
        headers: {
          'Cookie': `sr_id=${sr_id || sess.sr_id};`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        method: 'POST',
        body: body.toString(),
      })
    }
  }
  catch {
    // Always clear client tokens even if Showroom logout fails
  }
  clearToken(c)
  clearShowroomSession(c)
  return c.json({ success: true })
}

export function logout() {
  return createHandlers(async (c) => {
    return await logoutHandler(c)
  })
}
