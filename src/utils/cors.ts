import { cors } from 'hono/cors'
import { createMiddleware } from 'hono/factory'

interface CORSOptions {
  allowMethods?: string[]
  allowHeaders?: string[]
  maxAge?: number
  credentials?: boolean
  exposeHeaders?: string[]
}

type CorsLevel = 'self' | 'all'

function getAllowedOrigins() {
  return [process.env.ORIGINS, process.env.SECONDARY_ORIGINS]
    .filter(Boolean)
    .flatMap(origins => origins!.split(','))
    .map(i => i.trim())
    .filter(Boolean)
}

const allowedOrigins = getAllowedOrigins()
const defaultOrigin = process.env.DEFAULT_ORIGIN ?? ''

function isAllowed(requestOrigin: string): boolean {
  return allowedOrigins.includes(requestOrigin)
    || requestOrigin.startsWith('http://localhost')
}

export function useCORS(level: CorsLevel) {
  const corsOptions: CORSOptions = {
    allowMethods: ['POST', 'GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'],
  }

  const selfCors = cors({
    ...corsOptions,
    credentials: true,
    exposeHeaders: ['X-Access-Token', 'X-Refresh-Token', 'X-SR-Token', 'X-Turnstile-Proof'],
    origin: (requestOrigin) => {
      return isAllowed(requestOrigin) ? requestOrigin : defaultOrigin
    },
  })

  if (level === 'self') {
    return selfCors
  }

  const publicCors = cors({
    ...corsOptions,
    credentials: false,
    origin: '*',
  })

  return createMiddleware(async (c, next) => {
    const requestOrigin = c.req.header('origin')
    if (requestOrigin && isAllowed(requestOrigin)) {
      return await selfCors(c, next)
    }
    // Never reflect arbitrary origins with credentials/token expose headers
    c.header('Access-Control-Allow-Credentials', undefined)
    c.header('Access-Control-Expose-Headers', undefined)
    return await publicCors(c, next)
  })
}
