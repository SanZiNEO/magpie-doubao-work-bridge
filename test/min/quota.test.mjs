import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeQuota } from '../../src/quota.mjs'

const END = 1_900_000_000
const END_ISO = new Date(END * 1000).toISOString()

test('subscription, gift and enterprise windows keep their section and counts', () => {
  const summary = {
    window_limit_section: {
      window_limit_groups: [
        {
          window_limits: [
            {
              used_percent: 12.5,
              used_amount: 50,
              total_amount: 400,
              end_time: END,
            },
          ],
        },
      ],
    },
    incentive_quota_section: {
      window_limit_groups: [
        {
          window_limits: [
            {
              used_percent: 0,
              used_amount: 5,
              total_amount: 1500,
              end_time: END,
              less_than_one_percent: true,
            },
          ],
        },
      ],
    },
    enterprise_window_limit_section: {
      window_limit_groups: [
        {
          window_limits: [
            {
              used_amount: 20,
              total_amount: 100,
              end_time: END,
            },
          ],
        },
      ],
    },
  }
  const quota = normalizeQuota(
    { current_subscription: { display: { short_name: '专业版' } } },
    summary,
    '测试账号',
    { data: { cards: [] } },
  )

  assert.equal(quota.plan, '专业版')
  assert.equal(quota.user, '测试账号')
  assert.equal(quota.windows.length, 3)

  assert.deepEqual(quota.windows[0], {
    name: '订阅额度',
    used: 12.5,
    amount: 50,
    limit: 400,
    unit: '积分',
    display: '50 / 400 积分',
    resetsAt: END_ISO,
  })
  assert.deepEqual(quota.windows[1], {
    name: '活动赠送',
    used: 0,
    amount: 5,
    limit: 1500,
    unit: '积分',
    display: '5 / 1,500 积分 · 不足 1%',
    runsOutAt: END_ISO,
    runsOut: 1495,
  })
  assert.deepEqual(quota.windows[2], {
    name: '企业额度',
    amount: 20,
    limit: 100,
    unit: '积分',
    display: '20 / 100 积分',
    resetsAt: END_ISO,
  })
  assert.equal('used' in quota.windows[2], false)
  for (const window of quota.windows) {
    assert.equal('usedNote' in window, false)
    assert.equal('note' in window, false)
  }
})

test('a gifted plan is labelled and a gift label is not repeated', () => {
  const gifted = normalizeQuota(
    {
      current_subscription: { display: { product_name: '豆包工作专业版' } },
      is_membership_gift: true,
    },
    {},
    '账号',
    {},
  )
  assert.equal(gifted.plan, '豆包工作专业版（赠送）')
  assert.deepEqual(gifted.windows, [])

  const already = normalizeQuota(
    {
      data: { is_membership_gift: true },
      current_subscription: { display: { short_name: '赠送版' } },
    },
    {},
    '账号',
    {},
  )
  assert.equal(already.plan, '赠送版')
})

test('missing counts and missing used are omitted instead of invented', () => {
  const quota = normalizeQuota(
    {},
    {
      window_limit_section: {
        window_limit_groups: [
          {
            feature_group_name: '订阅',
            window_limits: [
              { used_percent: 3, end_time: END },
              { used_amount: 2, end_time: END },
            ],
          },
        ],
      },
    },
    '账号',
    {},
  )

  assert.equal(quota.windows.length, 2)
  assert.equal(quota.windows[0].used, 3)
  assert.equal('amount' in quota.windows[0], false)
  assert.equal('limit' in quota.windows[0], false)
  assert.equal(quota.windows[0].display, '3%')
  assert.equal(quota.windows[0].resetsAt, END_ISO)

  assert.equal('used' in quota.windows[1], false)
  assert.equal(quota.windows[1].amount, 2)
  assert.equal('limit' in quota.windows[1], false)
  assert.equal(quota.windows[1].display, '服务端未提供计数')
  assert.match(quota.windows[1].name, /窗口2/)
})

test('activity cards show remaining uses without inventing a limit', () => {
  const quota = normalizeQuota(
    {},
    {},
    '账号',
    {
      data: {
        cards: [
          {
            source_display_text: '新用户活动',
            card_key: 'gift-card',
            track_params: { card_balance: 5, valid_days: 30 },
            expire_time: '2027-01-01T00:00:00.000Z',
          },
        ],
      },
    },
  )

  assert.deepEqual(quota.windows, [
    {
      name: '新用户活动 · gift-card',
      amount: 5,
      unit: '次',
      runsOutAt: '2027-01-01T00:00:00.000Z',
      display: '剩 5 次 · 30 天有效',
    },
  ])
  assert.equal('limit' in quota.windows[0], false)
  assert.equal('usedNote' in quota.windows[0], false)
  assert.equal('note' in quota.windows[0], false)
})

test('activity cards keep device restrictions in the display text', () => {
  const quota = normalizeQuota(
    {},
    {},
    '账号',
    {
      cards: [
        {
          source_display_text: '活动',
          card_key: 'device-card',
          track_params: { card_balance: 2 },
          usable_on_current_device: false,
        },
      ],
    },
  )

  assert.equal(quota.windows[0].display, '剩 2 次 · 当前设备不可用')
})
