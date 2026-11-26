import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import {
  latestAssistantMessage,
  listConversations,
  readConversation,
  sendMessage,
} from "../../src/conversations.mjs"

const DEVICE_ID = "4069772062631516"
const DEVICE_NAME = "TEST-PC"
const PROJECT_ID = "38437231171754242"
const CONVERSATION_ID = "38456297248598018"
const OTHER_CONVERSATION_ID = "38456297248598019"
const MESSAGE_ID = "63005835314197506"
const WORKSPACE = process.cwd()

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

function fakeSession({
  im = {},
  chat = null,
  models = null,
  clientInfo = { deviceId: DEVICE_ID },
} = {}) {
  const calls = {
    paths: [],
    requests: [],
    headers: [],
    chatBodies: [],
  }
  return {
    uid: "test-user",
    bot: "7338286299411103781",
    clientInfo,
    launch: { config: { device_name: DEVICE_NAME } },
    calls,
    async ready() {},
    async models() {
      return models
    },
    async request(pathname, body, signal, params, headers) {
      calls.paths.push(pathname)
      calls.requests.push({ pathname, body, params, signal })
      calls.headers.push(headers)
      if (pathname === "/chat/completion") {
        calls.chatBodies.push(body)
        if (typeof chat === "function") return chat({ body, signal, params, headers })
        if (chat) return chat
        throw new Error("unexpected chat completion")
      }
      const handler = im[pathname]
      if (typeof handler === "function") {
        return handler({ pathname, body, signal, params, headers })
      }
      if (handler) return handler
      throw new Error(`unexpected request ${pathname}`)
    },
  }
}

function recentConversation({
  id = CONVERSATION_ID,
  title = "会话标题",
  projectId = PROJECT_ID,
  text = "APPEND_OK",
  updateTime = "1795590394",
} = {}) {
  return {
    conversation_id: id,
    name: title,
    project_reference: projectId ? { project_id: projectId } : undefined,
    conv_extra: projectId ? { project_id: projectId } : {},
    update_time: updateTime,
    create_time: "1795589816",
    messages: [{
      message_id: `${id}-last`,
      conversation_id: id,
      user_type: 2,
      index_in_conv: "7",
      update_time: updateTime,
      content_blocks_v2: [{
        block_id: `${id}-text`,
        block_type: 10000,
        parent_id: "",
        content: { text_block: { text } },
      }],
    }],
  }
}

test("listConversations summarizes recent_conv and filters by project", async () => {
  const session = fakeSession({
    im: {
      "/im/chain/recent_conv": ({ body }) => {
        assert.equal(body.cmd, 3200)
        assert.equal(body.uplink_body.pull_recent_conv_chain_uplink_body.message_count_per_conv, 1)
        return jsonResponse({
          status_code: 0,
          downlink_body: {
            pull_recent_conv_chain_downlink_body: {
              user_id: "test-user",
              has_more: false,
              next_conv_version: "1795590394",
              cells: [
                { conversation: recentConversation() },
                {
                  conversation: recentConversation({
                    id: OTHER_CONVERSATION_ID,
                    title: "另一个项目",
                    projectId: "38437231171754243",
                    text: "OTHER",
                  }),
                },
              ],
            },
          },
        })
      },
    },
  })

  const conversations = await listConversations(session, { projectId: PROJECT_ID, limit: 10 })

  assert.deepEqual(conversations, [{
    conversation_id: CONVERSATION_ID,
    title: "会话标题",
    project_id: PROJECT_ID,
    updated_at: new Date(1795590394 * 1000).toISOString(),
    last_message: {
      role: "assistant",
      text: "APPEND_OK",
      at: new Date(1795590394 * 1000).toISOString(),
    },
  }])
  assert.deepEqual(Object.keys(conversations[0]).sort(), [
    "conversation_id",
    "last_message",
    "project_id",
    "title",
    "updated_at",
  ])
  assert.deepEqual(Object.keys(conversations[0].last_message).sort(), ["at", "role", "text"])
  assert.equal(session.calls.paths.length, 1)
})

test("readConversation handles content strings, empty block arrays and non-body steps", async () => {
  const payload = {
    status_code: 0,
    downlink_body: {
      batch_get_conv_info_downlink_body: {
        conversation_info_list: [{
          conversation_id: CONVERSATION_ID,
          messages: [
            {
              message_id: "63000000000000003",
              conversation_id: CONVERSATION_ID,
              user_type: 2,
              index_in_conv: "3",
              update_time: "1795590400",
              content_status: 0,
              ext: { is_finish: "1" },
              content_blocks_v2: [
                {
                  block_id: "thinking",
                  block_type: 10040,
                  parent_id: "",
                  content: { thinking_block: { text: "SECRET_THINKING" } },
                },
                {
                  block_id: "thinking-child",
                  block_type: 10000,
                  parent_id: "thinking",
                  content: { text_block: { text: "SECRET_CHILD" } },
                },
                {
                  block_id: "text-middle",
                  block_type: 10000,
                  parent_id: "",
                  content: { text_block: { text: "中间正文" } },
                },
                {
                  block_id: "text-final",
                  block_type: 10000,
                  parent_id: "",
                  content: { text_block: { text: "最终正文" } },
                },
                {
                  block_id: "tool",
                  block_type: 10024,
                  parent_id: "",
                  content: { generic_tool_block: { title: "读取文件", text: "FINAL_OK" } },
                },
                {
                  block_id: "file",
                  block_type: 10019,
                  parent_id: "",
                  content: { file_operation_block: { title: "写文件", path: "a.txt" } },
                },
                {
                  block_id: "link",
                  block_type: 10006,
                  parent_id: "",
                  content: { link_reader_block: { title: "参考链接", url: "https://example.com" } },
                },
                {
                  block_id: "step",
                  block_type: 10091,
                  parent_id: "",
                  content: { elapsed_block: { title: "执行步骤", text: "3 秒" } },
                },
                {
                  block_id: "task",
                  block_type: 10024,
                  parent_id: "",
                  content: { complex_task_block: { title: "子任务 A" } },
                },
                {
                  block_id: "ask",
                  block_type: 10024,
                  parent_id: "",
                  content: { interaction_ask_block: { questions: [{ content: "选哪个？" }] } },
                },
                {
                  block_id: "quick",
                  block_type: 10024,
                  parent_id: "",
                  content: { quick_reply_block: { title: "确认继续" } },
                },
              ],
            },
            {
              message_id: "63000000000000001",
              conversation_id: CONVERSATION_ID,
              user_type: 1,
              index_in_conv: "1",
              update_time: "1795590380",
              content_blocks_v2: [],
              content: JSON.stringify({ text: "请做" }),
            },
            {
              message_id: "63000000000000002",
              conversation_id: CONVERSATION_ID,
              user_type: 2,
              index_in_conv: "2",
              update_time: "1795590390",
              content_blocks_v2: [],
              content: JSON.stringify({ text: "旧正文" }),
              ext: { is_finish: "1" },
            },
          ],
        }],
      },
    },
  }
  const session = fakeSession({
    im: {
      "/im/conversation/batch_get": ({ body }) => {
        assert.equal(body.cmd, 1111)
        assert.deepEqual(
          body.uplink_body.batch_get_conv_info_uplink_body.option,
          { recent_message_count_per_conv: 100 },
        )
        return jsonResponse(payload)
      },
    },
  })

  const result = await readConversation(session, CONVERSATION_ID)
  const messages = result.messages

  assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "assistant"])
  assert.equal(messages[0].text, "请做")
  assert.equal(messages[1].text, "旧正文")
  assert.equal(messages[2].text, "中间正文\n\n最终正文")
  assert.deepEqual(messages[2].steps.map((step) => step.kind), [
    "tool",
    "file",
    "link",
    "step",
    "task",
    "interaction",
    "quick_reply",
  ])
  assert.equal(messages[2].steps[0].title, "读取文件")
  assert.equal(messages[2].steps[0].text, "FINAL_OK")
  assert.equal(messages[2].steps[5].text, "选哪个？")
  assert.equal(JSON.stringify(messages).includes("SECRET_THINKING"), false)
  assert.equal(JSON.stringify(messages).includes("SECRET_CHILD"), false)
  assert.deepEqual(Object.keys(messages[2]).sort(), ["at", "message_id", "role", "steps", "text"])
  assert.equal(messages[2].at, new Date(1795590400 * 1000).toISOString())
})

test("latestAssistantMessage derives status and hides an already-seen message", async () => {
  const payload = {
    status_code: 0,
    downlink_body: {
      batch_get_conv_info_downlink_body: {
        conversation_info_list: [{
          conversation_id: CONVERSATION_ID,
          messages: [{
            message_id: "63000000000000009",
            conversation_id: CONVERSATION_ID,
            user_type: 2,
            index_in_conv: "9",
            update_time: "1795590400",
            content_blocks_v2: [],
            content: JSON.stringify({ text: "完成" }),
            ext: JSON.stringify({
              is_finish: "1",
              async_job: JSON.stringify({ status: 2 }),
            }),
          }],
        }],
      },
    },
  }
  const session = fakeSession({
    im: {
      "/im/conversation/batch_get": () => jsonResponse(payload),
    },
  })

  const seen = await latestAssistantMessage(session, CONVERSATION_ID, {
    afterMessageId: "63000000000000009",
  })
  assert.deepEqual(seen, { status: "completed", message: null })

  const fresh = await latestAssistantMessage(session, CONVERSATION_ID, {
    afterMessageId: "63000000000000008",
  })
  assert.equal(fresh.status, "completed")
  assert.equal(fresh.message.message_id, "63000000000000009")
  assert.equal(fresh.message.text, "完成")
})

test("latestAssistantMessage maps running, failed, cancelled and unknown evidence", async () => {
  const cases = [
    [{ content_status: 101 }, "running"],
    [{ ext: { async_job: "{\"status\":1}" } }, "running"],
    [{ content_status: 500 }, "failed"],
    [{ ext: { error_details: { code: "boom" } } }, "failed"],
    [{ ext: { is_interrupted: "1" } }, "cancelled"],
    [{ ext: { async_job: { status: 4 } } }, "cancelled"],
    [{}, "unknown"],
  ]

  for (const [extra, expected] of cases) {
    const session = fakeSession({
      im: {
        "/im/conversation/batch_get": () => jsonResponse({
          status_code: 0,
          downlink_body: {
            batch_get_conv_info_downlink_body: {
              conversation_info_list: [{
                conversation_id: CONVERSATION_ID,
                messages: [{
                  message_id: "63000000000000010",
                  conversation_id: CONVERSATION_ID,
                  user_type: 2,
                  index_in_conv: "10",
                  content_blocks_v2: [],
                  content: JSON.stringify({ text: "状态" }),
                  ...extra,
                }],
              }],
            },
          },
        }),
      },
    })
    const result = await latestAssistantMessage(session, CONVERSATION_ID)
    assert.equal(result.status, expected)
  }
})

function projectListPayload() {
  return {
    status_code: 0,
    downlink_body: {
      list_projects_downlink_body: {
        has_more: false,
        projects: [{
          id: PROJECT_ID,
          name: path.basename(WORKSPACE),
          status: 1,
          folders: [{
            folder_name: path.basename(WORKSPACE),
            workspace: WORKSPACE,
            is_primary: true,
            folder_device_id: DEVICE_ID,
            folder_device_name: DEVICE_NAME,
          }],
        }],
      },
    },
  }
}

test("sendMessage ensures the project, sends once and returns only the ACK receipt", async () => {
  const session = fakeSession({
    im: {
      "/im/project/list": () => jsonResponse(projectListPayload()),
    },
    chat: ({ body }) => sseResponse(ackEvents(body.client_meta.local_conversation_id)),
  })

  const receipt = await sendMessage(session, {
    workspace: WORKSPACE,
    message: "只输出 FINAL_OK",
    model: "deepseek-v4.1-flash",
    effort: "medium",
  })

  assert.deepEqual(receipt, {
    conversation_id: CONVERSATION_ID,
    message_id: MESSAGE_ID,
    status: "sent",
  })
  assert.deepEqual(Object.keys(receipt).sort(), ["conversation_id", "message_id", "status"])
  assert.deepEqual(session.calls.paths, ["/im/project/list", "/chat/completion"])
  assert.equal(session.calls.chatBodies.length, 1)
  const body = session.calls.chatBodies[0]
  assert.equal(body.option.need_create_conversation, true)
  assert.equal(body.option.conversation_init_option.project_id, PROJECT_ID)
  assert.equal(body.option.general_task_param.runtime_type, 2)
  assert.equal(body.option.general_task_param.agent_task_param.workspace, WORKSPACE)
  assert.equal(body.messages[0].content_block[0].content.text_block.text, "只输出 FINAL_OK")
  assert.equal(session.calls.headers.at(-1).Accept, "text/event-stream")
})

test("sendMessage reuses an existing conversation without ensuring a project", async () => {
  const session = fakeSession({
    chat: ({ body }) => sseResponse(ackEvents(body.client_meta.local_conversation_id)),
  })

  const receipt = await sendMessage(session, {
    conversationId: CONVERSATION_ID,
    projectId: PROJECT_ID,
    message: "继续",
    model: "deepseek-v4.1-flash",
  })

  assert.equal(receipt.status, "sent")
  assert.deepEqual(session.calls.paths, ["/chat/completion"])
  const body = session.calls.chatBodies[0]
  assert.equal(body.option.need_create_conversation, false)
  assert.equal(body.client_meta.conversation_id, CONVERSATION_ID)
  assert.equal(body.option.conversation_init_option.project_id, PROJECT_ID)
})
