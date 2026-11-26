import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"

class BridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = "BridgeError"
    this.code = code
    Object.assign(this, extra)
  }
}

export const FALLBACK_BOT = "7338286299411103781"
export const LOCAL_APP_ID = "1044603"
export const PERMISSION_ASK_ON_RISK = 1
export const DEFAULT_MODEL = "deepseek-v4.1-flash"
export const DEFAULT_MODE_ID = "3"
export const DEFAULT_AGENT_MODE = 1

const MAX_PROMPT_CHARS = 100_000
const ID_PREFIX = "doubao-"
const EFFECT_LEVELS = {
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  max: 7,
  auto: 8,
}
const DEFAULT_LEVELS = { low: 3, medium: 4, high: 5, xhigh: 6, max: 7 }

const MODEL_META = Object.freeze({
  auto: {
    upstream: "doubao-auto",
    name: "自动",
    key: "9",
    itemId: 9,
    levels: { low: 3, auto: 8, high: 5 },
    defaultEffort: "auto",
    context: 256_000,
  },
  "doubao-2.1-lite": {
    upstream: "doubao-seed-lite-7b",
    name: "豆包 2.1 Lite",
    key: "seed-lite-7b",
    itemId: 10001,
    levels: { low: 3, medium: 4, high: 5 },
    defaultEffort: "high",
    context: 256_000,
    rate: 0.01,
  },
  "doubao-2.1-pro": {
    upstream: "doubao-pro",
    name: "豆包 2.1 Pro",
    key: "5",
    itemId: 5,
    levels: { low: 3, medium: 4, high: 5 },
    defaultEffort: "high",
    context: 256_000,
    rate: 0.65,
  },
  "deepseek-v4.1-flash": {
    upstream: "doubao-deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    key: "person-deepseek-v4-1-flash-261017",
    itemId: 10001,
    levels: { low: 3, medium: 4, high: 5, xhigh: 6, max: 7 },
    defaultEffort: "medium",
    context: 300_000,
    rate: 0.01,
  },
  "kimi-k3.1-pro": {
    upstream: "doubao-kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    key: "person-kimi-k3-1-pro-261111",
    itemId: 10001,
    levels: { low: 3, medium: 4, high: 5, xhigh: 6, max: 7 },
    defaultEffort: "medium",
    context: 300_000,
    rate: 0.95,
  },
  "kimi-k3.1-pro-fast": {
    upstream: "doubao-kimi-k3.1-pro-fast",
    name: "Kimi K3.1 Pro 高速",
    key: "person-kimi-k3-1-pro-highspeed-261111",
    itemId: 10001,
    levels: { low: 3, medium: 4, high: 5, xhigh: 6, max: 7 },
    defaultEffort: "medium",
    context: 300_000,
    rate: 1.44,
  },
  "kimi-k3": {
    upstream: "doubao-kimi-k3",
    name: "Kimi K3",
    key: "person-kimi-k3-261111",
    itemId: 10001,
    levels: { low: 3, medium: 4, high: 5, xhigh: 6, max: 7 },
    defaultEffort: "medium",
    context: 300_000,
    rate: 1.48,
  },
  "glm-5.3": {
    upstream: "doubao-glm-5.3",
    name: "GLM 5.3",
    key: "person-glm-5-3-261111",
    itemId: 10001,
    levels: { low: 3, high: 5, max: 7 },
    defaultEffort: "high",
    context: 300_000,
    rate: 0.8,
  },
  "glm-5.3-flash": {
    upstream: "doubao-glm-5.3-flash",
    name: "GLM 5.3 Flash",
    key: "person-glm-5-3-flash-261111",
    itemId: 10001,
    levels: { low: 3, high: 5, max: 7 },
    defaultEffort: "high",
    context: 300_000,
    rate: 0.08,
  },
  "deepseek-v4-pro": {
    upstream: "doubao-deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    key: "person-deepseek-v4-pro-ga-260813",
    itemId: 10001,
    levels: { low: 3, medium: 4, high: 5, xhigh: 6, max: 7 },
    defaultEffort: "medium",
    context: 300_000,
    rate: 0.46,
  },
})

function modelCompareKey(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^doubao[-_]/, "")
    .replace(/[._\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
}

export function modelAlias(value) {
  return String(value ?? "").trim().replace(/^doubao[-_]/i, "")
}

export function isDefaultModelId(value) {
  return modelCompareKey(value) === modelCompareKey(DEFAULT_MODEL)
}

export function defaultEffortFor(modelId, levels, fallback) {
  const hasMax =
    levels instanceof Map
      ? levels.has("max")
      : Array.isArray(levels)
        ? levels.includes("max") || levels.includes(7)
        : Boolean(levels && typeof levels === "object" && levels.max !== undefined)
  return isDefaultModelId(modelId) && hasMax ? "max" : fallback
}

function normalizeLevels(source) {
  if (Array.isArray(source)) {
    const levels = {}
    for (const item of source) {
      if (typeof item === "string" && EFFECT_LEVELS[item]) {
        levels[item] = EFFECT_LEVELS[item]
      } else if (Number.isFinite(Number(item))) {
        const name = Object.entries(EFFECT_LEVELS).find(([, level]) => level === Number(item))?.[0]
        if (name) levels[name] = Number(item)
      }
    }
    return Object.keys(levels).length ? levels : { ...DEFAULT_LEVELS }
  }
  if (source && typeof source === "object") {
    const levels = {}
    for (const [name, level] of Object.entries(source)) {
      if (Number.isFinite(Number(level))) levels[name] = Number(level)
    }
    return Object.keys(levels).length ? levels : { ...DEFAULT_LEVELS }
  }
  return { ...DEFAULT_LEVELS }
}

function pickEffort(levels, effort, preferred = "medium") {
  const wanted = String(effort ?? "").trim()
  if (wanted) {
    if (Object.prototype.hasOwnProperty.call(levels, wanted)) {
      return { effort: wanted, level: levels[wanted] }
    }
    const numeric = Number(wanted)
    if (Number.isFinite(numeric)) {
      const name = Object.entries(levels).find(([, level]) => level === numeric)?.[0]
      if (name) return { effort: name, level: numeric }
    }
    throw new BridgeError(
      "invalid_reasoning_effort",
      `模型不支持推理强度 ${wanted}（可选：${Object.keys(levels).join(" / ")}）。`,
      { retryable: false, efforts: Object.keys(levels) },
    )
  }
  const fallback = levels[preferred] !== undefined
    ? preferred
    : Object.keys(levels)[0] || "medium"
  return {
    effort: fallback,
    level: levels[fallback] ?? DEFAULT_LEVELS.medium,
  }
}

function catalogRecords(catalog) {
  if (catalog instanceof Map) {
    return [...catalog.entries()].map(([id, entry]) => ({ catalogId: String(id), entry: entry || {} }))
  }
  if (Array.isArray(catalog)) {
    return catalog.map((entry, index) => ({
      catalogId: String(entry?.id ?? entry?.upstream_id ?? index),
      entry: entry || {},
    }))
  }
  if (catalog && typeof catalog === "object") {
    return Object.entries(catalog).map(([id, entry]) => ({ catalogId: id, entry: entry || {} }))
  }
  return []
}

export function fallbackCatalog() {
  const catalog = new Map()
  for (const [alias, meta] of Object.entries(MODEL_META)) {
    catalog.set(meta.upstream, {
      id: meta.upstream,
      upstream_id: meta.upstream,
      name: meta.name,
      key: meta.key,
      itemId: meta.itemId,
      modeId: DEFAULT_MODE_ID,
      agentMode: DEFAULT_AGENT_MODE,
      levels: meta.levels,
      defaultEffort: meta.defaultEffort,
      context: meta.context,
      rate: meta.rate,
      extraParams: {
        total_window_size: String(meta.context),
        memory_profile: meta.context >= 300_000 ? "300k_230" : "256k",
      },
      alias,
    })
  }
  return catalog
}

function recordMatches(record, key) {
  const entry = record.entry
  return [
    record.catalogId,
    entry.id,
    entry.upstream_id,
    entry.task_model_id,
    entry.alias,
    entry.name,
    entry.label,
  ].some((value) => value !== undefined && value !== null && modelCompareKey(value) === key)
}

function taskModelFromRecord(record, effort) {
  const entry = record.entry
  const upstreamId = String(entry.upstream_id ?? entry.id ?? record.catalogId ?? "")
  const alias = String(entry.alias ?? entry.task_model_id ?? modelAlias(upstreamId))
  const levels = normalizeLevels(entry.levels ?? entry.efforts ?? entry.reasoning_efforts)
  const preferred = String(entry.defaultEffort ?? entry.default_effort ?? "medium")
  const selected = pickEffort(levels, effort, preferred)
  const key = String(entry.key ?? entry.model_item_key ?? "")
  if (!key) {
    throw new BridgeError("invalid_model", `模型 ${alias || upstreamId || "unknown"} 缺少 model_item_key。`, {
      retryable: false,
    })
  }
  const context = Number(entry.context ?? entry.window ?? 0) || 0
  const extraParams = {
    ...(entry.extraParams ?? entry.model_extra_params ?? {}),
  }
  if (context && extraParams.total_window_size === undefined) {
    extraParams.total_window_size = String(context)
  }
  if (context && extraParams.memory_profile === undefined) {
    extraParams.memory_profile = context >= 300_000 ? "300k_230" : "256k"
  }
  return {
    id: alias || upstreamId,
    alias: alias || upstreamId,
    upstream_id: upstreamId,
    name: String(entry.name ?? entry.label ?? alias ?? upstreamId),
    label: String(entry.label ?? entry.name ?? alias ?? upstreamId),
    key,
    itemId: Number(entry.itemId ?? entry.item_id ?? 10001) || 10001,
    modeId: String(entry.modeId ?? entry.mode_id ?? DEFAULT_MODE_ID),
    agentMode: Number(entry.agentMode ?? entry.agent_mode ?? DEFAULT_AGENT_MODE) || DEFAULT_AGENT_MODE,
    level: selected.level,
    effort: selected.effort,
    levels,
    extraParams,
    context,
    rate: entry.rate,
    free: entry.free === true,
    rateText: String(entry.rateText ?? entry.rate_text ?? ""),
  }
}

export function resolveTaskModel(catalog, requested = DEFAULT_MODEL, effort = "") {
  const wanted = String(requested || DEFAULT_MODEL).trim() || DEFAULT_MODEL
  const key = modelCompareKey(wanted)
  let records = catalogRecords(catalog)
  if (!records.length) records = catalogRecords(fallbackCatalog())

  const seen = new Set()
  const matches = []
  for (const record of records) {
    if (!recordMatches(record, key)) continue
    const identity = `${record.catalogId}|${record.entry?.upstream_id ?? record.entry?.id ?? ""}`
    if (seen.has(identity)) continue
    seen.add(identity)
    matches.push(record)
  }

  if (!matches.length) {
    const available = [...new Set(records.map((record) => {
      const entry = record.entry || {}
      const upstream = String(entry.upstream_id ?? entry.id ?? record.catalogId ?? "")
      return String(entry.alias ?? entry.task_model_id ?? modelAlias(upstream) ?? "").trim()
    }).filter(Boolean))].slice(0, 20)
    throw new BridgeError(
      "model_not_found",
      `没有找到模型 ${wanted}${available.length ? `（可用：${available.join("、")}）` : ""}。`,
      {
        retryable: false,
        model: wanted,
        available_models: available,
      },
    )
  }
  if (matches.length > 1) {
    throw new BridgeError("model_ambiguous", `模型 ${wanted} 匹配到 ${matches.length} 个目录条目，无法唯一确定。`, {
      retryable: false,
      model: wanted,
      candidates: matches.map((record) => String(
        record.entry?.upstream_id ?? record.entry?.id ?? record.catalogId ?? "",
      )).filter(Boolean),
    })
  }
  return taskModelFromRecord(matches[0], effort)
}

function pathApiFor(value) {
  const text = String(value ?? "")
  return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith("\\\\") ? path.win32 : path
}

function resolveWorkspace(workspace) {
  const text = String(workspace ?? "").trim()
  if (!text) {
    throw new BridgeError("invalid_workspace", "local runtime requires a workspace directory.", {
      retryable: false,
    })
  }
  const api = pathApiFor(text)
  if (!api.isAbsolute(text)) {
    throw new BridgeError("invalid_workspace", `workspace must be an absolute directory: ${text}`, {
      retryable: false,
    })
  }
  return api.normalize(api.resolve(text))
}

function folderDeviceId(folder) {
  return String(folder?.deviceId ?? folder?.device_id ?? "")
}

export function projectContext(project, deviceId, runtime = "cloud") {
  if (!project?.id) return {}
  const local = runtime !== "cloud"
  const folders = local
    ? (Array.isArray(project.folders) ? project.folders : [])
        .filter((folder) =>
          folderDeviceId(folder) === String(deviceId || "") &&
          String(folder?.path ?? folder?.workspace ?? ""))
        .map((folder) => ({
          folder_name: String(folder?.name ?? folder?.folder_name ?? ""),
          path: String(folder?.path ?? folder?.workspace ?? ""),
          is_primary: folder?.primary === true || folder?.is_primary === true,
        }))
    : []
  return {
    project_id: String(project.id),
    project_name: String(project.name ?? ""),
    folders,
  }
}

function localTaskParam({ workspace, deviceId, deviceName, context, localMessageId }) {
  const resolved = resolveWorkspace(workspace)
  const folderName = pathApiFor(resolved).basename(resolved) || resolved
  const agentTaskParam = {
    runtime_type: 2,
    sandbox_auth_type: PERMISSION_ASK_ON_RISK,
    device_name: String(deviceName || os.hostname()),
    folder_name: folderName,
    local_app_id: LOCAL_APP_ID,
    local_device_id: String(deviceId || ""),
    workspace: resolved,
  }
  return {
    action: 0,
    thread_local_message_id: [localMessageId],
    client_option: {
      enable_sandbox: true,
      os: process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "Mac" : "Linux",
      shared_folder_path: [resolved],
      agent_workspace: {
        agent_workspace: resolved,
        local_skill_paths: [],
      },
      client_env_id: "",
      sandbox_id: `route-${randomUUID()}`,
      workspace: resolved,
      sandbox_auth_type: PERMISSION_ASK_ON_RISK,
    },
    runtime_type: 2,
    agent_task_param: agentTaskParam,
    agent_task_param_change: {
      runtime_changed: false,
      device_changed: false,
      sandbox_auth_type_changed: false,
    },
    need_modify_conversation: false,
    task_input_json: JSON.stringify({
      agents_md: { files: [], state: 2 },
      schema_version: 1,
      home_dir: path.resolve(os.homedir()),
      project_context: context || {},
    }),
  }
}

function cloudTaskParam({ localMessageId, context }) {
  return {
    action: 0,
    thread_local_message_id: [localMessageId],
    runtime_type: 1,
    agent_task_param: { runtime_type: 1 },
    agent_task_param_change: {
      runtime_changed: false,
      device_changed: false,
      sandbox_auth_type_changed: false,
    },
    need_modify_conversation: false,
    task_input_json: JSON.stringify({
      schema_version: 1,
      project_context: context || {},
    }),
  }
}

function nowMs(now) {
  const value = typeof now === "function" ? now() : now
  const number = Number(value instanceof Date ? value.getTime() : value)
  return Number.isFinite(number) ? number : Date.now()
}

export function buildTaskBody({
  prompt,
  model,
  project = null,
  workspace = "",
  deviceId = "",
  deviceName = "",
  runtime = "cloud",
  botId = FALLBACK_BOT,
  conversationId = "",
  localMessageId = randomUUID(),
  localConversationId = `local_${randomUUID().replaceAll("-", "")}`,
  now = Date.now,
} = {}) {
  const text = String(prompt ?? "")
  if (!text.trim()) {
    throw new BridgeError("invalid_prompt", "任务书不能为空。", { retryable: false })
  }
  if ([...text].length > MAX_PROMPT_CHARS) {
    throw new BridgeError("prompt_too_large", `任务书不能超过 ${MAX_PROMPT_CHARS} 个字符。`, {
      retryable: false,
    })
  }
  if (!model || typeof model !== "object" || !model.key) {
    throw new BridgeError("invalid_model", "发送前必须先解析模型。", { retryable: false })
  }

  const local = runtime !== "cloud"
  const runtimeName = local ? "local" : "cloud"
  const resolvedWorkspace = local ? resolveWorkspace(workspace) : ""
  if (local && !String(deviceId || "")) {
    throw new BridgeError("device_identity_missing", "local runtime requires the current device id.", {
      retryable: false,
    })
  }

  const context = projectContext(project, deviceId, runtimeName)
  const generalTaskParam = local
    ? localTaskParam({
        workspace: resolvedWorkspace,
        deviceId,
        deviceName,
        context,
        localMessageId,
      })
    : cloudTaskParam({ localMessageId, context })
  const conversationInitOption = {
    need_ack_conversation: true,
    ...(project?.id ? { project_id: String(project.id) } : {}),
  }
  const createTime = nowMs(now)
  const body = {
    client_meta: {
      local_conversation_id: localConversationId,
      conversation_id: conversationId || "",
      bot_id: String(botId || FALLBACK_BOT),
      last_section_id: "",
      last_message_index: 0,
    },
    messages: [{
      local_message_id: localMessageId,
      content_block: [{
        block_type: 10000,
        content: {
          text_block: {
            text,
          },
        },
        block_id: randomUUID(),
        parent_id: "",
        meta_info: [],
        extra_info: {},
        append_fields: [],
      }],
      message_status: 0,
    }],
    option: {
      create_time_ms: createTime,
      agent_mode: Number(model.agentMode),
      need_deep_think: model.itemId,
      unique_key: randomUUID(),
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(createTime / 1000),
        append_sse_event_scene: 0,
      },
      need_create_conversation: !conversationId,
      is_old_user: true,
      message_from: 0,
      sse_recv_event_options: {
        support_chunk_delta: true,
      },
      general_task_param: generalTaskParam,
      conversation_mode: 2,
      conversation_init_option: conversationInitOption,
      conversation_init_ext: {
        mode_id: String(model.modeId),
        model_item_key: model.key,
        reasoning_effort: String(model.level),
        ...(local ? { agent_task_param: JSON.stringify(generalTaskParam.agent_task_param) } : {}),
      },
      model_config: {
        model_item_key: model.key,
        model_extra_params: model.extraParams ?? {},
        reasoning_effort: Number(model.level),
      },
      aggregate_params: {
        conversation_mode: "2",
        mode_id: String(model.modeId),
        model_item_key: model.key,
        agent_mode: String(model.agentMode),
        reasoning_effort: String(model.level),
        provider_id: String(model.extraParams?.provider_id ?? ""),
      },
      support_lazy_fetch_stream: false,
      send_message_scene: "",
      scene_type: 0,
      collect_id: "",
      is_audio: false,
      answer_with_suggest: false,
      tts_switch: false,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      disable_sse_cache: false,
      select_text_action: "",
      start_seq: 0,
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: "",
      is_ai_playground: false,
      related_deleted_message_ids: {},
      connector_info_list: [],
    },
    chat_ability: {},
    user_context: [],
    ext: {
      general_task_param: JSON.stringify(generalTaskParam),
      use_deep_think: String(model.itemId),
      agent_mode: String(model.agentMode),
      sub_conv_firstmet_type: "1",
      collection_id: "",
      is_finish: "1",
      conversation_init_option: JSON.stringify(conversationInitOption),
      commerce_credit_config_enable: "0",
    },
  }

  return {
    body,
    localMessageId,
    localConversationId,
    generalTaskParam,
    conversationInitOption,
  }
}

export default {
  FALLBACK_BOT,
  LOCAL_APP_ID,
  PERMISSION_ASK_ON_RISK,
  DEFAULT_MODEL,
  buildTaskBody,
  defaultEffortFor,
  fallbackCatalog,
  isDefaultModelId,
  modelAlias,
  projectContext,
  resolveTaskModel,
}
