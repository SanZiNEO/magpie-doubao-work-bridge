import { DesktopSession } from './vendor/auth/lib/session.mjs'
import { saveAccount } from './vendor/auth/lib/vault.mjs'
import { cookiesFromHeader, clientInfoFromCookies } from './vendor/auth/lib/cookie-import.mjs'
import { cookiesFromDebugPort, launchDebugBrowser } from './vendor/auth/lib/cdp.mjs'
import { checkin as runCheckin, readCheckin, CAMPAIGN_SCENE } from './vendor/auth/lib/checkin.mjs'
import { ProviderError } from './vendor/auth/lib/errors.mjs'
import { icon } from './vendor/auth/lib/icon.mjs'
import { normalizeQuota } from './quota.mjs'
import { sessionForBinding, setActiveUid, setDefaultSession } from './session.mjs'

export const PROVIDER_ID = 'doubao-work-bridge'

const SUMMARY_PATH = '/alice/commerce/sale/subscription/quota/summary/'
const OVERVIEW_PATH = '/alice/commerce/sale/subscription/overview/'
const CARDS_PATH = '/alice/commerce/marketing/card/list/'
const CHECKIN_PATH = '/alice/ug/campaign/v3/detail/'

// 签到状态变化按天算，没必要每次刷额度都打上游
const CHECKIN_TTL = 600_000

export function bindingOfAuth(auth) {
  if (auth?.type !== 'api' || typeof auth.key !== 'string') {
    throw new ProviderError('请先登录豆包工作账号。', 401, 'sign_in_required', {
      signIn: 'expired',
    })
  }
  let binding
  try {
    binding = JSON.parse(auth.key)
  } catch {
    throw new ProviderError('保存的账号信息已损坏，请重新登录。', 401, 'invalid_binding', {
      signIn: 'expired',
    })
  }
  if (!binding || typeof binding !== 'object' || !String(binding.uid ?? '').trim()) {
    throw new ProviderError('保存的账号缺少 uid，请重新登录。', 401, 'invalid_binding', {
      signIn: 'expired',
    })
  }
  return binding
}

function cookiesOf(session, fallback = []) {
  const jarCookies = session?.jar?.cookies
  if (typeof jarCookies?.values === 'function') return [...jarCookies.values()]
  if (Array.isArray(jarCookies)) return jarCookies
  if (Array.isArray(session?.cookies)) return session.cookies
  return fallback
}

function failed(prefix, error) {
  const message = String(error?.message ?? error ?? '未知错误')
  return { type: 'failed', error: `${prefix}${message}`.slice(0, 500) }
}

function usageFailure(error) {
  return {
    error: String(error?.message ?? error ?? '额度查询失败').slice(0, 300),
    windows: [],
    ...(error?.signIn ? { signIn: error.signIn } : {}),
  }
}

function successResult(account) {
  return {
    type: 'success',
    key: JSON.stringify({
      version: 1,
      uid: account.uid,
      source: account.source,
      bot: account.bot,
      profile: account.profile,
      userDataDir: account.userDataDir,
    }),
    accountId: String(account.uid),
    metadata: {
      email: account.name,
      uid: account.uid,
      source: account.source,
    },
  }
}

export function createAuth(deps = {}) {
  const DesktopSessionClass = deps.DesktopSessionClass ?? DesktopSession
  const save = deps.saveAccount ?? saveAccount
  const markActive = deps.setActiveUid ?? setActiveUid
  const useDefault = deps.setDefaultSession ?? setDefaultSession
  const directSession = deps.session && typeof deps.session === 'object' ? deps.session : null
  const bindingSession =
    deps.sessionForBinding ?? (directSession ? () => directSession : sessionForBinding)
  const fetcher = deps.fetcher ?? globalThis.fetch

  async function saveSession(session, { signal, source, profile, userDataDir, cookies }) {
    await session.ready(signal)
    const uid = String(session.uid ?? '').trim()
    if (!uid) {
      throw new ProviderError('豆包工作没有返回账号 uid，请重新登录。', 502, 'invalid_response')
    }
    const saved = {
      uid,
      name: String(session.name ?? ''),
      bot: String(session.bot ?? ''),
      clientInfo: session.clientInfo ?? {},
      clientVersion: String(session.clientVersion ?? ''),
      cookies: cookiesOf(session, cookies),
      profile: session.profile || profile,
      userDataDir,
    }
    await save(saved)
    await markActive(uid)
    useDefault(session)
    return { ...saved, source }
  }

  const cookieMethod = {
    type: 'api',
    label: '粘贴豆包 Cookie',
    placeholder: 'sessionid=...; ttwid=...',
    prompts: [
      {
        type: 'password',
        key: 'cookie',
        message: '豆包 Cookie（浏览器登录 doubao.com 后从开发者工具复制）',
        placeholder: 'sessionid=...; ttwid=...',
        validate: (value) =>
          /sessionid(_ss)?=/.test(String(value ?? ''))
            ? undefined
            : 'Cookie 里必须有 sessionid 或 sessionid_ss。',
      },
    ],

    async authorize(inputs, { signal } = {}) {
      let cookies
      try {
        cookies = cookiesFromHeader(inputs?.cookie ?? '')
      } catch (error) {
        return { type: 'failed', error: String(error?.message ?? error).slice(0, 500) }
      }

      try {
        const clientInfo = clientInfoFromCookies(cookies)
        const session = new DesktopSessionClass(
          { version: 1, profile: 'pasted' },
          {
            fetcher,
            importer: async () => ({
              profile: 'pasted',
              cookies,
              clientInfo,
              clientVersion: '',
            }),
          },
        )
        const account = await saveSession(session, {
          signal,
          source: 'cookie',
          profile: 'pasted',
          userDataDir: '',
          cookies,
        })
        return successResult(account)
      } catch (error) {
        return failed('Cookie 校验失败：', error)
      }
    },
  }

  const desktopMethod = {
    type: 'api',
    keyless: true,
    label: '从豆包工作客户端读取',
    placeholder: '读取本机已登录的豆包工作账号',
    prompts: [
      {
        type: 'text',
        key: 'userDataDir',
        message: '豆包工作数据目录（留空会自动查找）',
        placeholder: '留空即可，插件会自动找',
        required: false,
      },
      {
        type: 'text',
        key: 'profile',
        message: '桌面配置名称（auto 表示当前配置）',
        placeholder: 'auto',
        required: false,
      },
    ],

    async authorize(inputs, { signal } = {}) {
      const userDataDir = String(inputs?.userDataDir ?? '').trim()
      const profile = String(inputs?.profile ?? '').trim() || 'auto'

      try {
        const session = new DesktopSessionClass(
          { version: 1, profile, ...(userDataDir ? { userDataDir } : {}) },
          { fetcher },
        )
        const account = await saveSession(session, {
          signal,
          source: 'desktop',
          profile,
          userDataDir,
          cookies: [],
        })
        return successResult(account)
      } catch (error) {
        return failed('读取豆包工作客户端失败：', error)
      }
    },
  }

  const browserMethod = {
    type: 'api',
    keyless: true,
    label: '用浏览器登录豆包（自动抓取）',
    placeholder: '插件开一个窗口，你登录后自动完成',

    async authorize(_inputs, { signal } = {}) {
      let launched
      try {
        launched = await launchDebugBrowser()
      } catch (error) {
        return failed('打开浏览器失败：', error)
      }

      // 等用户在窗口里登录：反复问调试端口，直到拿到 sessionid。
      // 无论成败都要关掉浏览器并清临时目录。
      let cookies
      try {
        const deadline = Date.now() + 5 * 60_000
        while (Date.now() < deadline) {
          signal?.throwIfAborted()
          try {
            const found = await cookiesFromDebugPort('doubao.com', launched.port)
            if (found.cookies?.length) {
              cookies = found.cookies
              break
            }
          } catch { /* 还没登录，继续等 */ }
          await new Promise((resolve) => setTimeout(resolve, 2_000))
        }
      } finally {
        await launched.close()
      }

      if (!cookies?.length) {
        return {
          type: 'failed',
          error: `等了 5 分钟没检测到豆包登录（${launched.name} 窗口已关闭）。可以重试，或改用「粘贴豆包 Cookie」。`,
        }
      }

      try {
        const clientInfo = clientInfoFromCookies(cookies)
        const session = new DesktopSessionClass(
          { version: 1, profile: 'browser-login', bot: '' },
          {
            fetcher,
            importer: async () => ({
              profile: 'browser-login',
              cookies,
              clientInfo,
              clientVersion: '',
            }),
          },
        )
        const account = await saveSession(session, {
          signal,
          source: 'browser-login',
          profile: 'browser-login',
          userDataDir: '',
          cookies,
        })
        return successResult(account)
      } catch (error) {
        return failed('读到的 Cookie 校验失败：', error)
      }
    },
  }

  /**
   * 取一次额度接口，瞬时失败重试一次；登录失效直接抛给上层。
   * 任一接口失败不该让整块额度变成「暂时无法获取」。
   */
  async function settle(session, path, body, signal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await session.json(path, body, signal)
      } catch (error) {
        if (error?.signIn) throw error
        if (attempt === 1) return undefined
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
    return undefined
  }

  async function readUsage(getAuth, _provider, { signal } = {}) {
    try {
      const binding = bindingOfAuth(await getAuth())
      const session = bindingSession(binding, { fetcher, DesktopSessionClass })

      try {
        await session.ready(signal)
      } catch (error) {
        return usageFailure(error)
      }

      let summary
      try {
        summary = await settle(session, SUMMARY_PATH, { product_line: 'membership' }, signal)
      } catch (error) {
        if (error?.signIn) return usageFailure(error)
        throw error
      }
      if (!summary) {
        return { error: '额度汇总暂时取不到，稍后会自动重试', windows: [] }
      }

      let overview = {}
      let cards = {}
      let checkin
      try {
        overview = (await settle(session, OVERVIEW_PATH, { product_line: 'membership' }, signal)) ?? {}
        // 活动赠送卡不在 overview 里，得单独问一次（官方额度页自己也调这个只读接口）。
        // 免费体验账号唯一有额度的地方往往就是这里。
        cards =
          (await settle(
            session,
            CARDS_PATH,
            { status_in: [1, 2, 3, 4], with_limit_status: true },
            signal,
          )) ?? {}
        // 签到状态一并带上：额度卡片上直接能看到今天签没签。缓存 10 分钟。
        if (!session.checkinCache || Date.now() - (session.checkinAt ?? 0) > CHECKIN_TTL) {
          try {
            const group = String(session.launch?.ug_campaign_info?.campaign_group_code ?? '').trim()
            checkin = readCheckin(
              await session.json(
                CHECKIN_PATH,
                { campaign_group_code: group || CAMPAIGN_SCENE },
                signal,
              ),
            )
            session.checkinCache = checkin
            session.checkinAt = Date.now()
          } catch { /* 签到状态取不到不影响额度 */ }
        } else {
          checkin = session.checkinCache
        }
      } catch (error) {
        if (error?.signIn) return usageFailure(error)
      }

      return normalizeQuota(overview, summary, session.name, cards, checkin)
    } catch (error) {
      return usageFailure(error)
    }
  }

  return {
    provider: PROVIDER_ID,
    icon,
    single: true,
    maxConcurrency: 1,
    // Linux 上浏览器登录走不通（cdp.mjs 的浏览器路径只覆盖 Windows 和 macOS），
    // 只留粘贴 Cookie 和客户端读取里能用的那项，免得点进去才失败。
    methods: [cookieMethod, browserMethod, desktopMethod].filter(
      (method) => process.platform !== 'linux' || method === cookieMethod,
    ),
    usage: readUsage,
    // 只读状态，绝不代签：Web 侧签不了，失败写入还会吃掉当天额度
    async checkin(getAuth) {
      try {
        const binding = bindingOfAuth(await getAuth())
        return await runCheckin(bindingSession(binding, { fetcher, DesktopSessionClass }))
      } catch (error) {
        return { outcome: 'failed', message: String(error?.message ?? error).slice(0, 300) }
      }
    },
  }
}
