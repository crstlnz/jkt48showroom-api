import { randomUUID } from 'crypto'
import dayjs from 'dayjs'
import { ofetch } from 'ofetch'
import { IDN_GUMLET_API_KEY } from '@/const'
import IdolMember from '@/database/schema/48group/IdolMember'
import { convertToMilliseconds } from '@/utils'
import { generateUUID } from '@/utils/security'

const idnUsernames = new Set<string>()
const additionalUsernames = ['jkt48-official']
export async function getAllIDNUsername(): Promise<Set<string>> {
  if (idnUsernames.size) return idnUsernames
  const data = (await IdolMember.find({ 'idn.username': { $exists: true } }).lean()).map(i => i.idn?.username) || []
  if (data.length) {
    const usernames = [...data.filter(i => i != null) as string[], ...additionalUsernames]
    for (const username of usernames) {
      idnUsernames.add(username)
    }

    setTimeout(() => {
      idnUsernames.clear()
    }, 3600_000)
  }

  return idnUsernames
}

let idnLivesCache: IDNLives[] = []
export async function fetchIDN(debug: boolean = false): Promise<IDNLives[]> {
  try {
    const data = await newFetch(debug)
    idnLivesCache = data
    return data
  }
  catch (e) {
    if (idnLivesCache?.length) {
      return idnLivesCache
    }
    if (debug) {
      console.error('fetchIDN debug error, returning empty array:', e)
      return []
    }
    throw e
  }
}
let promise: Promise<IDNLives[]> | null = null
export async function getIDNLives(): Promise<IDNLives[]> {
  if (!promise) {
    promise = new Promise((resolve, reject) => {
      fetchIDN().then((r) => {
        resolve(r)
        promise = null
      }).catch((e) => {
        console.error(e)
        promise = null
        reject(e)
      })
    })
  }
  return await promise
}

const liveDetails = new Map<string, { chatRoomId?: string, liveType?: string }>()

export async function fetchAllIDNLives(page = 1): Promise<IDNLiveAPI[]> { // mobile api
  const res = await ofetch<IDNLivesMobileAPI<IDNLiveAPI[]>>(`https://api-gumlet.idn.app/api/v4/livestreams?category=all&page=${page}`, {
    headers: {
      'Host': 'api-gumlet.idn.app',
      'x-api-key': IDN_GUMLET_API_KEY,
      'X-Request-Id': randomUUID(),
      'User-Agent':
        'IDN/6.41.1 (com.idntimes.IDNTimes; build:745; iOS 17.2.1) Alamofire/5.1.0',
      'Connection': 'keep-alive',
      'Accept-Language': 'en-ID;q=1.0, id-ID;q=0.9',
      'Accept': '*/*',
    },
  })
  if (res?.data?.length) {
    const liveOnly = res.data.filter(i => i.status === 'live')
    return [...liveOnly, ...await fetchAllIDNLives(page + 1)]
  }
  return []
}

export async function newFetch(debug: boolean = false): Promise<IDNLives[]> {
  const data = await fetchAllIDNLives()
  if (data?.length) {
    const usernames = await getAllIDNUsername()
    const result = []
    const filtered = data.filter((i) => {
      return usernames.has(i.creator?.username || '0')
    })

    if (debug) {
      if (filtered.length) {
        result.push(...filtered)
      }
      else {
        result.push(...data.slice(0, 5))
      }
    }
    else {
      result.push(...filtered)
    }

    const res: IDNLives[] = []

    for (const live of result) {
      let detail = liveDetails.get(live.slug)
      if (!detail) {
        try {
          const data = await ofetch<IDNLivesMobileAPI<IDNLiveDetailAPI>>(`https://api-gumlet.idn.app/api/v5/livestream/${live.slug}`, {
            headers: {
              'User-Agent': 'Android/14/SM-A528B/6.47.4',
              'x-api-key': IDN_GUMLET_API_KEY,
              'x-request-id': `${generateUUID()}_${new Date().getTime()}`,
            },
          })
          detail = {
            chatRoomId: data.data.chat_room_id,
            liveType: data.data.live_type,
          }
          liveDetails.set(live.slug, detail)
        }
        catch (e) {
          console.error(`Failed to fetch detail for ${live.slug}:`, e)
        }
      }

      res.push({
        user: {
          id: live.creator?.uuid,
          name: live.creator?.name,
          username: live.creator?.username,
          avatar: live.creator?.image_url,
        },
        chat_room_id: detail?.chatRoomId,
        image: live.image_url,
        stream_url: live.playback_url,
        title: live.title,
        slug: live.slug,
        view_count: live.view_count,
        live_at: dayjs(convertToMilliseconds(live.live_at)).toISOString(),
        live_type: detail?.liveType,
      })
    }

    return res
  }
  return []
}

export async function fetch(debug: boolean = false): Promise<IDNLives[]> {
  const res = await ofetch(`https://api.idn.app/graphql`, {
    headers: {
      'Content-Type': 'application/json',
    },
    method: 'POST',
    body: JSON.stringify({
      query:
            'query SearchLivestream { searchLivestream(query: "", limit: 1000) { next_cursor result { slug title image_url view_count playback_url room_identifier status live_at end_at scheduled_at gift_icon_url category { name slug } creator { uuid username name avatar bio_description following_count follower_count is_follow } } }}',
    }),
  })

  const data = res?.data?.searchLivestream?.result

  if (data?.length) {
    const usernames = await getAllIDNUsername()
    const result = []
    const filtered = data.filter((i: any) => {
      return usernames.has(i.creator?.username || '0')
    })

    if (debug) {
      if (filtered.length) {
        result.push(...filtered)
      }
      else {
        result.push(...data.slice(0, 5))
      }
    }
    else {
      result.push(...filtered)
    }

    return result.map((i: any) => {
      return {
        user: {
          id: i.creator?.uuid,
          name: i.creator?.name,
          username: i.creator?.username,
          avatar: i.creator?.avatar,
        },
        image: i.image_url,
        stream_url: i.playback_url,
        title: i.title,
        slug: i.slug,
        view_count: i.view_count,
        live_at: new Date(i.live_at).toISOString(),
      }
    })
  }
  return []
}
