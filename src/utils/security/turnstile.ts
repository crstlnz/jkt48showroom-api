import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const TURNSTILE_TIMEOUT_MS = 10_000
export const TURNSTILE_PROOF_TTL_SECONDS = 1800 // 30 minutes

interface SiteverifyResponse {
  success: boolean
  hostname?: string
  action?: string
  'error-codes'?: string[]
}

interface TurnstileProofPayload {
  typ: 'turnstile_proof'
  ip_hash?: string
  exp: number
}

function getExpectedHostnames(): Set<string> {
  return new Set(
    (process.env.TURNSTILE_HOSTNAMES ?? '')
      .split(',')
      .map(h => h.trim())
      .filter(Boolean),
  )
}

function hashClientIp(ip?: string | null): string | undefined {
  if (!ip) return undefined
  const secret = process.env.AUTH_SECRET ?? process.env.SECRET ?? ''
  return crypto.createHmac('sha256', secret).update(ip).digest('hex').slice(0, 32)
}

export async function verifyTurnstileToken(
  token: unknown,
  remoteIp?: string | null,
  expectedAction?: string,
): Promise<{ ok: boolean, hostname?: string, action?: string, errorCodes?: string[] }> {
  const secret = process.env.TURNSTILE_SECRET
  const expectedHostnames = getExpectedHostnames()

  if (!secret || expectedHostnames.size === 0) {
    return { ok: false, errorCodes: ['turnstile-not-configured'] }
  }

  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    return { ok: false, errorCodes: ['invalid-input-response'] }
  }

  const body = new URLSearchParams({
    secret,
    response: token,
  })
  if (remoteIp) {
    body.set('remoteip', remoteIp)
  }

  let result: SiteverifyResponse
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
      body,
    })
    if (!res.ok) {
      return { ok: false, errorCodes: [`siteverify-http-${res.status}`] }
    }
    result = await res.json() as SiteverifyResponse
  }
  catch {
    return { ok: false, errorCodes: ['siteverify-network-error'] }
  }

  if (!result.success) {
    return { ok: false, errorCodes: result['error-codes'] ?? ['verification-failed'] }
  }

  if (!result.hostname || !expectedHostnames.has(result.hostname)) {
    return { ok: false, hostname: result.hostname, errorCodes: ['hostname-mismatch'] }
  }

  if (expectedAction && result.action !== expectedAction) {
    return { ok: false, action: result.action, errorCodes: ['action-mismatch'] }
  }

  return {
    ok: true,
    hostname: result.hostname,
    action: result.action,
  }
}

export function createTurnstileProofToken(clientIp?: string | null): string {
  const exp = Math.floor(Date.now() / 1000) + TURNSTILE_PROOF_TTL_SECONDS
  const payload: TurnstileProofPayload = {
    typ: 'turnstile_proof',
    ip_hash: hashClientIp(clientIp),
    exp,
  }
  return jwt.sign(payload, process.env.AUTH_SECRET!, { algorithm: 'HS256' })
}

export function isValidTurnstileProof(token?: string | null, clientIp?: string | null): boolean {
  if (!token) return false
  try {
    const decoded = jwt.verify(token, process.env.AUTH_SECRET!, { algorithms: ['HS256'] }) as TurnstileProofPayload | string
    if (!decoded || typeof decoded === 'string' || decoded.typ !== 'turnstile_proof') {
      return false
    }
    if (decoded.ip_hash) {
      const currentHash = hashClientIp(clientIp)
      if (!currentHash || decoded.ip_hash !== currentHash) return false
    }
    return true
  }
  catch {
    return false
  }
}
