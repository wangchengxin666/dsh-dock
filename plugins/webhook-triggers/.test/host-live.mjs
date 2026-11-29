import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  REPLAY_ENDPOINT,
  RULE_DELETE_ENDPOINT,
  RULE_ROTATE_SECRET_ENDPOINT,
  RULE_SAVE_ENDPOINT,
  SESSION_UNBIND_ENDPOINT,
  STATE_ENDPOINT,
  TEST_FIRE_ENDPOINT,
  WEBHOOK_TOOL_NAMES,
  createWebhookDispatcher,
  createWebhookHttpHandler,
  createWebhookStore,
  registerWebhookProvider,
} from '../index.js'
import { wireHarnessRuntime } from '../src/host/harness-bridge.js'
import { WEBHOOK_PRESETS, lookupRawPath, renderCoalescedPrompt, resolveFallbackRaw } from '../src/shared/model.js'

const ENDPOINT_RE = /^\/api\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/
for (const ep of [
  STATE_ENDPOINT,
  RULE_SAVE_ENDPOINT,
  RULE_DELETE_ENDPOINT,
  RULE_ROTATE_SECRET_ENDPOINT,
  REPLAY_ENDPOINT,
  TEST_FIRE_ENDPOINT,
  SESSION_UNBIND_ENDPOINT,
]) {
  assert.match(ep, ENDPOINT_RE)
}

// 1. Path resolver handles ADO dotted keys inside brackets and fallback chains
const sampleAdo = {
  eventType: 'workitem.updated',
  resource: {
    workItemId: 88,
    fields: { 'System.State': { oldValue: 'New', newValue: 'Active' } },
    revision: { id: 88, fields: { 'System.Title': 'Fix SSO Redirect', 'System.TeamProject': 'CoreApp' } },
  },
}
assert.equal(lookupRawPath(sampleAdo, "resource.revision.fields['System.Title']"), 'Fix SSO Redirect')
assert.equal(resolveFallbackRaw({ payload: sampleAdo }, 'payload.resource.missing ?? payload.resource.workItemId'), 88)

const tmpHome = mkdtempSync(join(tmpdir(), 'wh-host-test-'))
try {
  const store = createWebhookStore({
    homeDir: tmpHome,
    env: { SANDBOX_PUBLIC_ORIGIN: 'https://ai.example.com' },
  })

  // Helper mock DSH session runtime with controllable async turn gate
  function createMockRuntime() {
    const sessions = new Map()
    const createdSessions = []
    const followups = []
    const idleGates = []

    const sessionController = {
      async create({ sessionId }) {
        createdSessions.push(sessionId)
        sessions.set(sessionId, { id: sessionId, prompts: [] })
      },
      async resolveAgent(sessionId) {
        const rec = sessions.get(sessionId)
        if (!rec) return null
        return {
          session: {
            id: sessionId,
            messages: [],
            snapshotEvents() {
              const lastPrompt = rec.prompts[rec.prompts.length - 1] || ''
              return [{
                type: 'assistant/message',
                data: { message: { content: [{ type: 'text', text: `Handled(${rec.prompts.length}): ${lastPrompt.slice(0, 60)}` }] } },
              }]
            },
          },
          followup(msg) {
            const text = msg?.content?.[0]?.text || ''
            rec.prompts.push(text)
            followups.push({ sessionId, text })
          },
          whenIdle() {
            const nextGate = idleGates.shift()
            return nextGate ? nextGate() : Promise.resolve()
          },
        }
      },
    }

    const fakeCtx = {
      inject(deps, fn) {
        if (deps.includes('sessions') && deps.includes('sessionController')) {
          fn({
            sessions: { async flush() {} },
            sessionController,
            get(k) {
              if (k === 'sessionTitle') {
                const map = new Map()
                return {
                  get: (s) => map.get(s.id),
                  rename: (s, t) => map.set(s.id, t),
                }
              }
              return null
            },
            effect() {},
          })
        }
      },
    }
    return { fakeCtx, createdSessions, followups, idleGates }
  }

  async function invokeHttp(handler, { method = 'POST', url, headers = {}, rawBody = '' }) {
    const buf = Buffer.from(rawBody, 'utf8')
    const req = {
      method,
      url,
      headers: { 'content-type': 'application/json', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
      on(ev, cb) {
        if (ev === 'data' && buf.length > 0) cb(buf)
        if (ev === 'end') cb()
        return this
      },
    }
    let resStatus = 0
    let resBody = ''
    const res = {
      headersSent: false,
      writeHead(code) { resStatus = code; this.headersSent = true },
      end(chunk) { resBody = String(chunk || '') },
    }
    await handler(req, res)
    return { status: resStatus, body: JSON.parse(resBody) }
  }

  // 2. GitHub rule: HMAC + filtering + compact extraction + by_key correlation + coalescing queue
  const ghSaved = store.saveRule({
    ...WEBHOOK_PRESETS.github,
    slug: 'github-ci',
    name: 'GitHub CI',
  })
  assert.equal(ghSaved.ok, true)
  assert.equal(ghSaved.rule.endpoint_url, 'https://ai.example.com/hooks/github-ci')
  assert.equal(ghSaved.rule.session_mode, 'by_key')

  const runtime = createMockRuntime()
  const callbacks = []
  const dispatcher = createWebhookDispatcher(runtime.fakeCtx, store, {
    maxConcurrentRuns: 2,
    fetchImpl: async (_url, init) => { callbacks.push(JSON.parse(init.body)); return { ok: true } },
  })
  const handler = createWebhookHttpHandler({ store, dispatcher })

  const signGh = (body) => `sha256=${createHmac('sha256', ghSaved.rule.secret).update(body).digest('hex')}`

  // Bad signature -> 401
  const bad = await invokeHttp(handler, {
    url: '/hooks/github-ci',
    headers: { 'x-hub-signature-256': 'sha256=deadbeef', 'x-github-event': 'issues' },
    rawBody: '{"action":"opened"}',
  })
  assert.equal(bad.status, 401)

  // Filtered out: Bot sender -> 200 filtered=true (does NOT wake agent)
  const botBody = JSON.stringify({
    action: 'created',
    repository: { full_name: 'acme/app' },
    issue: { number: 42, title: 'Fix login' },
    sender: { login: 'dependabot[bot]', type: 'Bot' },
  })
  const botRes = await invokeHttp(handler, {
    url: '/hooks/github-ci',
    headers: { 'x-hub-signature-256': signGh(botBody), 'x-github-event': 'issue_comment', 'x-github-delivery': 'gh-bot-1' },
    rawBody: botBody,
  })
  assert.equal(botRes.status, 200)
  assert.equal(botRes.body.filtered, true)
  assert.equal(runtime.followups.length, 0)

  // Hold first turn on Issue #42 open so burst #2 and #3 queue & coalesce
  let releaseTurn1
  const turn1Promise = new Promise((r) => { releaseTurn1 = r })
  runtime.idleGates.push(() => turn1Promise)

  const openBody = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'acme/app', node_id: 'NOISE_SHOULD_NOT_APPEAR' },
    issue: { number: 42, title: 'Fix login redirect', state: 'open', body: 'Initial report', html_url: 'https://github.com/acme/app/issues/42' },
    sender: { login: 'alice', type: 'User', avatar_url: 'https://ignored.invalid/a.png' },
  })
  const openRes = await invokeHttp(handler, {
    url: '/hooks/github-ci',
    headers: { 'x-hub-signature-256': signGh(openBody), 'x-github-event': 'issues', 'x-github-delivery': 'gh-1' },
    rawBody: openBody,
  })
  assert.equal(openRes.status, 202)
  assert.equal(openRes.body.correlation_key, 'gh:acme/app#42')

  // Duplicate delivery header -> 200 duplicate=true
  const dupRes = await invokeHttp(handler, {
    url: '/hooks/github-ci',
    headers: { 'x-hub-signature-256': signGh(openBody), 'x-github-event': 'issues', 'x-github-delivery': 'gh-1' },
    rawBody: openBody,
  })
  assert.equal(dupRes.status, 200)
  assert.equal(dupRes.body.duplicate, true)

  // Wait briefly until turn 1 actually enters whenIdle()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(runtime.followups.length, 1)
  assert.ok(runtime.followups[0].text.includes('Fix login redirect'))
  assert.ok(!runtime.followups[0].text.includes('NOISE_SHOULD_NOT_APPEAR'))

  // While Issue #42 is thinking/running turn 1, burst comment #2 and #3 arrive
  const comment2 = JSON.stringify({
    action: 'created',
    repository: { full_name: 'acme/app' },
    issue: { number: 42, title: 'Fix login redirect', state: 'open' },
    comment: { body: 'Adding reproduction logs', html_url: 'https://github.com/acme/app/issues/42#c2' },
    sender: { login: 'bob', type: 'User' },
  })
  const comment3 = JSON.stringify({
    action: 'created',
    repository: { full_name: 'acme/app' },
    issue: { number: 42, title: 'Fix login redirect', state: 'open' },
    comment: { body: 'Also breaks on Safari', html_url: 'https://github.com/acme/app/issues/42#c3' },
    sender: { login: 'carol', type: 'User' },
  })
  const r2 = await invokeHttp(handler, {
    url: '/hooks/github-ci',
    headers: { 'x-hub-signature-256': signGh(comment2), 'x-github-event': 'issue_comment', 'x-github-delivery': 'gh-2' },
    rawBody: comment2,
  })
  const r3 = await invokeHttp(handler, {
    url: '/hooks/github-ci',
    headers: { 'x-hub-signature-256': signGh(comment3), 'x-github-event': 'issue_comment', 'x-github-delivery': 'gh-3' },
    rawBody: comment3,
  })
  assert.equal(r2.status, 202)
  assert.equal(r3.status, 202)
  await new Promise((r) => setTimeout(r, 30))
  // Still only 1 followup because turn 1 is holding the per-key queue!
  assert.equal(runtime.followups.length, 1)
  assert.equal(dispatcher.getQueueMetrics().queued, 2)

  // Release turn 1 -> #2 & #3 coalesce into ONE turn on the SAME correlated session
  releaseTurn1()
  await dispatcher.whenDrained()
  assert.equal(runtime.createdSessions.length, 1)
  assert.equal(runtime.followups.length, 2)
  assert.equal(runtime.followups[1].sessionId, runtime.createdSessions[0])
  assert.ok(runtime.followups[1].text.includes('Coalesced Webhook Batch: 2 queued updates'))
  assert.ok(runtime.followups[1].text.includes('Adding reproduction logs'))
  assert.ok(runtime.followups[1].text.includes('Also breaks on Safari'))

  const deliveries = store.listDeliveries(20)
  const d1 = deliveries.find((d) => d.id === openRes.body.delivery_id)
  const d2 = deliveries.find((d) => d.id === r2.body.delivery_id)
  const d3 = deliveries.find((d) => d.id === r3.body.delivery_id)
  assert.equal(d1.status, 'completed')
  assert.equal(d2.status, 'completed')
  assert.equal(d3.status, 'merged')
  assert.equal(d3.merged_into, d2.id)
  assert.equal(d1.session_id, d2.session_id)
  assert.equal(d2.session_id, d3.session_id)

  // Unbind correlated session -> next event creates a new session
  const sessList = store.listCorrelatedSessions()
  assert.equal(sessList.length, 1)
  assert.equal(sessList[0].hit_count, 2)
  const unbound = store.unbindCorrelatedSession({ key: sessList[0].key })
  assert.equal(unbound.ok, true)

  // 3. Azure DevOps preset: HTTP Basic Auth + dotted field diffs + correlated WorkItem
  const adoSaved = store.saveRule({
    ...WEBHOOK_PRESETS.azure_devops,
    slug: 'ado-wi',
    name: 'Azure DevOps WorkItems',
    auth_username: 'ado-hook',
    secret: 'ado-secret-999',
  })
  assert.equal(adoSaved.ok, true)

  const basicBad = await invokeHttp(handler, {
    url: '/hooks/ado-wi',
    headers: { authorization: `Basic ${Buffer.from('wrong:ado-secret-999').toString('base64')}` },
    rawBody: JSON.stringify(sampleAdo),
  })
  assert.equal(basicBad.status, 401)

  const basicOk = await invokeHttp(handler, {
    url: '/hooks/ado-wi',
    headers: { authorization: `Basic ${Buffer.from('ado-hook:ado-secret-999').toString('base64')}` },
    rawBody: JSON.stringify({ ...sampleAdo, id: 'ado-uuid-100' }),
  })
  assert.equal(basicOk.status, 202)
  assert.equal(basicOk.body.correlation_key, 'ado:CoreApp#88')
  await new Promise((r) => setImmediate(r))
  await dispatcher.whenDrained()

  assert.equal(runtime.followups.length, 3)
  const adoPrompt = runtime.followups[2].text
  assert.ok(adoPrompt.includes('Fix SSO Redirect'))
  assert.ok(adoPrompt.includes('System.State: New -> Active'))

  // 3b. Subpath route correlation (/hooks/<slug>/<subpath>) + on_missing_key=ignore + strict fifo mode
  const fifoSaved = store.saveRule({
    slug: 'fifo-hook',
    name: 'FIFO Hook',
    auth_mode: 'open',
    session_mode: 'by_key',
    session_key_template: '{{route.subpath}}',
    on_missing_key: 'ignore',
    queue_mode: 'fifo',
  })
  assert.equal(fifoSaved.ok, true)

  const missingKeyRes = await invokeHttp(handler, {
    url: '/hooks/fifo-hook',
    rawBody: '{"msg":"no subpath"}',
  })
  assert.equal(missingKeyRes.status, 200)
  assert.equal(missingKeyRes.body.ignored, true)

  let releaseFifo1
  runtime.idleGates.push(() => new Promise((r) => { releaseFifo1 = r }))
  await invokeHttp(handler, { url: '/hooks/fifo-hook/ticket-9', rawBody: '{"seq":1}' })
  await new Promise((r) => setTimeout(r, 30))
  await invokeHttp(handler, { url: '/hooks/fifo-hook/ticket-9', rawBody: '{"seq":2}' })
  await invokeHttp(handler, { url: '/hooks/fifo-hook/ticket-9', rawBody: '{"seq":3}' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(runtime.followups.length, 4)
  releaseFifo1()
  await dispatcher.whenDrained()
  // Strict FIFO ran #2 and #3 as separate turns (4 -> 6 followups total)
  assert.equal(runtime.followups.length, 6)

  // 4. Persisted queued recovery check + extensibility registry check
  registerWebhookProvider('custom_test', {
    detectEventName: () => 'custom.ping',
    detectDeliveryKey: (_h, p) => p?.uid || '',
    extractCompactFields: () => ({ ok: 'yes' }),
  })
  const queuedRule = store.saveRule({ slug: 'rec-hook', name: 'Recoverable', auth_mode: 'open', queue_mode: 'fifo' })
  const archivedPath = store.archivePayload('del_rec1', '{"uid":"r1"}', { uid: 'r1' }, {})
  store.recordDelivery({
    id: 'del_rec1',
    delivery_key: 'r1',
    rule_id: queuedRule.rule.id,
    rule_slug: 'rec-hook',
    rule_name: 'Recoverable',
    received_at: new Date().toISOString(),
    status: 'queued',
    payload_path: archivedPath,
  })
  const r2Runtime = createMockRuntime()
  const recDispatcher = createWebhookDispatcher(r2Runtime.fakeCtx, store)
  await recDispatcher.whenDrained()
  const recAfter = store.listDeliveries(20).find((d) => d.id === 'del_rec1')
  assert.equal(recAfter.status, 'completed')

  // 5. Harness tools & skill
  const tools = new Map()
  let skillProv = null
  wireHarnessRuntime({
    inject(deps, fn) {
      if (deps.includes('skills')) fn({ skills: { registerProvider: (p) => { skillProv = p; return () => {} } }, effect() {} })
      if (deps.includes('tools')) fn({ tools: { register: (t) => { tools.set(t.name, t); return () => {} } }, effect() {} })
    },
  }, store)
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(skillProv)
  assert.deepEqual([...tools.keys()].sort(), [...WEBHOOK_TOOL_NAMES].sort())

  assert.equal(typeof renderCoalescedPrompt(ghSaved.rule, []), 'string')
  console.log('webhook host-live ok')
} finally {
  rmSync(tmpHome, { recursive: true, force: true })
}
