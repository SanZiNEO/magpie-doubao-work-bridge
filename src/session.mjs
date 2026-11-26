import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { DesktopSession, userDataDirCandidates } from './vendor/auth/lib/session.mjs'
import { importDesktop } from './vendor/auth/lib/desktop.mjs'
import { listAccounts, loadAccount, vaultRoot } from './vendor/auth/lib/vault.mjs'
import { ProviderError } from './vendor/auth/lib/errors.mjs'

let cachedSession = null
const sessionsByUid = new Map()

function pathKey(value) {
  const text = path.resolve(String(value || ''))
  return process.platform === 'win32' ? text.toLowerCase() : text
}

export function sessionUserDataDirs() {
  const directories = []
  const seen = new Set()
  const add = (value) => {
    const text = String(value || '').trim()
    if (!text) return
    const key = pathKey(text)
    if (seen.has(key)) return
    seen.add(key)
    directories.push(path.resolve(text))
  }

  add(process.env.DOUBAO_WORK_USER_DATA)
  for (const directory of userDataDirCandidates()) add(directory)
  return directories
}

export function createDesktopImporter(importImpl = importDesktop) {
  return async function desktopImporter(binding = {}) {
    const profile = binding.profile || 'auto'
    const failures = []

    for (const directory of sessionUserDataDirs()) {
      try {
        return await importImpl(directory, profile)
      } catch (error) {
        failures.push(`${directory}: ${String(error?.message || error)}`)
      }
    }

    throw new ProviderError(
      '没找到豆包工作客户端的登录数据。已尝试这些位置：\n' +
        failures.map((line) => `  ${line}`).join('\n') +
        '\n请先登录豆包工作客户端，或用 DOUBAO_WORK_USER_DATA 指定 User Data 目录。',
      500,
      'desktop_profile_not_found',
      { retryable: false, failures },
    )
  }
}

export async function setActiveUid(uid, { root = vaultRoot() } = {}) {
  const text = String(uid ?? '').trim()
  if (!text) throw new ProviderError('当前账号缺少 uid。', 400, 'invalid_uid')
  const directory = root
  const file = path.join(directory, 'active.json')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temp = path.join(directory, `active.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  await writeFile(temp, JSON.stringify({ uid: text }), { mode: 0o600, flag: 'wx' })
  await rename(temp, file)
  try {
    await chmod(file, 0o600)
  } catch {
    /* Windows 上不区分这类权限 */
  }
}

export async function readActiveUid({ root = vaultRoot() } = {}) {
  try {
    const payload = JSON.parse(await readFile(path.join(root, 'active.json'), 'utf8'))
    return String(payload?.uid ?? '').trim() || null
  } catch {
    return null
  }
}

export async function resolveActiveUid({
  list = listAccounts,
  active = readActiveUid,
  env = process.env,
} = {}) {
  const wanted = String(env?.DOUBAO_WORK_VAULT_UID ?? '').trim()
  if (wanted) return wanted

  const accounts = await list()
  if (!Array.isArray(accounts) || !accounts.length) return null

  const uids = [...new Set(accounts.map((item) => String(item?.uid ?? '').trim()).filter(Boolean))]
  if (!uids.length) return null

  const activeUid = String((await active()) ?? '').trim()
  if (activeUid && uids.includes(activeUid)) return activeUid
  if (uids.length === 1) return uids[0]

  throw new ProviderError(
    `保管库里有多个豆包工作账号，但没有选定当前账号：${uids.join('、')}。` +
      '请重新登录要使用的账号，或设置 DOUBAO_WORK_VAULT_UID 指定 uid。',
    409,
    'account_ambiguous',
    { retryable: false, uids },
  )
}

export function sessionForBinding(
  binding,
  { fetcher = globalThis.fetch, importer, DesktopSessionClass = DesktopSession } = {},
) {
  const uid = String(binding?.uid ?? '').trim()
  if (!uid) {
    throw new ProviderError('账号凭据缺少 uid，请重新登录。', 401, 'invalid_binding', {
      signIn: 'expired',
    })
  }

  const cached = sessionsByUid.get(uid)
  if (cached) return cached

  const normalized = {
    ...(binding || {}),
    version: binding?.version ?? 1,
    uid,
    allowDesktopFallback: binding?.allowDesktopFallback === true,
  }
  const session = new DesktopSessionClass(normalized, {
    fetcher,
    ...(importer ? { importer } : {}),
  })
  sessionsByUid.set(uid, session)
  return session
}

export function setDefaultSession(session) {
  cachedSession = session ?? null
  if (session?.uid) sessionsByUid.set(String(session.uid), session)
}

export function resetSessionCache() {
  cachedSession = null
  sessionsByUid.clear()
}

export function createVaultImporter({
  list = listAccounts,
  load = loadAccount,
  resolve = resolveActiveUid,
} = {}) {
  return async function vaultImporter() {
    const accounts = await list()
    if (!Array.isArray(accounts) || !accounts.length) {
      throw new ProviderError('保管库里没有已登录的豆包工作账号。', 401, 'vault_empty', {
        retryable: false,
      })
    }
    const wanted = await resolve()
    const account = wanted
      ? accounts.find((item) => String(item.uid) === String(wanted))
      : accounts[0]
    if (!account) {
      throw new ProviderError(`保管库里没有账号 ${wanted}。`, 401, 'vault_account_missing', {
        retryable: false,
      })
    }
    const saved = await load(account.uid)
    return {
      profile: saved.profile || 'vault',
      cookies: saved.cookies,
      clientInfo: saved.clientInfo || {},
      clientVersion: saved.clientVersion || '',
    }
  }
}

export function createDefaultImporter({ importImpl = importDesktop, vault = createVaultImporter() } = {}) {
  return async function defaultImporter(binding = {}) {
    if (!process.env.DOUBAO_WORK_USER_DATA) {
      try {
        return await vault(binding)
      } catch (error) {
        if (error?.code !== 'vault_empty' && error?.code !== 'vault_account_missing') throw error
      }
    }
    return createDesktopImporter(importImpl)(binding)
  }
}

export async function getDefaultSession({
  fetcher = globalThis.fetch,
  importer,
  DesktopSessionClass = DesktopSession,
  resolve = resolveActiveUid,
} = {}) {
  if (cachedSession) return cachedSession

  const uid = await resolve()
  if (uid) {
    cachedSession = sessionForBinding(
      { version: 1, uid: String(uid), allowDesktopFallback: false },
      { fetcher, importer, DesktopSessionClass },
    )
    return cachedSession
  }

  cachedSession = new DesktopSessionClass(
    { version: 1, profile: 'auto', allowDesktopFallback: true },
    { fetcher, importer: importer || createDefaultImporter() },
  )
  return cachedSession
}

export function resetDefaultSession() {
  cachedSession = null
}
