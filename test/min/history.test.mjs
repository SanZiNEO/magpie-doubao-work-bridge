import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import {
  DEFAULT_MODEL,
  defaultEffortFor,
  fallbackCatalog,
  isDefaultModelId,
  resolveTaskModel,
} from "../../src/body.mjs"
import {
  listConversations,
  listModels,
  readConversationTurns,
  resetConversationCache,
  sendMessage,
} from "../../src/conversations.mjs"

const DEVICE_ID = "4069772062631516"
const DEVICE_NAME = "TEST-PC"
const PROJECT_ID = "38437231171754242"
const OTHER_PROJECT_ID = "38437231171754243"
const CONVERSATION_ID = "38456297248598018"
const MESSAGE_ID = "63005835314197506"
const WORKSPACE = process.cwd()
const OTHER_WORKSPACE = path.join(WORKSPACE, "..", "other-workspace")

test("model helpers compare aliases and explain unavailable model ids", () => {
  assert.equal(isDefaultModelId("doubao-DeepSeek V4.1 Flash"), true)
  assert.equal(isDefaultModelId("kimi-k3"), false)
  assert.equal(defaultEffortFor(DEFAULT_MODEL, { max: 7, medium: 4 }, "medium"), "max")
  assert.equal(defaultEffortFor("kimi-k3", { max: 7, medium: 4 }, "medium"), "medium")
  assert.equal(defaultEffortFor(DEFAULT_MODEL, { high: 5 }, "medium"), "medium")

  assert.throws(
    () => resolveTaskModel(fallbackCatalog(), "missing-model"),
    (error) => {
      assert.equal(error.code, "model_not_found")
      assert.match(error.message, /deepseek-v4\.1-flash/)
      assert.ok(error.available_models.length <= 20)
      return true
    },
  )
})

function jsonResponse(payload) {
  return {
    ok: true,
    async json() {
      return payload
    },
  }
}

function sseResponse(events) {
  const encoder = new TextEncoder()
  const text = events
    .map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("")
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  }), { headers: { "content-type": "text/event-stream" } })
}

function ackEvents(localConversationId) {
  return [{
    event: "SSE_ACK",
    data: {
      ack_client_meta: {
        conversation_id: CONVERSATION_ID,
        local_conversation_id: localConversationId,
      },
      query_list: [{ question_id: MESSAGE_ID }],
    },
  }]
}

function chainResponse(messages, hasMore) {
  return jsonResponse({
    status_code: 0,
    downlink_body: {
      pull_singe_chain_downlink_body: { messages, has_more: hasMore },
    },
  })
}

function historyMessage(index, {
  role = index % 2 === 1 ? "user" : "assistant",
  id = `m${index}`,
  texts = [`M${index}`],
  contentStatus,
  ext,
} = {}) {
  return {
    message_id: id,
    conversation_id: CONVERSATION_ID,
    user_type: role === "user" ? 1 : 2,
    index_in_conv: String(index),
    update_time: String(1795590000 + Number(index)),
    ...(contentStatus === undefined ? {} : { content_status: contentStatus }),
    ...(ext === undefined ? {} : { ext }),
    content_blocks_v2: texts.map((text, blockIndex) => ({
      block_id: `${id}-b${blockIndex}`,
      block_type: 10000,
      parent_id: "",
      content: { text_block: { text } },
    })),
  }
}

function recentConversation(id, projectId, title, text) {
  return {
    conversation_id: id,
    name: title,
    project_reference: projectId ? { project_id: projectId } : undefined,
    conv_extra: projectId ? { project_id: projectId } : {},
    update_time: "1795590394",
    create_time: "1795589816",
    messages: [{
      message_id: `${id}-last`,
      conversation_id: id,
      user_type: 2,
      index_in_conv: "7",
      update_time: "1795590394",
      content_blocks_v2: [{
        block_id: `${id}-text`,
        block_type: 10000,
        parent_id: "",
        content: { text_block: { text } },
      }],
    }],
  }
}

function projectListPayload(workspace = WORKSPACE, projectId = PROJECT_ID) {
  return {
    status_code: 0,
    downlink_body: {
      list_projects_downlink_body: {
        has_more: false,
        projects: [{
          id: projectId,
          name: path.basename(workspace),
          status: 1,
          folders: [{
            folder_name: path.basename(workspace),
            workspace,
            is_primary: true,
            folder_device_id: DEVICE_ID,
            folder_device_name: DEVICE_NAME,
          }],
        }],
      },
    },
  }
}

function conversationInfoPayload(projectId = PROJECT_ID) {
  return {
    status_code: 0,
    downlink_body: {
      batch_get_conv_info_downlink_body: {
        conversation_info_list: [{
          conversation_id: CONVERSATION_ID,
          name: "会话标题",
          project_reference: projectId ? { project_id: projectId } : undefined,
          conv_extra: projectId ? { project_id: projectId } : {},
        }],
      },
    },
  }
}

function fakeSession({
  history = null,
  im = {},
  chat = null,
  models = undefined,
} = {}) {
  const calls = {
    requests: [],
    chatBodies: [],
    modelCalls: [],
  }
  return {
    uid: "test-user",
    bot: "7338286299411103781",
    clientInfo: { deviceId: DEVICE_ID },
    launch: { config: { device_name: DEVICE_NAME } },
    calls,
    async ready() {},
    async models(...args) {
      calls.modelCalls.push(args)
      if (typeof models === "function") return models(...args)
      return models
    },
    async request(pathname, body, signal, params, headers) {
      calls.requests.push({ pathname, body, signal, params, headers })
      if (pathname === "/chat/completion") {
        calls.chatBodies.push(body)
        if (typeof chat === "function") return chat({ body, signal, params, headers })
        if (chat) return chat
        throw new Error("unexpected chat completion")
      }
      if (pathname === "/im/chain/single") {
        if (typeof history === "function") return history({ body, calls })
        if (history) return history
        throw new Error("unexpected history request")
      }
      const handler = im[pathname]
      if (typeof handler === "function") return handler({ body, signal, calls })
      if (handler) return handler
      throw new Error(`unexpected request ${pathname}`)
    },
  }
}

test("readConversationTurns requests the first page exactly and pages older by anchor", async () => {
  resetConversationCache()
  const firstIndexes = [55, 51, 60, 53, 57, 59, 52, 56, 54, 58]
  const secondIndexes = []
  for (let index = 50; index >= 1; index--) secondIndexes.push(index)
  let call = 0
  const session = fakeSession({
    history: () => {
      call += 1
      if (call === 1) {
        return chainResponse(firstIndexes.map((index) => historyMessage(index)), true)
      }
      return chainResponse([
        ...secondIndexes.map((index) => historyMessage(index)),
        historyMessage(51),
      ], false)
    },
  })

  const result = await readConversationTurns(session, CONVERSATION_ID)

  const [first, second] = session.calls.requests
  const { sequence_id: sequenceId, ...firstEnvelope } = first.body
  assert.match(sequenceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.deepEqual(firstEnvelope, {
    cmd: 3100,
    channel: 2,
    version: "1",
    uplink_body: {
      "pull_singe_chain_uplink_body": {
        conversation_id: CONVERSATION_ID,
        anchor_index: 0,
        conversation_type: 3,
        direction: 3,
        limit: 50,
        ext: {},
        filter: { index_list: [] },
        evaluate_ab_params: "",
        evaluate_common_params: "",
      },
    },
  })
  assert.equal(second.body.uplink_body["pull_singe_chain_uplink_body"].direction, 1)
  assert.equal(second.body.uplink_body["pull_singe_chain_uplink_body"].anchor_index, 51)
  assert.equal(result.messageCount, 60)
  assert.equal(result.complete, true)
  assert.equal(result.oldestIndex, "1")
  assert.equal(result.newestIndex, "60")
  assert.deepEqual(
    result.turns.map((turn) => turn.message.text),
    Array.from({ length: 30 }, (_, index) => `M${index * 2 + 1}`),
  )
})

test("readConversationTurns starts turns on user messages and keeps assistant replies together", async () => {
  resetConversationCache()
  const session = fakeSession({
    history: () => chainResponse([
      historyMessage(6, { role: "assistant", contentStatus: 500 }),
      historyMessage(2, { role: "user", texts: ["Q1"] }),
      historyMessage(1, { role: "assistant", texts: ["PRELUDE"] }),
      historyMessage(5, { role: "user", texts: ["Q2"] }),
      historyMessage(3, { role: "assistant", texts: ["A1"], contentStatus: 101 }),
      historyMessage(4, { role: "assistant", texts: ["A2"], ext: { is_finish: "1" } }),
    ], false),
  })

  const result = await readConversationTurns(session, CONVERSATION_ID)

  assert.equal(result.messageCount, 6)
  assert.deepEqual(result.turns.map((turn) => turn.turn), [1, 2])
  assert.deepEqual(result.turns.map((turn) => turn.message.text), ["Q1", "Q2"])
  assert.deepEqual(result.turns[0].replies.map((reply) => reply.text), ["A1", "A2"])
  assert.equal(result.turns[0].status, "completed")
  assert.equal(result.turns[1].status, "failed")
  assert.deepEqual(
    Object.keys(result.turns[0]).sort(),
    ["message", "replies", "status", "turn"],
  )
  assert.deepEqual(
    Object.keys(result.turns[0].message).sort(),
    ["at", "message_id", "role", "steps", "text"],
  )
})

test("readConversationTurns deduplicates messages without ids by conversation and index", async () => {
  resetConversationCache()
  const first = historyMessage(1, { role: "user", texts: ["Q1"] })
  const duplicate = historyMessage(1, { role: "user", texts: ["Q1"] })
  delete first.message_id
  delete duplicate.message_id
  const session = fakeSession({
    history: () => chainResponse([
      first,
      duplicate,
      historyMessage(2, { role: "assistant", texts: ["A1"], ext: { is_finish: "1" } }),
    ], false),
  })

  const result = await readConversationTurns(session, CONVERSATION_ID)

  assert.equal(result.messageCount, 2)
  assert.equal(result.turns.length, 1)
  assert.equal(result.turns[0].message.text, "Q1")
})

test("readConversationTurns joins every top-level body block", async () => {
  resetConversationCache()
  const assistant = historyMessage(2, { role: "assistant", texts: ["第一段", "第二段"] })
  assistant.content_blocks_v2.push({
    block_id: "thinking",
    block_type: 10040,
    parent_id: "",
    content: { thinking_block: { text: "SECRET_THINKING" } },
  })
  assistant.content_blocks_v2.push({
    block_id: "child",
    block_type: 10000,
    parent_id: `${assistant.message_id}-b0`,
    content: { text_block: { text: "SECRET_CHILD" } },
  })
  const session = fakeSession({
    history: () => chainResponse([
      historyMessage(1, { role: "user", texts: ["问题"] }),
      assistant,
    ], false),
  })

  const result = await readConversationTurns(session, CONVERSATION_ID)
  const reply = result.turns[0].replies[0]

  assert.equal(reply.text, "第一段\n\n第二段")
  assert.equal(JSON.stringify(result).includes("SECRET_THINKING"), false)
  assert.equal(JSON.stringify(result).includes("SECRET_CHILD"), false)
})

test("readConversationTurns reads history beyond one hundred messages", async () => {
  resetConversationCache()
  const session = fakeSession({
    history: ({ body }) => {
      const payload = Object.values(body.uplink_body)[0]
      if (payload.direction === 3) {
        const messages = []
        for (let index = 131; index <= 180; index++) messages.push(historyMessage(index))
        return chainResponse(messages, true)
      }
      const anchor = Number(payload.anchor_index)
      const start = Math.max(1, anchor - 50)
      const messages = []
      for (let index = anchor - 1; index >= start; index--) messages.push(historyMessage(index))
      return chainResponse(messages, start > 1)
    },
  })

  const result = await readConversationTurns(session, CONVERSATION_ID)

  assert.equal(session.calls.requests.length, 4)
  assert.equal(result.messageCount, 180)
  assert.equal(result.oldestIndex, "1")
  assert.equal(result.newestIndex, "180")
  assert.equal(result.complete, true)
  assert.equal(result.turns.length, 90)
  assert.equal(result.turns[0].message.text, "M1")
  assert.equal(result.turns.at(-1).message.text, "M179")
})

test("readConversationTurns fails with history_too_long after one hundred pages", async () => {
  resetConversationCache()
  const session = fakeSession({
    history: ({ body }) => {
      const payload = Object.values(body.uplink_body)[0]
      if (payload.direction === 3) return chainResponse([historyMessage(6000)], true)
      return chainResponse([historyMessage(Number(payload.anchor_index) - 1)], true)
    },
  })

  await assert.rejects(
    readConversationTurns(session, CONVERSATION_ID),
    (error) => {
      assert.equal(error.code, "history_too_long")
      return true
    },
  )
  assert.equal(session.calls.requests.length, 100)
})

test("readConversationTurns keeps paging when a full page omits has_more", async () => {
  resetConversationCache()
  const session = fakeSession({
    history: ({ body }) => {
      const payload = Object.values(body.uplink_body)[0]
      if (payload.direction === 3) {
        return chainResponse(
          Array.from({ length: 50 }, (_, index) => historyMessage(51 + index)),
          undefined,
        )
      }
      return chainResponse(
        Array.from({ length: 50 }, (_, index) => historyMessage(1 + index)),
        false,
      )
    },
  })

  const result = await readConversationTurns(session, CONVERSATION_ID)
  assert.equal(result.messageCount, 100)
  assert.equal(result.complete, true)
  assert.equal(result.oldestIndex, "1")
  assert.equal(result.newestIndex, "100")
})

test("readConversationTurns rejects a history that cannot reach the first page", async () => {
  resetConversationCache()
  const session = fakeSession({
    history: () => chainResponse([historyMessage(5)], true),
  })

  await assert.rejects(
    readConversationTurns(session, CONVERSATION_ID),
    (error) => {
      assert.equal(error.code, "history_incomplete")
      return true
    },
  )
})

test("readConversationTurns refreshes the latest page and reuses the remaining cache", async () => {
  resetConversationCache()
  const messages = [
    historyMessage(1, { role: "user", texts: ["Q1"] }),
    historyMessage(2, { role: "assistant", texts: ["A1"], contentStatus: 101 }),
    historyMessage(3, { role: "user", texts: ["Q2"] }),
  ]
  const session = fakeSession({
    history: () => chainResponse([...messages].reverse(), false),
  })

  const first = await readConversationTurns(session, CONVERSATION_ID)
  assert.equal(first.turns.length, 2)
  assert.equal(first.turns[0].status, "running")
  assert.equal(session.calls.requests.length, 1)

  messages[1].content_status = undefined
  messages[1].ext = { is_finish: "1" }
  messages[1].content_blocks_v2[0].content.text_block.text = "A1 完成"
  messages.push(historyMessage(4, {
    role: "assistant",
    texts: ["A2"],
    ext: { is_finish: "1" },
  }))
  const second = await readConversationTurns(session, CONVERSATION_ID)

  assert.equal(session.calls.requests.length, 2)
  const lastRequest = session.calls.requests.at(-1).body
  assert.equal(lastRequest.uplink_body["pull_singe_chain_uplink_body"].direction, 3)
  assert.equal(lastRequest.uplink_body["pull_singe_chain_uplink_body"].anchor_index, 0)
  assert.equal(second.turns.length, 2)
  assert.equal(second.turns[0].status, "completed")
  assert.deepEqual(second.turns[0].replies.map((reply) => reply.text), ["A1 完成"])
  assert.deepEqual(second.turns[1].replies.map((reply) => reply.text), ["A2"])
  assert.equal(second.turns[1].status, "completed")
})

test("listModels returns safe fields, defaults the preferred model to max and sorts by rate", async () => {
  const catalog = new Map([
    ["doubao-auto", {
      id: "doubao-auto",
      name: "自动",
      key: "9",
      levels: { low: 3, auto: 8, high: 5 },
      defaultEffort: "auto",
      context: 256000,
      rate: 0,
      free: true,
      rateText: "小额免费",
      extraParams: { secret: true },
    }],
    ["doubao-deepseek-v4.1-flash", {
      id: "doubao-deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      key: "secret-key",
      levels: { low: 3, medium: 4, high: 5, xhigh: 6, max: 7 },
      defaultEffort: "medium",
      context: 300000,
      rate: 0.01,
      rateText: "限时优惠 0.01x",
      extraParams: { total_window_size: "300000" },
    }],
    ["doubao-glm-5.3-flash", {
      id: "doubao-glm-5.3-flash",
      name: "GLM 5.3 Flash",
      key: "another-key",
      levels: { low: 3, high: 5, max: 7 },
      defaultEffort: "high",
      context: 300000,
      rate: 0.08,
      rateText: "0.08x",
      extraParams: {},
    }],
  ])
  const session = fakeSession({ models: catalog })

  const models = await listModels(session, { refresh: true })

  assert.deepEqual(models.map((model) => model.id), [
    "deepseek-v4.1-flash",
    "auto",
    "glm-5.3-flash",
  ])
  assert.deepEqual(models[0], {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    default_effort: "max",
    context: 300000,
    recommended: true,
    free: false,
    rate_text: "限时优惠 0.01x",
    rate: 0.01,
  })
  assert.deepEqual(
    Object.keys(models[0]).sort(),
    ["context", "default_effort", "efforts", "free", "id", "name", "rate", "rate_text", "recommended"],
  )
  assert.equal(JSON.stringify(models).includes("secret-key"), false)
  assert.equal(JSON.stringify(models).includes("extraParams"), false)
  assert.equal(session.calls.modelCalls[0][1], true)

  const empty = fakeSession({ models: new Map() })
  await assert.rejects(
    listModels(empty),
    (error) => {
      assert.equal(error.code, "model_catalog_unavailable")
      return true
    },
  )
})

test("sendMessage defaults the preferred model to max unless effort is specified", async () => {
  const session = fakeSession({
    im: {
      "/im/project/list": () => jsonResponse(projectListPayload()),
    },
    chat: ({ body }) => sseResponse(ackEvents(body.client_meta.local_conversation_id)),
  })

  await sendMessage(session, {
    workspace: WORKSPACE,
    message: "默认强度",
  })
  const defaultBody = session.calls.chatBodies[0]
  assert.equal(defaultBody.option.conversation_init_ext.reasoning_effort, "7")
  assert.equal(defaultBody.option.model_config.reasoning_effort, 7)
  assert.equal(defaultBody.option.aggregate_params.reasoning_effort, "7")

  await sendMessage(session, {
    workspace: WORKSPACE,
    message: "指定强度",
    effort: "high",
  })
  const explicitBody = session.calls.chatBodies[1]
  assert.equal(explicitBody.option.conversation_init_ext.reasoning_effort, "5")
  assert.equal(explicitBody.option.model_config.reasoning_effort, 5)
})

test("sendMessage rejects a new conversation without workspace or project", async () => {
  const session = fakeSession()

  await assert.rejects(
    sendMessage(session, { message: "缺少工作区" }),
    (error) => {
      assert.equal(error.code, "workspace_required")
      return true
    },
  )
  assert.equal(session.calls.requests.length, 0)
  assert.equal(session.calls.chatBodies.length, 0)
})

test("sendMessage validates a continuing conversation project and workspace", async () => {
  const mismatchSession = fakeSession({
    im: {
      "/im/conversation/batch_get": ({ body }) => {
        const payload = body.uplink_body.batch_get_conv_info_uplink_body
        assert.deepEqual(payload.option, { recent_message_count_per_conv: 1 })
        return jsonResponse(conversationInfoPayload())
      },
      "/im/project/list": () => jsonResponse(projectListPayload(OTHER_WORKSPACE)),
    },
  })

  await assert.rejects(
    sendMessage(mismatchSession, {
      conversationId: CONVERSATION_ID,
      workspace: WORKSPACE,
      message: "换工作区",
    }),
    (error) => {
      assert.equal(error.code, "conversation_workspace_mismatch")
      return true
    },
  )
  assert.equal(mismatchSession.calls.chatBodies.length, 0)

  await assert.rejects(
    sendMessage(mismatchSession, {
      conversationId: CONVERSATION_ID,
      projectId: OTHER_PROJECT_ID,
      workspace: WORKSPACE,
      message: "换项目",
    }),
    (error) => {
      assert.equal(error.code, "conversation_project_mismatch")
      return true
    },
  )

  const matchSession = fakeSession({
    im: {
      "/im/conversation/batch_get": () => jsonResponse(conversationInfoPayload()),
      "/im/project/list": () => jsonResponse(projectListPayload()),
    },
    chat: ({ body }) => sseResponse(ackEvents(body.client_meta.local_conversation_id)),
  })
  const receipt = await sendMessage(matchSession, {
    conversationId: CONVERSATION_ID,
    workspace: WORKSPACE,
    message: "继续",
  })

  assert.equal(receipt.status, "sent")
  const sent = matchSession.calls.chatBodies[0]
  assert.equal(sent.client_meta.conversation_id, CONVERSATION_ID)
  assert.equal(sent.option.conversation_init_option.project_id, PROJECT_ID)
  assert.equal(sent.option.general_task_param.runtime_type, 2)
  assert.equal(sent.option.general_task_param.agent_task_param.workspace, WORKSPACE)
})

test("listConversations filters by a project id set and unions projectId", async () => {
  const cells = [
    recentConversation("c1", PROJECT_ID, "A", "A"),
    recentConversation("c2", OTHER_PROJECT_ID, "B", "B"),
    recentConversation("c3", "38437231171754244", "C", "C"),
  ]
  const session = fakeSession({
    im: {
      "/im/chain/recent_conv": () => jsonResponse({
        status_code: 0,
        downlink_body: {
          pull_recent_conv_chain_downlink_body: {
            cells: cells.map((conversation) => ({ conversation })),
            has_more: false,
          },
        },
      }),
    },
  })

  const bySet = await listConversations(session, {
    projectIds: [PROJECT_ID, "38437231171754244"],
    limit: 10,
  })
  assert.deepEqual(bySet.map((conversation) => conversation.conversation_id), ["c1", "c3"])

  const union = await listConversations(session, {
    projectId: OTHER_PROJECT_ID,
    projectIds: [PROJECT_ID],
    limit: 10,
  })
  assert.deepEqual(union.map((conversation) => conversation.conversation_id), ["c1", "c2"])
})
