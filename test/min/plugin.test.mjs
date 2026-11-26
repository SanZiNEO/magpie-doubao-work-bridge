import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pluginFactory from '../../src/plugin.mjs'
import { PROVIDER_ID, bindingOfAuth, createAuth } from '../../src/auth.mjs'
import {
  readActiveUid,
  resetSessionCache,
  resolveActiveUid,
  sessionForBinding,
  setActiveUid,
} from '../../src/session.mjs'

function fakeConversations() {
  return {
    async listConversations() {
      return []
    },
    async readConversation() {
      return { messages: [] }
    },
    async readConversationTurns() {
      return { turns: [] }
    },
    async latestAssistantMessage() {
      return { status: 'running', message: null }
    },
    async sendMessage() {
      return { conversation_id: '1', message_id: '2', status: 'sent' }
    },
    async listModels() {
      return { models: [] }
    },
  }
}

function fakeProjects() {
  return {
    async ensureProject(_session, args) {
      return { id: '1', name: args.name || 'repo', workspace: args.workspace }
    },
    async findProjectsByWorkspace(_session, args) {
      return { workspace: args.workspace, device: { id: '', name: '' }, projects: [] }
    },
  }
}

class FakeDesktopSession {
  constructor(binding, options = {}) {
    this.binding = binding
    this.options = options
    this.uid = String(binding.uid || '4242')
    this.name = binding.uid ? '已绑定账号' : '测试账号'
    this.bot = '7338286299411103781'
    this.clientInfo = { webId: '123456' }
    this.clientVersion = '2.8.0'
    this.profile = binding.profile === 'auto' ? 'Default' : binding.profile || 'vault'
    this.jar = {
      cookies: new Map([
        [
          'doubao.com|/|sessionid',
          { name: 'sessionid', value: 'cookie-value', domain: 'doubao.com', path: '/' },
        ],
      ]),
    }
  }

  async ready() {
    this.readyCalls = (this.readyCalls || 0) + 1
  }
}

function recordingAuthDeps(overrides = {}) {
  const calls = { saved: [], active: [], defaults: [] }
  return {
    calls,
    deps: {
      DesktopSessionClass: FakeDesktopSession,
      saveAccount: async (account) => calls.saved.push(account),
      setActiveUid: async (uid) => calls.active.push(uid),
      setDefaultSession: (session) => calls.defaults.push(session),
      ...overrides,
    },
  }
}

test('plugin exposes tools, an empty model catalog and auth', () => {
  const plugin = pluginFactory({
    session: { uid: '42' },
    conversations: fakeConversations(),
    projects: fakeProjects(),
  })

  assert.deepEqual(Object.keys(plugin).sort(), ['auth', 'config', 'tool'])
  assert.equal(plugin.provider, undefined)

  const cfg = { provider: { other: { name: '保留', models: { keep: true } } } }
  plugin.config(cfg)
  assert.deepEqual(cfg.provider[PROVIDER_ID], {
    name: '豆包工作外包',
    models: {},
  })
  assert.deepEqual(cfg.provider.other, { name: '保留', models: { keep: true } })

  assert.equal(plugin.auth.provider, PROVIDER_ID)
  assert.equal(plugin.auth.single, true)
  assert.equal(plugin.auth.maxConcurrency, 1)
  assert.equal(typeof plugin.auth.usage, 'function')
  assert.deepEqual(
    plugin.auth.methods.map((method) => method.label),
    ['粘贴豆包 Cookie', '用浏览器登录豆包（自动抓取）', '从豆包工作客户端读取'],
  )
})

test('cookie sign-in saves the account, marks it active and makes it the default', async () => {
  const { deps, calls } = recordingAuthDeps()
  const auth = createAuth(deps)
  const method = auth.methods.find((item) => item.label === '粘贴豆包 Cookie')

  const result = await method.authorize({ cookie: 'sessionid=abc; web_id=123456' })
  assert.equal(result.type, 'success')
  assert.equal(result.accountId, '4242')
  assert.deepEqual(result.metadata, {
    email: '测试账号',
    uid: '4242',
    source: 'cookie',
  })

  const binding = bindingOfAuth({ type: 'api', key: result.key })
  assert.equal(binding.version, 1)
  assert.equal(binding.uid, '4242')
  assert.equal(binding.source, 'cookie')
  assert.equal(binding.profile, 'pasted')
  assert.equal(binding.userDataDir, '')
  assert.equal(binding.bot, '7338286299411103781')

  assert.equal(calls.saved.length, 1)
  assert.equal(calls.saved[0].uid, '4242')
  assert.equal(calls.saved[0].profile, 'pasted')
  assert.equal(calls.saved[0].cookies[0].name, 'sessionid')
  assert.deepEqual(calls.active, ['4242'])
  assert.equal(calls.defaults.length, 1)
  assert.equal(calls.defaults[0].uid, '4242')
})

test('desktop sign-in reads the client selection and stores its data directory', async () => {
  const { deps } = recordingAuthDeps()
  const auth = createAuth(deps)
  const method = auth.methods.find((item) => item.label === '从豆包工作客户端读取')

  const result = await method.authorize({
    userDataDir: 'C:\\Doubao\\User Data',
    profile: 'auto',
  })
  assert.equal(result.type, 'success')
  const binding = bindingOfAuth({ type: 'api', key: result.key })
  assert.equal(binding.source, 'desktop')
  assert.equal(binding.profile, 'Default')
  assert.equal(binding.userDataDir, 'C:\\Doubao\\User Data')
  assert.equal(result.metadata.source, 'desktop')
})

test('a broken cookie is a failed sign-in, not an exception', async () => {
  const { deps, calls } = recordingAuthDeps()
  const auth = createAuth(deps)
  const method = auth.methods.find((item) => item.label === '粘贴豆包 Cookie')

  const result = await method.authorize({ cookie: 'other=1' })
  assert.equal(result.type, 'failed')
  assert.match(result.error, /sessionid/)
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.active.length, 0)
})

test('account selection is explicit when several vault accounts exist', async () => {
  const list = async () => [{ uid: '11' }, { uid: '22' }]
  await assert.rejects(
    resolveActiveUid({ list, active: async () => null, env: {} }),
    (error) =>
      error.code === 'account_ambiguous' &&
      error.message.includes('11') &&
      error.message.includes('22'),
  )

  assert.equal(
    await resolveActiveUid({ list, active: async () => '22', env: {} }),
    '22',
  )
  assert.equal(
    await resolveActiveUid({
      list: async () => [{ uid: '11' }, { uid: '22' }],
      active: async () => '22',
      env: { DOUBAO_WORK_VAULT_UID: '11' },
    }),
    '11',
  )
  assert.equal(
    await resolveActiveUid({
      list: async () => [{ uid: '33' }],
      active: async () => null,
      env: {},
    }),
    '33',
  )
  assert.equal(
    await resolveActiveUid({
      list: async () => [],
      active: async () => null,
      env: {},
    }),
    null,
  )
})

test('active uid is written as a small JSON file and read back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'doubao-work-active-'))
  const previous = process.env.DOUBAO_WORK_VAULT
  process.env.DOUBAO_WORK_VAULT = directory
  try {
    await setActiveUid('9001')
    assert.equal(await readActiveUid(), '9001')
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'active.json'), 'utf8')), {
      uid: '9001',
    })
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_WORK_VAULT
    else process.env.DOUBAO_WORK_VAULT = previous
    await rm(directory, { recursive: true, force: true })
  }
})

test('sessions are cached by uid and default to no desktop fallback', () => {
  resetSessionCache()
  try {
    const first = sessionForBinding(
      { version: 1, uid: '77', allowDesktopFallback: false },
      { DesktopSessionClass: FakeDesktopSession },
    )
    const second = sessionForBinding(
      { version: 1, uid: '77' },
      { DesktopSessionClass: FakeDesktopSession },
    )
    assert.equal(first, second)
    assert.equal(first.binding.allowDesktopFallback, false)
  } finally {
    resetSessionCache()
  }
})

test('usage reports sign-in failures and summary failures as data', async () => {
  const expired = createAuth({
    sessionForBinding: () => ({
      name: '测试账号',
      async ready() {
        throw Object.assign(new Error('登录已过期'), { signIn: 'expired' })
      },
    }),
  })
  assert.deepEqual(
    await expired.usage(async () => ({
      type: 'api',
      key: JSON.stringify({ version: 1, uid: '42' }),
    })),
    { error: '登录已过期', windows: [], signIn: 'expired' },
  )

  const offline = createAuth({
    sessionForBinding: () => ({
      name: '测试账号',
      async ready() {},
      async json() {
        throw new Error('offline')
      },
    }),
  })
  assert.deepEqual(
    await offline.usage(async () => ({
      type: 'api',
      key: JSON.stringify({ version: 1, uid: '42' }),
    })),
    { error: '额度汇总暂时取不到，稍后会自动重试', windows: [] },
  )
})

test('usage reads the three quota endpoints and returns normalized windows', async () => {
  const calls = []
  const session = {
    name: '测试账号',
    async ready(signal) {
      calls.push(['ready', signal])
    },
    async json(path, body, signal) {
      calls.push([path, body, signal])
      if (path.endsWith('/quota/summary/')) {
        return {
          window_limit_section: {
            window_limit_groups: [
              {
                window_limits: [
                  {
                    used_percent: 10,
                    used_amount: 10,
                    total_amount: 100,
                    end_time: 1_900_000_000,
                  },
                ],
              },
            ],
          },
        }
      }
      if (path.endsWith('/subscription/overview/')) {
        return { current_subscription: { display: { short_name: '专业版' } } }
      }
      return {
        data: {
          cards: [
            {
              source_display_text: '活动',
              card_key: 'gift',
              track_params: { card_balance: 3 },
            },
          ],
        },
      }
    },
  }
  const auth = createAuth({ sessionForBinding: () => session })
  const signal = new AbortController().signal
  const usage = await auth.usage(
    async () => ({ type: 'api', key: JSON.stringify({ version: 1, uid: '42' }) }),
    undefined,
    { signal },
  )

  assert.equal(usage.plan, '专业版')
  assert.equal(usage.user, '测试账号')
  assert.equal(usage.windows.length, 2)
  assert.deepEqual(usage.windows[1], {
    name: '活动 · gift',
    amount: 3,
    unit: '次',
    display: '剩 3 次',
  })
  assert.deepEqual(
    calls.slice(1).map(([path, body, callSignal]) => [path, body, callSignal === signal]),
    [
      [
        '/alice/commerce/sale/subscription/quota/summary/',
        { product_line: 'membership' },
        true,
      ],
      [
        '/alice/commerce/sale/subscription/overview/',
        { product_line: 'membership' },
        true,
      ],
      [
        '/alice/commerce/marketing/card/list/',
        { status_in: [1, 2, 3, 4], with_limit_status: true },
        true,
      ],
      [
        '/alice/ug/campaign/v3/detail/',
        { campaign_group_code: 'pc_incentive_task_mvp_v3' },
        true,
      ],
    ],
  )
})
