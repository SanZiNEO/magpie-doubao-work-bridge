import path from 'node:path'
import { DesktopSession, userDataDirCandidates } from './vendor/auth/lib/session.mjs'
import { importDesktop } from './vendor/auth/lib/desktop.mjs'
import { listAccounts, loadAccount } from './vendor/auth/lib/vault.mjs'
import { ProviderError } from './vendor/auth/lib/errors.mjs'

let cachedSession = null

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

export function createVaultImporter({ list = listAccounts, load = loadAccount } = {}) {
  return async function vaultImporter() {
    const accounts = await list()
    if (!Array.isArray(accounts) || !accounts.length) {
      throw new ProviderError('保管库里没有已登录的豆包工作账号。', 401, 'vault_empty', {
        retryable: false,
      })
    }
    const wanted = String(process.env.DOUBAO_WORK_VAULT_UID || '').trim()
    const account = wanted
      ? accounts.find((item) => String(item.uid) === wanted)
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
} = {}) {
  if (cachedSession) return cachedSession

  cachedSession = new DesktopSessionClass(
    { version: 1, profile: 'auto', allowDesktopFallback: true },
    { fetcher, importer: importer || createDefaultImporter() },
  )
  return cachedSession
}

export function resetDefaultSession() {
  cachedSession = null
}
