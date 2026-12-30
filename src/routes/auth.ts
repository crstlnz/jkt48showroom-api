import { Hono } from 'hono'
import { login, logout } from '@/library/auth/login'
import { useCORS } from '@/utils/cors'
import { ApiError } from '@/utils/errorResponse'
import { isTooManyRequest } from '@/utils/security/rateLimitter'
import { useShowroomSession } from '@/utils/showroomSession'

const app = new Hono()
app.use('*', useCORS('self'))

app.post('/login', async (c, next) => {
  if (isTooManyRequest(c, 10, 60 * 1000)) {
    throw new ApiError({ status: 429, message: 'Too many login attempts!' })
  }
  return await next()
}, useShowroomSession(), ...login())

app.post('/logout', useShowroomSession(), ...logout())

export default app
