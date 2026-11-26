/**
 * 粘贴的 Cookie 解析。
 *
 * 只接受文本，不碰浏览器自己的 Cookie 数据库：浏览器运行时会把数据库
 * 锁住，读取既不稳定，也会把插件绑死在某一台机器上。
 */

/** 把 "a=1; b=2" 或 "Cookie: a=1; b=2" 解析成对象 */
export function parseCookieHeader(text) {
  const out = {}
  const body = String(text || '').replace(/^\s*cookie\s*:\s*/i, '')
  for (const part of body.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (!name) continue
    out[name] = value
  }
  return out
}

/** 粘贴的 Cookie → 会话模块使用的 Cookie 数组。缺关键项直接说明原因。 */
export function cookiesFromHeader(text, { domain = 'doubao.com' } = {}) {
  const parsed = parseCookieHeader(text)
  if (!parsed.sessionid && !parsed.sessionid_ss) {
    throw new Error('Cookie 里没有 sessionid 或 sessionid_ss。请在豆包网页登录后，从开发者工具复制完整 Cookie。')
  }
  return Object.entries(parsed).map(([name, value]) => ({
    name,
    value,
    domain,
    path: '/',
    expires: 0,
    secure: true,
    httpOnly: false,
  }))
}

/** 从 Cookie 里推断设备标识 */
export function clientInfoFromCookies(cookies) {
  const map = Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.value]))
  const pick = (...names) => {
    for (const name of names) {
      const value = map[name]
      if (value && /^[1-9]\d*$/.test(value)) return value
    }
    return ''
  }
  const deviceId = pick('device_id', 'deviceid', 's_v_web_id_number')
  const webId = pick('web_id', 'webid')
  const teaUuid = pick('tea_uuid', 'user_unique_id', 'uuid')
  return {
    deviceId: deviceId || '',
    webId: webId || deviceId || '',
    teaUuid: teaUuid || deviceId || '',
    fingerprint: map.s_v_web_id || map.fp || '',
    raw: {
      web_id: map.web_id,
      device_id: map.device_id,
      tea_uuid: map.tea_uuid,
      s_v_web_id: map.s_v_web_id,
    },
  }
}
