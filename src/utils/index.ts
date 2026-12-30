export function getDateRange(_type: Stats.IDateRangeType): Stats.IDateRange {
  const date = new Date()
  date.setHours(0, 0, 0, -1)

  const from = new Date(new Date(date).setDate(date.getDate() - 7))
  const to = new Date(date)
  // TODO update this
  // let to: Date, from: Date
  // if (type === 'weekly') {
  //   from = new Date(new Date(date).setDate(date.getDate() - 7))
  //   to = new Date(date)
  // }
  // else if (type === 'monthly') {
  //   to = new Date(date)
  //   from = new Date(date.setMonth(to.getMonth() - 1))
  // }
  // else if (type === 'quarterly') {
  //   to = new Date(date)
  //   from = new Date(date.setMonth(to.getMonth() - 3))
  // }
  // else {
  //   to = date
  //   from = date
  // }

  from.setHours(0, 0, 0, 0)
  return {
    from: from.toISOString(),
    to: to.toISOString(),
  }
}

function parseSingleSetCookie(cookie: string): [string, ParsedCookie] | null {
  const parts = cookie.trim().split(';')
  const firstPart = parts[0]?.trim()
  if (!firstPart) return null

  const eqIndex = firstPart.indexOf('=')
  if (eqIndex <= 0) return null

  const name = firstPart.slice(0, eqIndex).trim()
  const rawValue = firstPart.slice(eqIndex + 1).trim()
  const attributes: { [key: string]: string } = {}

  parts.slice(1).forEach((attr) => {
    const trimmed = attr.trim()
    if (!trimmed) return
    const attrEq = trimmed.indexOf('=')
    if (attrEq === -1) {
      attributes[trimmed.toLowerCase()] = ''
    }
    else {
      const attrName = trimmed.slice(0, attrEq).trim().toLowerCase()
      const attrValue = trimmed.slice(attrEq + 1).trim()
      attributes[attrName] = attrValue
    }
  })

  let value = rawValue
  try {
    value = decodeURIComponent(rawValue)
  }
  catch {
    value = rawValue
  }

  return [name, { value, attributes }]
}

export function parseSetCookieHeaders(headers: Headers): { [key: string]: ParsedCookie } {
  const cookieObj: { [key: string]: ParsedCookie } = {}
  const setCookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('Set-Cookie') ? [headers.get('Set-Cookie')!] : [])

  for (const cookie of setCookies) {
    const parsed = parseSingleSetCookie(cookie)
    if (parsed) {
      cookieObj[parsed[0]] = parsed[1]
    }
  }
  return cookieObj
}

export function parseCookieString(cookieString: string): { [key: string]: ParsedCookie } {
  const cookieObj: { [key: string]: ParsedCookie } = {}

  if (cookieString) {
    // Split on commas that are NOT part of an Expires=Day, DD-Mon-YYYY date
    const cookies = cookieString.split(/,(?=\s*[^;=,\s]+=)/)

    cookies.forEach((cookie) => {
      const parsed = parseSingleSetCookie(cookie)
      if (parsed) {
        cookieObj[parsed[0]] = parsed[1]
      }
    })
  }

  return cookieObj
}

export function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export async function streamToString(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let result = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    result += decoder.decode(value, { stream: true })
  }
  result += decoder.decode()
  return result
}

export function convertToMilliseconds(timestamp: number): number {
  return timestamp * (timestamp < 1e10 ? 1e3 : 1)
}
