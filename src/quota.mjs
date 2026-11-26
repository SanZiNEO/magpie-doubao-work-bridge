/**
 * 把豆包工作的额度接口转换成 Magpie 的用量窗口。
 *
 * Magpie 会丢弃 usedNote 和 note，所以需要给用户看的说明必须写进
 * display 或 name；amount / limit 则保持服务端给出的真实计数。
 */

function num(value) {
  if (value === undefined || value === null || value === '') return undefined
  const result = Number(typeof value === 'string' ? value.replaceAll(',', '') : value)
  return Number.isFinite(result) && result >= 0 ? result : undefined
}

function iso(value) {
  if (value === undefined || value === null || value === '') return undefined
  let time
  if (typeof value === 'number') {
    if (value <= 0) return undefined
    time = value < 1e12 ? value * 1000 : value
  } else if (/^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    const numeric = Number(value)
    if (numeric <= 0) return undefined
    time = numeric < 1e12 ? numeric * 1000 : numeric
  } else {
    time = Date.parse(String(value))
  }
  if (!Number.isFinite(time)) return undefined
  const date = new Date(time)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function fmt(value) {
  return value.toLocaleString('en-US')
}

const SECTIONS = [
  ['window_limit_section', '订阅额度'],
  ['incentive_quota_section', '活动赠送'],
  ['enterprise_window_limit_section', '企业额度'],
]

function planLabel(subscription, gifted) {
  const base = subscription?.display?.short_name || subscription?.display?.product_name || '豆包工作'
  if (!gifted || base.includes('赠送')) return base
  return `${base}（赠送）`
}

function cardList(cards) {
  const list = Array.isArray(cards) ? cards : cards?.data?.cards ?? cards?.cards ?? []
  return Array.isArray(list) ? list : []
}

function cardWindows(cards) {
  return cardList(cards).map((card) => {
    const track = card?.track_params || {}
    const remain = num(track.card_balance)
    const validDays = num(track.valid_days)
    const end = iso(card?.expire_time)
    const notes = []
    if (validDays !== undefined) notes.push(`${fmt(validDays)} 天有效`)
    if (card?.usable_on_current_device === false) notes.push('当前设备不可用')
    let display = remain === undefined ? '服务端未提供计数' : `剩 ${fmt(remain)} 次`
    if (notes.length) display += ` · ${notes.join(' · ')}`

    return {
      name: `${card?.source_display_text || '活动赠送'} · ${card?.card_key || '额度卡'}`,
      ...(remain === undefined ? {} : { amount: remain }),
      unit: '次',
      ...(end ? { runsOutAt: end } : {}),
      display,
      // 当前设备不可用时这一条不算账号不可用
      ...(card?.usable_on_current_device === false ? { aside: true } : {}),
    }
  })
}

/**
 * 把签到状态做成一个额度窗口。
 *
 * 签到只能在豆包电脑版完成（Web 侧被服务端以 710010702 拒绝），所以这里只做
 * 展示：今天签没签、连续几天、能领多少。没签时提示去客户端点一下，
 * 但不会谎报已签，也不会替用户发那些注定失败的请求。
 */
export function checkinWindow(state) {
  if (!state?.found) return undefined
  const note = state.claimed
    ? `今日已签${state.streak ? ` · 连续 ${state.streak} 天` : ''}`
    : `今日未签${state.points ? ` · 可领 ${state.points} 额度` : ''}`
  return [{
    name: `每日签到（${note}）`,
    ...(state.streak !== undefined ? { streak: state.streak } : {}),
    ...(state.points !== undefined ? { credit: state.points } : {}),
    display: state.claimed
      ? `已领取${state.streak ? ` · 连续 ${state.streak} 天` : ''}`
      : `需去豆包电脑版领${state.points ? ` · 可领 ${state.points} 额度` : ''}`,
  }]
}

export function normalizeQuota(overview, summary, user, cards, checkin) {
  const value = summary && typeof summary === 'object' ? summary : {}
  const subscription =
    overview?.current_subscription || value.current_subscription || {}
  const gifted =
    overview?.is_membership_gift === true ||
    overview?.data?.is_membership_gift === true ||
    value.is_membership_gift === true
  const windows = []
  // 只有存在窗口的分区才参与「另一个池还有余量」的判断
  const sections = SECTIONS.filter(
    ([key]) => (value?.[key]?.window_limit_groups?.length ?? 0) > 0,
  )

  for (const [key, label] of SECTIONS) {
    const section = value[key]
    const groups = Array.isArray(section?.window_limit_groups)
      ? section.window_limit_groups
      : []
    // 另一类额度池还有余量时，这个池耗尽不算账号不可用
    const alternative = sections.some(
      ([other]) => other !== key && value[other]?.usage_exhausted === false,
    )
    for (const group of groups) {
      const limits = Array.isArray(group?.window_limits) ? group.window_limits : []
      for (const [index, window] of limits.entries()) {
        const used = num(window?.used_percent)
        const amount = num(window?.used_amount)
        const limit = num(window?.total_amount)
        const end = iso(window?.end_time)
        const hasCounts = amount !== undefined && limit !== undefined
        let display
        if (hasCounts) display = `${fmt(amount)} / ${fmt(limit)} 积分`
        else if (used !== undefined) display = `${fmt(used)}%`
        else display = '服务端未提供计数'
        if (window?.less_than_one_percent === true) display += ' · 不足 1%'

        const name =
          `${group?.feature_group_name || label}` +
          (limits.length > 1 ? ` · 窗口${window?.window_type ?? index + 1}` : '')
        const mapped = {
          name,
          ...(used === undefined ? {} : { used }),
          ...(amount === undefined ? {} : { amount }),
          ...(limit === undefined ? {} : { limit }),
          unit: '积分',
          display,
          ...(section?.usage_exhausted === true && alternative ? { aside: true } : {}),
        }

        if (end) {
          if (key === 'incentive_quota_section') {
            mapped.runsOutAt = end
            if (hasCounts) mapped.runsOut = Math.max(0, limit - amount)
          } else {
            mapped.resetsAt = end
          }
        }
        windows.push(mapped)
      }
    }
  }

  windows.push(...cardWindows(cards))
  windows.push(...(checkin ? checkinWindow(checkin) ?? [] : []))

  // 额外额度包（package_entitlement_groups 等）字段尚未验证：只提示，不猜结构
  const unsupported = [
    'package_entitlement_groups',
    'quota_package_entitlement_groups',
    'enterprise_package_entitlement_groups',
  ].some((key) => (value?.[key]?.length ?? 0) > 0)

  return {
    plan: planLabel(subscription, gifted),
    user: String(user ?? ''),
    ...(subscription?.end_time ? { until: iso(subscription.end_time) } : {}),
    windows,
    ...(unsupported
      ? { error: '账号含额外额度包，其字段尚未验证；这里只显示服务端已识别的窗口。' }
      : {}),
  }
}

export const _internal = { num, iso, cardWindows, checkinWindow }
