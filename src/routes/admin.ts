import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { ApiKeyModel } from '@/database/schema/config/ApiKey'
import { BetaKeyModel } from '@/database/schema/config/BetaKey'
import { getBanner, updateBanner } from '@/library/admin/banner'
import { addOrEditEvent } from '@/library/admin/event/add'
import deleteEvent from '@/library/admin/event/delete'
import getAllEvent from '@/library/admin/event/event'
import getFansList from '@/library/admin/fansList'
import { getMemberDataForEdits } from '@/library/admin/getMemberData'
import { editJKT48Event } from '@/library/admin/input/editJKT48Event'
import { editMemberData } from '@/library/admin/input/editMemberData'
import { editShowroom } from '@/library/admin/input/editShowroom'
import { editTheater } from '@/library/admin/input/editTheater'
import { inputShowroomLog } from '@/library/admin/input/inputShowroomLog'
import { setBanner } from '@/library/admin/input/member/banner'
import { setImage } from '@/library/admin/input/member/image'
import { editJikosoukai } from '@/library/admin/input/member/jikosokai'
import { editJKT48ID } from '@/library/admin/input/member/jkt48id'
import { setGraduate } from '@/library/admin/input/setGraduate'
import { addOrEditSetlist } from '@/library/admin/input/setlist/add'
import deleteSetlist from '@/library/admin/input/setlist/delete'
import { setMemberData } from '@/library/admin/input/setMemberData'
import { getJKT48Members } from '@/library/admin/jkt48member'
import { getMembers } from '@/library/admin/member'
import getMissingJikosoukai from '@/library/admin/missingJikosoukai'
import getMissingJKT48ID from '@/library/admin/missingJKT48ID'
import getAllSetlist from '@/library/admin/setlist'
import { getStage48 } from '@/library/admin/stage48'
import { listBetaDevices, removeBetaDevice, upsertBetaDevice } from '@/library/beta/access'
import { CombinedLivesListZod } from '@/library/combinedNowLive'
import { getJKT48EventById } from '@/library/jkt48/jkt48event'
import { getTheaterById } from '@/library/jkt48/theater'
import { rebuildStats } from '@/library/stats'
import { IdolGroupTypes } from '@/types/index.types'
import { getStreamingURL } from '@/utils/api/showroom'
import cache from '@/utils/cache'
import { useCORS } from '@/utils/cors'
import { ApiError, notFound } from '@/utils/errorResponse'
import { handler } from '@/utils/factory'
import { checkAdmin, decryptSecret, encryptSecret, getIp } from '@/utils/security'
import { flushApiKeyUsage, getApiKeyPrefix, hashApiKey, invalidateApiKeyCache, verifyApiKey } from '@/utils/security/apiKey'
import { createJWT } from '@/utils/security/jwt'
import { checkToken } from '@/utils/security/token'
import { cache as wCache } from '../library/watch/index'
import { webhookUpdateLive } from './websocket'

const app = new Hono()

app.post('/update_lives', async (c) => {
  const data = await c.req.json<{ api_key?: string, lives?: unknown, group?: any }>()
  if (!data?.api_key || !await verifyApiKey(data.api_key, { path: c.req.path, ip: getIp(c) })) throw new ApiError({ status: 401, message: 'Unauthorized!' })
  const lives = data?.lives
  const group = IdolGroupTypes.includes(data?.group) ? data?.group : undefined
  console.log('Data group', group)
  if (!lives) throw new ApiError({ status: 400, message: 'Bad request!' })
  try {
    const parsed = CombinedLivesListZod.parse(lives)
    const fixed = []
    for (const l of parsed) {
      if (l.type === 'idn') {
        if (!l.streaming_url_list?.[0]) throw new Error('Tidak ada streaming url')
        fixed.push(l)
      }
      else if (l.type === 'showroom') {
        if (!l.streaming_url_list?.[0]) throw new Error('Tidak ada streaming url')
        let stream_urls = l.streaming_url_list.filter(i => i.type === 'hls')
        if (stream_urls.length <= 0) {
          stream_urls = (await getStreamingURL({ room_id: l.room_id })).streaming_url_list.filter(i => i.type === 'hls') as any
        }
        fixed.push({ ...l, streaming_url_list: stream_urls })
      }
    }
    webhookUpdateLive(fixed, group)
    return c.json({
      ok: true,
    })
  }
  catch (e) {
    console.error(e)
    // sendLog(`Error Update Lives \`\`\`${e}\`\`\``)
    throw new ApiError({
      status: 400,
      message: 'Error',
    })
  }
})

app.use('*', useCORS('self'))
app.use('*', checkToken(false))
app.use('*', checkAdmin())
// app.use('*', useShowroomSession())

app.get('/get_token', (c) => {
  return c.text(createJWT({
    admin: true,
  }, 60 * 1000 * 2))
})

app.post('/beta_device', async (c) => {
  const body = await c.req.json<{ fingerprint?: unknown, note?: unknown }>()
  const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim() : ''
  const note = typeof body.note === 'string' ? body.note.trim() : undefined
  if (!fingerprint || fingerprint.length > 256 || (note && note.length > 200)) {
    throw new ApiError({ status: 400, message: 'Invalid fingerprint or note.' })
  }

  await upsertBetaDevice({ fingerprint, note })
  return c.json({ enabled: true, fingerprint })
})

app.get('/beta_device', async (c) => {
  return c.json(await listBetaDevices())
})

app.delete('/beta_device/:fingerprint', async (c) => {
  await removeBetaDevice(c.req.param('fingerprint'))
  return c.json({ enabled: false })
})

app.get('/beta', async (c) => {
  const keys = await BetaKeyModel.aggregate([
    { $sort: { createdAt: -1 } },
    {
      $lookup: {
        from: 'allowedbetadevices',
        let: { keyId: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$bypassKey', '$$keyId'] } } },
          { $count: 'count' },
        ],
        as: 'deviceUsage',
      },
    },
    {
      $set: {
        deviceCount: {
          $ifNull: [{ $arrayElemAt: ['$deviceUsage.count', 0] }, 0],
        },
      },
    },
    {
      $project: {
        keyHash: 0,
        deviceUsage: 0,
      },
    },
  ])
  return c.json(keys)
})

app.post('/beta', async (c) => {
  const body = await c.req.json<{ expiresAt?: unknown, note?: unknown, maxDevices?: unknown }>()
  const expiresAt = new Date(typeof body.expiresAt === 'string' ? body.expiresAt : '')
  const note = typeof body.note === 'string' ? body.note.trim() : undefined
  const maxDevices = typeof body.maxDevices === 'number' ? body.maxDevices : undefined
  const hasInvalidMaxDevices = body.maxDevices != null
    && (typeof body.maxDevices !== 'number' || !Number.isSafeInteger(body.maxDevices) || body.maxDevices < 1)
  if (Number.isNaN(expiresAt.getTime()) || expiresAt <= new Date() || (note && note.length > 200) || hasInvalidMaxDevices) {
    throw new ApiError({ status: 400, message: 'Invalid expiry date or note.' })
  }

  const key = Bun.CryptoHasher.hash('sha256', crypto.randomUUID(), 'hex')
  await BetaKeyModel.create({
    keyHash: Bun.CryptoHasher.hash('sha256', key, 'hex'),
    expiresAt,
    note,
    maxDevices,
  })
  return c.json({ key })
})

app.delete('/beta/:id', async (c) => {
  await BetaKeyModel.deleteOne({ _id: c.req.param('id') })
  return c.json({ deleted: true })
})

app.get('/api_keys', async (c) => {
  await flushApiKeyUsage()
  const keys = await ApiKeyModel.find().select('-keyHash').sort({ createdAt: -1 }).lean()
  return c.json(keys.map(({ keyEncrypted, ...rest }) => ({
    ...rest,
    canCopy: Boolean(keyEncrypted),
  })))
})

app.get('/api_keys/:id/reveal', async (c) => {
  const doc = await ApiKeyModel.findById(c.req.param('id')).select('keyEncrypted').lean()
  if (!doc) throw notFound()
  const key = decryptSecret(doc.keyEncrypted)
  if (!key) throw new ApiError({ status: 404, message: 'API key is not recoverable.' })
  return c.json({ key })
})

app.post('/api_keys', async (c) => {
  const body = await c.req.json<{ name?: unknown, note?: unknown, expiresAt?: unknown }>()
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const note = typeof body.note === 'string' ? body.note.trim() : undefined
  let expiresAt: Date | null = null
  if (typeof body.expiresAt === 'string' && body.expiresAt.trim()) {
    const parsed = new Date(body.expiresAt)
    if (Number.isNaN(parsed.getTime()) || parsed <= new Date()) {
      throw new ApiError({ status: 400, message: 'Invalid expiry date.' })
    }
    expiresAt = parsed
  }
  if (!name || name.length > 100 || (note && note.length > 300)) {
    throw new ApiError({ status: 400, message: 'Invalid name or note.' })
  }

  const key = `sk_${randomBytes(24).toString('hex')}`
  await ApiKeyModel.create({
    keyHash: hashApiKey(key),
    keyEncrypted: encryptSecret(key),
    keyPrefix: getApiKeyPrefix(key),
    name,
    note: note || undefined,
    expiresAt,
    active: true,
    usageCount: 0,
  })
  invalidateApiKeyCache()
  return c.json({ key })
})

app.patch('/api_keys/:id', async (c) => {
  const body = await c.req.json<{ active?: unknown }>()
  if (typeof body.active !== 'boolean') {
    throw new ApiError({ status: 400, message: 'Invalid active status.' })
  }
  const updated = await ApiKeyModel.findByIdAndUpdate(
    c.req.param('id'),
    { $set: { active: body.active } },
    { new: true },
  ).select('_id active').lean()
  if (!updated) throw notFound()
  invalidateApiKeyCache()
  return c.json(updated)
})

app.delete('/api_keys/:id', async (c) => {
  await ApiKeyModel.deleteOne({ _id: c.req.param('id') })
  invalidateApiKeyCache()
  return c.json({ deleted: true })
})

app.get('/banner', ...handler(getBanner))
app.get('/missing_jikosokai', ...handler(getMissingJikosoukai))
app.get('/missing_jkt48id', ...handler(getMissingJKT48ID))
app.get('/setlist', ...handler(getAllSetlist))
app.get('/event', ...handler(getAllEvent))
app.get('/stage48', ...handler(c => getStage48(c.req.query('group'))))
app.get('/jkt48member', ...handler(getJKT48Members))
app.get('/member', ...handler(getMembers))
app.get('/fans_list', ...handler(getFansList))
app.get('/member/data', ...handler(getMemberDataForEdits))
app.post('/update_banner', ...handler(updateBanner))
app.get('/watch/sr_cache', (c) => {
  return c.json({
    w: [...wCache.entries()],
  })
})

app.get('/theater/:id', async (c) => {
  const theater = await getTheaterById(c.req.param('id'))
  if (!theater) throw notFound()
  return c.json(theater)
})

app.get('/event/:id', async (c) => {
  const theater = await getJKT48EventById(c.req.param('id'))
  if (!theater) throw notFound()
  return c.json(theater)
})

app.post('/set_memberdata', ...handler(setMemberData))
app.post('/set_graduate', ...handler(setGraduate))
app.post('/edit_showroom', ...handler(editShowroom))
app.post('/edit_theater', ...handler(editTheater))
app.post('/edit_jkt48event', ...handler(editJKT48Event))
app.post('/edit_memberdata', ...handler(editMemberData))
app.post('/edit/announcement', ...handler(editMemberData))
app.post('/setlist', ...handler(addOrEditSetlist))
app.post('/event', ...handler(addOrEditEvent))

app.delete('/setlist/:id', ...handler(deleteSetlist))
app.delete('/event/:id', ...handler(deleteEvent))

app.post('/member/jikosokai', ...handler(editJikosoukai))
app.post('/member/jkt48id', ...handler(editJKT48ID))
app.post('/member/banner', ...handler(setBanner))
app.post('/member/image', ...handler(setImage))
app.post('/input/showroom_log', ...handler(inputShowroomLog))
app.post('/stats/rebuild', ...handler(rebuildStats))

app.post('/clear_cache', async (c) => {
  await cache.clear()
  await flushApiKeyUsage()
  invalidateApiKeyCache()
  return c.json({
    code: 200,
    message: 'Success!',
  })
})

export default app
