import assert from 'node:assert/strict'
import { importExternal } from './deps.mjs'
import { createWebhookController } from '../src/client/controller.js'
import { createWebhookPage } from '../src/client/page.js'
import { createWebhookToolView } from '../src/client/tool-views.js'

const reactMod = await importExternal('react')
const React = reactMod.default || reactMod
const rdsMod = await importExternal('react-dom/server')
const renderToStaticMarkup = rdsMod.renderToStaticMarkup || rdsMod.default?.renderToStaticMarkup

const mockState = {
  webhooks_base_url: 'https://ai.example.com/hooks',
  listener_port: 4095,
  queue_metrics: { running: 1, active_keys: 1, queued: 2 },
  rules: [{
    id: 'wh_1',
    slug: 'github-ci',
    name: 'GitHub CI',
    provider: 'github',
    enabled: true,
    auth_mode: 'hmac_sha256',
    session_mode: 'by_key',
    queue_mode: 'coalesce',
    session_key_template: 'gh:{{payload.repository.full_name}}#{{payload.issue.number}}',
    event_types: 'issues.opened, issue_comment.created',
    secret: 'whsec_1234567890abcdef',
    endpoint_url: 'https://ai.example.com/hooks/github-ci',
  }],
  sessions: [{
    key: 'wh_1::gh:acme/app#42',
    rule_id: 'wh_1',
    rule_slug: 'github-ci',
    correlation_key: 'gh:acme/app#42',
    session_id: 'wh-github-ci-deadbeef-1234',
    hit_count: 3,
    last_delivery_at: '2026-11-28T00:01:00Z',
  }],
  deliveries: [{
    id: 'del_1',
    rule_slug: 'github-ci',
    event_name: 'issue_comment.created',
    correlation_key: 'gh:acme/app#42',
    status: 'completed',
    received_at: '2026-11-28T00:00:00Z',
    session_id: 'wh-github-ci-deadbeef-1234',
    payload_path: '/tmp/payload.json',
    extracted_summary: '- title: Fix SSO login',
    reply_preview: 'Checked build logs and opened PR comment.',
  }],
}

const ctrl = createWebhookController({
  fetchImpl: async () => ({ ok: true, status: 200, async json() { return { ok: true, state: mockState } } }),
})
await ctrl.syncFromHost()

const Page = createWebhookPage({ React, controller: ctrl, getLocale: () => 'zh-CN', subscribeLocale: () => () => {} })
const html = renderToStaticMarkup(React.createElement(Page))
assert.ok(html.includes('Webhook 触发器'))
assert.ok(html.includes('GitHub CI'))
assert.ok(html.includes('https://ai.example.com/hooks/github-ci'))
assert.ok(html.includes('gh:acme/app#42'))
assert.ok(html.includes('Fix SSO login'))
assert.ok(html.includes('Checked build logs'))
assert.ok(html.includes('解绑重置'))

const ToolView = createWebhookToolView({ React, getLocale: () => 'zh-CN', subscribeLocale: () => () => {} })
const toolHtml = renderToStaticMarkup(React.createElement(ToolView, {
  toolName: 'webhook_create',
  phase: 'result',
  useDisclosure: () => ({ expanded: true, toggle() {} }),
  block: { kind: 'tool-result', content: [{ type: 'text', text: 'Webhook "/hooks/github-ci" saved.' }] },
}))
assert.ok(toolHtml.includes('配置 Webhook 触发器'))
assert.ok(toolHtml.includes('/hooks/github-ci'))

const sessToolHtml = renderToStaticMarkup(React.createElement(ToolView, {
  toolName: 'webhook_sessions',
  phase: 'result',
  useDisclosure: () => ({ expanded: true, toggle() {} }),
  block: { kind: 'tool-result', content: [{ type: 'text', text: 'gh:acme/app#42 -> wh-1' }] },
}))
assert.ok(sessToolHtml.includes('管理 Webhook 关联会话'))

ctrl.dispose()
console.log('webhook client-live ok')
