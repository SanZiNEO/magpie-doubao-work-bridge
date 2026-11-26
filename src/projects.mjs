import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { ProviderError } from './vendor/auth/lib/errors.mjs'

export const PROJECT_NAME_LIMIT = 40

export function projectNameUnits(name) {
  return [...String(name ?? '')].reduce(
    (units, character) => units + (character.codePointAt(0) > 255 ? 2 : 1),
    0,
  )
}

export function truncateProjectName(name, limit = PROJECT_NAME_LIMIT) {
  let output = ''
  for (const character of String(name ?? '').trim()) {
    if (projectNameUnits(output + character) > limit) break
    output += character
  }
  return output.trim()
}

function pathApi(value, platform = process.platform) {
  if (platform === 'win32') return path.win32
  return /^[A-Za-z]:[\\/]/.test(String(value || '')) || String(value || '').startsWith('\\\\')
    ? path.win32
    : path
}

export function normalizedWorkspace(workspace, platform = process.platform) {
  const text = String(workspace ?? '').trim()
  if (!text) return ''
  const api = pathApi(text, platform)
  let output = api.normalize(api.resolve(text)).replace(/[\\/]+$/, '')
  if (api === path.win32) output = output.toLowerCase()
  return output
}

export function sameWorkspace(left, right, platform = process.platform) {
  const normalized = normalizedWorkspace(left, platform)
  return Boolean(normalized) && normalized === normalizedWorkspace(right, platform)
}

export function projectNameFor(workspace = '') {
  const api = pathApi(workspace)
  const base = api.basename(String(workspace || '').replace(/[\\/]+$/, '')) || 'Magpie project'
  return truncateProjectName(base) || 'Magpie project'
}

export function shortHash(value, length = 8) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, Math.max(1, length))
}

export function stableProjectName(workspace, { name = '', existingNames = [] } = {}) {
  const cleaned = truncateProjectName(String(name || '').trim() || projectNameFor(workspace))
  const base = cleaned || 'Magpie project'
  const names = new Set(
    (existingNames || [])
      .map((item) => String(typeof item === 'string' ? item : item?.name || '').trim())
      .filter(Boolean),
  )
  if (!names.has(base)) return base

  const suffix = '-' + shortHash(normalizedWorkspace(workspace) || workspace, 8)
  const stem = truncateProjectName(base, PROJECT_NAME_LIMIT - projectNameUnits(suffix)).replace(
    /[\s\-_]+$/g,
    '',
  )
  return (stem || 'project') + suffix
}

export function workspaceInfo(workspace, { fsImpl = fs, platform = process.platform } = {}) {
  const text = String(workspace ?? '').trim()
  if (!text) throw Object.assign(new Error('workspace must not be empty'), { code: 'invalid_workspace' })
  const api = pathApi(text, platform)
  if (!api.isAbsolute(text)) {
    throw Object.assign(new Error(`workspace must be an absolute directory: ${text}`), {
      code: 'invalid_workspace',
    })
  }
  const absolute = api.normalize(api.resolve(text))
  let stat
  try {
    stat = fsImpl.statSync(absolute)
  } catch {
    throw Object.assign(new Error(`workspace does not exist: ${absolute}`), {
      code: 'invalid_workspace',
    })
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`workspace is not a directory: ${absolute}`), {
      code: 'invalid_workspace',
    })
  }
  return {
    workspace: absolute,
    name: api.basename(absolute.replace(/[\\/]+$/, '')) || absolute,
    key: normalizedWorkspace(absolute, platform),
  }
}

function trueValue(value) {
  if (value === true || value === 1) return true
  return typeof value === 'string' && ['1', 'true'].includes(value.trim().toLowerCase())
}

export function normalizeProject(raw, { device = {} } = {}) {
  const id = String(raw?.id ?? raw?.project_id ?? raw?.projectId ?? '')
  if (!id) return null
  const folders = (Array.isArray(raw?.folders) ? raw.folders : []).map((folder) => ({
    name: String(folder?.name ?? folder?.folder_name ?? folder?.folderName ?? ''),
    path: String(folder?.path ?? folder?.workspace ?? ''),
    deviceId: String(
      folder?.deviceId ?? folder?.device_id ?? folder?.folder_device_id ?? folder?.folderDeviceId ?? '',
    ),
    deviceName: String(
      folder?.deviceName ??
        folder?.device_name ??
        folder?.folder_device_name ??
        folder?.folderDeviceName ??
        '',
    ),
    primary: trueValue(folder?.primary ?? folder?.is_primary ?? folder?.isPrimary),
  }))
  const primary = folders.find((folder) => folder.primary) || null
  const deviceId = String(primary?.deviceId || device?.id || '')
  const deviceName = String(primary?.deviceName || device?.name || '')
  return {
    id,
    project_id: id,
    name: String(raw?.name ?? ''),
    status: raw?.status ?? 1,
    folders,
    primary_folder: primary,
    device: { id: deviceId, name: deviceName },
    device_id: deviceId,
    device_name: deviceName,
    workspace: primary?.path || '',
    verified: true,
  }
}

export function normalizeProjectListPage(page, { device = {} } = {}) {
  const body = page?.downlink_body?.list_projects_downlink_body ?? page
  if (!body || !Array.isArray(body.projects)) {
    throw Object.assign(new Error('Doubao project list could not be read'), {
      code: 'project_list_invalid',
    })
  }
  const projects = []
  const seen = new Set()
  for (const raw of body.projects) {
    if (Number(raw?.status) !== 1) continue
    const project = normalizeProject(raw, { device })
    if (!project || seen.has(project.id)) continue
    seen.add(project.id)
    projects.push(project)
  }
  return projects
}

export function projectWorkspaceMatches(
  project,
  workspace,
  deviceId,
  platform = process.platform,
  deviceName = '',
) {
  const key = normalizedWorkspace(workspace, platform)
  if (!key) return false
  const wantedDevice = String(deviceId || '')
  const wantedName = String(deviceName || '').trim().toLowerCase()
  return (project?.folders || []).some(
    (folder) =>
      folder.primary &&
      (String(folder.deviceId || '') === wantedDevice ||
        (wantedName && String(folder.deviceName || '').trim().toLowerCase() === wantedName)) &&
      normalizedWorkspace(folder.path, platform) === key,
  )
}

export function verifyProjectReadback(
  project,
  { id, name, workspace, deviceId, deviceName = '', platform = process.platform } = {},
) {
  const errors = []
  if (id !== undefined && String(project?.id) !== String(id)) errors.push('project id')
  if (name !== undefined && String(project?.name || '') !== String(name)) errors.push('project name')
  if (workspace !== undefined) {
    if (!projectWorkspaceMatches(project, workspace, deviceId, platform, deviceName)) {
      errors.push('primary workspace and device')
    } else if (!(project?.folders || []).some((folder) => folder.primary)) {
      errors.push('primary folder')
    }
  }
  return { ok: errors.length === 0, errors }
}

export function projectDevice(project) {
  const primary =
    project?.primary_folder || (project?.folders || []).find((folder) => folder.primary) || null
  return {
    id: String(primary?.deviceId || project?.device_id || project?.device?.id || ''),
    name: String(primary?.deviceName || project?.device_name || project?.device?.name || ''),
  }
}

function projectError(message, code, status, extra = {}) {
  return new ProviderError(message, status, code, extra)
}

function asInvalidWorkspace(error) {
  return projectError(String(error?.message || error), 'invalid_workspace', 400, {
    retryable: false,
    cause: error,
  })
}

function currentDevice(session) {
  const id = String(session?.clientInfo?.deviceId || '')
  if (!/^[1-9]\d{7,23}$/.test(id)) {
    throw projectError('无法读取当前设备 ID，请重新导入登录态。', 'device_identity_missing', 400, {
      retryable: false,
    })
  }
  const name = String(
    session?.launch?.config?.device_name ||
      session?.launch?.device_name ||
      session?.launch?.device?.name ||
      os.hostname(),
  )
  return { id, name }
}

function imPayload(cmd, key, body) {
  return {
    cmd,
    sequence_id: randomUUID(),
    channel: 2,
    version: '1',
    uplink_body: { [key]: body },
  }
}

async function imRequest(
  session,
  pathname,
  cmd,
  key,
  body,
  {
    signal,
    transportCode = 'project_api_error',
    invalidCode = 'project_api_error',
    statusCode = 'project_api_error',
    retryable = true,
  } = {},
) {
  let response
  try {
    response = await session.request(
      pathname,
      imPayload(cmd, key, body),
      signal,
      {},
      { 'Content-Type': 'application/json; encoding=utf-8' },
    )
  } catch (error) {
    const actionable =
      error instanceof ProviderError &&
      (error.signIn || error.code === 'captcha_required' || error.code === 'rate_limited')
    if (actionable) throw error
    throw projectError(`项目接口请求失败：${String(error?.message || error)}`, transportCode, 502, {
      retryable,
      cause: error,
    })
  }

  let result
  try {
    result = await response.json()
  } catch (error) {
    throw projectError('项目接口返回的不是 JSON。', invalidCode, 502, {
      retryable,
      cause: error,
    })
  }

  if (String(result?.status_code ?? '') !== '0') {
    throw projectError(
      `项目接口返回 ${result?.status_code ?? 'unknown'}：${result?.status_desc ?? ''}`.trim(),
      statusCode,
      502,
      {
        retryable,
        status_code: result?.status_code,
        status_desc: result?.status_desc,
      },
    )
  }
  if (!result.downlink_body) {
    throw projectError('项目接口响应缺少 downlink_body。', invalidCode, 502, { retryable })
  }
  return result.downlink_body
}

export async function listProjects(session, { signal } = {}) {
  await session.ready(signal)
  const device = currentDevice(session)
  const projects = []
  const seen = new Set()
  const cursors = new Set()
  let cursor = ''

  for (let page = 0; page < 100; page++) {
    const downlink = await imRequest(
      session,
      '/im/project/list',
      4605,
      'list_projects_uplink_body',
      {
        limit: 100,
        include_invisible_projects: false,
        sort_type: 1,
        group_conversation_filter_param: { exclude_archive: true },
        ...(cursor ? { cursor } : {}),
      },
      {
        signal,
        transportCode: 'project_list_failed',
        invalidCode: 'project_list_invalid',
        statusCode: 'project_api_error',
        retryable: true,
      },
    )

    const pageData = downlink.list_projects_downlink_body
    if (
      !pageData ||
      !Array.isArray(pageData.projects) ||
      typeof pageData.has_more !== 'boolean'
    ) {
      throw projectError('项目列表结构异常。', 'project_list_invalid', 502, { retryable: true })
    }

    for (const project of normalizeProjectListPage(pageData, { device })) {
      if (seen.has(project.id)) continue
      seen.add(project.id)
      projects.push(project)
    }

    if (!pageData.has_more) return { projects, device }

    const next = pageData.next_cursor
    if (
      next === undefined ||
      next === null ||
      String(next) === '' ||
      String(next) === cursor ||
      cursors.has(String(next))
    ) {
      throw projectError('项目列表分页游标未前进。', 'project_list_invalid', 502, {
        retryable: true,
      })
    }
    cursor = String(next)
    cursors.add(cursor)
  }

  throw projectError('项目列表超过 100 页仍未结束。', 'project_list_incomplete', 502, {
    retryable: false,
  })
}

export async function findProjectsByWorkspace(session, { workspace, signal } = {}) {
  let info
  try {
    info = workspaceInfo(workspace)
  } catch (error) {
    throw asInvalidWorkspace(error)
  }

  const { projects, device } = await listProjects(session, { signal })
  const matches = projects
    .filter((project) =>
      projectWorkspaceMatches(project, info.workspace, device.id, process.platform, device.name),
    )
    .sort((left, right) => String(left.name).localeCompare(String(right.name), 'zh-Hans-CN'))

  return {
    workspace: info.workspace,
    device: { id: device.id, name: device.name },
    projects: matches,
  }
}

export async function createProject(
  session,
  {
    name,
    workspace,
    folderName,
    deviceId,
    deviceName,
    operationId = randomUUID(),
    signal,
  } = {},
) {
  const projectName = String(name || '').trim()
  if (!projectName) {
    throw projectError('项目名不能为空。', 'invalid_project_name', 400, { retryable: false })
  }
  if (projectNameUnits(projectName) > PROJECT_NAME_LIMIT) {
    throw projectError(`项目名不能超过 ${PROJECT_NAME_LIMIT} 个 UI 单位。`, 'invalid_project_name', 400, {
      retryable: false,
    })
  }

  let info
  try {
    info = workspaceInfo(workspace)
  } catch (error) {
    throw asInvalidWorkspace(error)
  }

  await session.ready(signal)
  const device = deviceId
    ? { id: String(deviceId), name: String(deviceName || '') }
    : currentDevice(session)
  if (!/^[1-9]\d{7,23}$/.test(device.id)) {
    throw projectError('无法读取当前设备 ID，请重新导入登录态。', 'device_identity_missing', 400, {
      retryable: false,
    })
  }

  const downlink = await imRequest(
    session,
    '/im/project/create',
    4600,
    'create_project_uplink_body',
    {
      client_request_id: operationId,
      name: projectName,
      instruction: '',
      folders: [
        {
          folder_name: String(folderName || info.name),
          workspace: info.workspace,
          is_primary: true,
          folder_device_id: device.id,
          ...(device.name || deviceName ? { folder_device_name: device.name || deviceName } : {}),
        },
      ],
    },
    {
      signal,
      transportCode: 'project_create_unconfirmed',
      invalidCode: 'project_create_unconfirmed',
      statusCode: 'project_create_unconfirmed',
      retryable: false,
    },
  )

  const project = downlink?.create_project_downlink_body?.project
  const id = String(project?.project_id ?? project?.projectId ?? project?.id ?? '')
  if (!/^[1-9]\d*$/.test(id)) {
    throw projectError('项目创建结果不确定：响应里没有有效的项目 ID。', 'project_create_unconfirmed', 502, {
      retryable: false,
      operation_id: operationId,
    })
  }

  return { id, operation_id: operationId, response_project: project }
}

function withBinding(project, { operation_id, verified = true } = {}) {
  return {
    ...project,
    ...(operation_id ? { operation_id } : {}),
    verified,
  }
}

function findByName(projects, name) {
  return projects.filter((project) => project.name === name)
}

const inFlight = new WeakMap()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function ensureProjectInner(session, args, info) {
  await session.ready(args.signal)
  const wantedId = String(args.projectId || '').trim()
  const wantedName = String(args.projectName || '').trim()
  const createName = String(args.name || args.projectName || '').trim()
  const { projects, device } = await listProjects(session, { signal: args.signal })

  if (wantedId) {
    const found = projects.find((project) => project.id === wantedId)
    if (!found) {
      throw projectError(`项目 ${wantedId} 不存在。`, 'project_not_found', 404, {
        retryable: false,
        project_id: wantedId,
      })
    }
    if (info && !projectWorkspaceMatches(found, info.workspace, device.id, process.platform, device.name)) {
      throw projectError(`项目 ${wantedId} 没有绑定当前设备上的 ${info.workspace}。`, 'project_workspace_mismatch', 409, {
        retryable: false,
        project_id: wantedId,
      })
    }
    return withBinding(found)
  }

  if (wantedName) {
    const matches = findByName(projects, wantedName)
    if (!matches.length) {
      throw projectError(`项目 ${wantedName} 不存在。`, 'project_not_found', 404, {
        retryable: false,
        project_name: wantedName,
      })
    }
    if (matches.length > 1) {
      throw projectError(`有 ${matches.length} 个项目都叫 ${wantedName}，请传 projectId。`, 'project_ambiguous', 409, {
        retryable: false,
        project_ids: matches.map((project) => project.id),
      })
    }
    if (info && !projectWorkspaceMatches(matches[0], info.workspace, device.id, process.platform, device.name)) {
      throw projectError(`项目 ${wantedName} 没有绑定当前设备上的 ${info.workspace}。`, 'project_workspace_mismatch', 409, {
        retryable: false,
        project_id: matches[0].id,
      })
    }
    return withBinding(matches[0])
  }

  if (info) {
    const matches = projects.filter((project) =>
      projectWorkspaceMatches(project, info.workspace, device.id, process.platform, device.name),
    )
    if (matches.length > 1) {
      throw projectError(
        `工作区 ${info.workspace} 匹配到 ${matches.length} 个项目，请传 projectId。`,
        'project_ambiguous',
        409,
        { retryable: false, project_ids: matches.map((project) => project.id) },
      )
    }
    if (matches.length === 1) return withBinding(matches[0])

    const newName = stableProjectName(info.workspace, {
      name: createName,
      existingNames: projects.map((project) => project.name),
    })
    const operationId = randomUUID()
    const created = await createProject(session, {
      name: newName,
      workspace: info.workspace,
      deviceId: device.id,
      deviceName: device.name,
      operationId,
      signal: args.signal,
    })

    let confirmed = (await listProjects(session, { signal: args.signal })).projects.find(
      (project) => project.id === created.id,
    )
    if (!confirmed) {
      const waitFor = typeof args.sleep === 'function' ? args.sleep : sleep
      await waitFor(800)
      confirmed = (await listProjects(session, { signal: args.signal })).projects.find(
        (project) => project.id === created.id,
      )
    }
    if (!confirmed) {
      throw projectError(`项目 ${created.id} 创建后回读不到。`, 'project_readback_failed', 502, {
        retryable: false,
        project_id: created.id,
        operation_id: created.operation_id,
      })
    }

    const verification = verifyProjectReadback(confirmed, {
      id: created.id,
      name: newName,
      workspace: info.workspace,
      deviceId: device.id,
      deviceName: device.name,
    })
    if (!verification.ok) {
      throw projectError(
        `项目 ${created.id} 回读校验失败：${verification.errors.join(', ')}`,
        'project_readback_failed',
        502,
        {
          retryable: false,
          project_id: created.id,
          operation_id: created.operation_id,
          verification_errors: verification.errors,
        },
      )
    }

    return withBinding(confirmed, { operation_id: created.operation_id })
  }

  if (String(args.name || '').trim()) {
    const name = String(args.name).trim()
    const matches = findByName(projects, name)
    if (!matches.length) {
      throw projectError(`项目 ${name} 不存在。`, 'project_not_found', 404, {
        retryable: false,
        project_name: name,
      })
    }
    if (matches.length > 1) {
      throw projectError(`有 ${matches.length} 个项目都叫 ${name}，请传 projectId。`, 'project_ambiguous', 409, {
        retryable: false,
        project_ids: matches.map((project) => project.id),
      })
    }
    return withBinding(matches[0])
  }

  throw projectError('需要 workspace、projectId 或 projectName 之一。', 'invalid_workspace', 400, {
    retryable: false,
  })
}

export async function ensureProject(session, args = {}) {
  if (!args.workspace && !String(args.projectId || args.projectName || args.name || '').trim()) {
    throw projectError('需要 workspace、projectId 或 projectName 之一。', 'invalid_workspace', 400, {
      retryable: false,
    })
  }

  let info = null
  if (args.workspace) {
    try {
      info = workspaceInfo(args.workspace)
    } catch (error) {
      throw asInvalidWorkspace(error)
    }
  }

  const lookupOnly = Boolean(String(args.projectId || args.projectName || '').trim())
  if (!info || lookupOnly) return ensureProjectInner(session, args, info)

  const deviceId = String(session?.clientInfo?.deviceId || '')
  const key = `${deviceId}|${info.key}`
  let pending = inFlight.get(session)
  if (!pending) {
    pending = new Map()
    inFlight.set(session, pending)
  }
  if (pending.has(key)) return pending.get(key)

  const promise = ensureProjectInner(session, args, info).finally(() => pending.delete(key))
  pending.set(key, promise)
  return promise
}
