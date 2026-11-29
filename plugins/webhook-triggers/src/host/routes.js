import { randomUUID } from 'node:crypto'
import { prepareWebhookJob } from './server.js'

export const STATE_ENDPOINT = '/api/webhook-triggers.state'
export const RULE_SAVE_ENDPOINT = '/api/webhook-triggers.rule-save'
export const RULE_DELETE_ENDPOINT = '/api/webhook-triggers.rule-delete'
export const RULE_ROTATE_SECRET_ENDPOINT = '/api/webhook-triggers.rule-rotate-secret'
export const REPLAY_ENDPOINT = '/api/webhook-triggers.replay'
export const TEST_FIRE_ENDPOINT = '/api/webhook-triggers.test-fire'
export const SESSION_UNBIND_ENDPOINT = '/api/webhook-triggers.session-unbind'

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function parseJsonRequest(request) {
  try {
    return await request.json()
  } catch {
    return null
  }
}

export function registerBrowserRoutes(ctx, { store, dispatcher, listenerPort }) {
  function snapshotWithMetrics() {
    const snap = store.getSnapshot({ listenerPort })
    if (typeof dispatcher?.getQueueMetrics === 'function') {
      snap.queue_metrics = dispatcher.getQueueMetrics()
    }
    return snap
  }

  ctx.inject(['connection'], ({ connection }) => {
    const routes = [
      {
        path: RULE_SAVE_ENDPOINT,
        run: (body) => {
          const res = store.saveRule(body)
          if (!res.ok) return res
          return { ...res, state: snapshotWithMetrics() }
        },
      },
      {
        path: RULE_DELETE_ENDPOINT,
        run: (body) => {
          const res = store.deleteRule({ id: body.id, slug: body.slug })
          if (!res.ok) return res
          return { ...res, state: snapshotWithMetrics() }
        },
      },
      {
        path: RULE_ROTATE_SECRET_ENDPOINT,
        run: (body) => {
          const res = store.rotateSecret({ id: body.id, slug: body.slug })
          if (!res.ok) return res
          return { ...res, state: snapshotWithMetrics() }
        },
      },
      {
        path: SESSION_UNBIND_ENDPOINT,
        run: (body) => {
          const res = store.unbindCorrelatedSession({
            key: body.key,
            ruleId: body.ruleId,
            correlationKey: body.correlationKey,
            sessionId: body.sessionId,
          })
          if (!res.ok) return res
          return { ...res, state: snapshotWithMetrics() }
        },
      },
      {
        path: REPLAY_ENDPOINT,
        run: async (body) => {
          const targetId = String(body.deliveryId || '').trim()
          const old = store.listDeliveries(100).find((d) => d.id === targetId)
          if (!old) return { ok: false, status: 404, error: `Delivery not found: ${targetId}` }
          const rule = store.findRuleById(old.rule_id) || store.findRuleBySlug(old.rule_slug)
          if (!rule) return { ok: false, status: 404, error: `Rule no longer exists: ${old.rule_slug}` }

          const archived = store.readArchivedPayload(old.payload_path)
          const newId = `del_${randomUUID().slice(0, 8)}`
          const receivedAt = new Date().toISOString()
          const headers = archived?.headers || old.headers_summary || {}
          const payload = archived?.payload ?? undefined
          const rawText = archived?.raw_text || ''

          const job = prepareWebhookJob({
            rule,
            deliveryId: newId,
            payload,
            rawText,
            headers,
            payloadPath: '',
            receivedAt,
          })

          const newPayloadPath = store.archivePayload(newId, rawText, payload, headers, job.extracted)
          job.payloadPath = newPayloadPath
          job.promptText = prepareWebhookJob({ ...job, payloadPath: newPayloadPath }).promptText

          const queueKey = rule.session_mode === 'by_key' && job.correlationKey
            ? `${rule.id}:key:${job.correlationKey}`
            : rule.session_mode === 'pinned' && rule.pinned_session_id
              ? `pinned:${rule.pinned_session_id}`
              : `new:${newId}`

          store.recordDelivery({
            id: newId,
            delivery_key: `replay:${old.id}:${Date.now()}`,
            rule_id: rule.id,
            rule_slug: rule.slug,
            rule_name: rule.name,
            event_name: job.eventName,
            correlation_key: job.correlationKey,
            queue_key: queueKey,
            received_at: receivedAt,
            finished_at: null,
            status: 'queued',
            status_code: 202,
            source_ip: 'ui-replay',
            headers_summary: headers,
            payload_path: newPayloadPath,
            extracted_summary: job.extractedSummary.slice(0, 800),
            session_id: '',
            merged_into: '',
            reply_preview: '',
            error: '',
          })

          const dispatchFn = typeof dispatcher.enqueue === 'function'
            ? dispatcher.enqueue.bind(dispatcher)
            : dispatcher.dispatch.bind(dispatcher)
          void Promise.resolve(dispatchFn({ ...job, queueKey }))
          return { ok: true, delivery_id: newId, state: snapshotWithMetrics() }
        },
      },
      {
        path: TEST_FIRE_ENDPOINT,
        run: async (body) => {
          const rule = store.findRuleBySlug(body.slug) || store.findRuleById(body.id)
          if (!rule) return { ok: false, status: 404, error: 'Webhook rule not found' }

          const payload = body.payload && typeof body.payload === 'object'
            ? body.payload
            : buildDefaultTestPayload(rule)
          const headers = body.headers && typeof body.headers === 'object'
            ? body.headers
            : buildDefaultTestHeaders(rule)

          const deliveryId = `del_${randomUUID().slice(0, 8)}`
          const receivedAt = new Date().toISOString()
          const job = prepareWebhookJob({
            rule,
            deliveryId,
            payload,
            rawText: JSON.stringify(payload),
            headers,
            payloadPath: '',
            receivedAt,
          })

          const payloadPath = store.archivePayload(deliveryId, JSON.stringify(payload), payload, headers, job.extracted)
          job.payloadPath = payloadPath
          job.promptText = prepareWebhookJob({ ...job, payloadPath }).promptText

          const queueKey = rule.session_mode === 'by_key' && job.correlationKey
            ? `${rule.id}:key:${job.correlationKey}`
            : rule.session_mode === 'pinned' && rule.pinned_session_id
              ? `pinned:${rule.pinned_session_id}`
              : `new:${deliveryId}`

          store.recordDelivery({
            id: deliveryId,
            delivery_key: '',
            rule_id: rule.id,
            rule_slug: rule.slug,
            rule_name: rule.name,
            event_name: job.eventName,
            correlation_key: job.correlationKey,
            queue_key: queueKey,
            received_at: receivedAt,
            finished_at: null,
            status: 'queued',
            status_code: 202,
            source_ip: 'ui-test',
            headers_summary: headers,
            payload_path: payloadPath,
            extracted_summary: job.extractedSummary.slice(0, 800),
            session_id: '',
            merged_into: '',
            reply_preview: '',
            error: '',
          })

          const dispatchFn = typeof dispatcher.enqueue === 'function'
            ? dispatcher.enqueue.bind(dispatcher)
            : dispatcher.dispatch.bind(dispatcher)
          void Promise.resolve(dispatchFn({ ...job, queueKey }))
          return { ok: true, delivery_id: deliveryId, state: snapshotWithMetrics() }
        },
      },
    ]

    const disposers = [
      connection.fetch.register({
        path: STATE_ENDPOINT,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch() {
          return jsonResponse({ ok: true, state: snapshotWithMetrics() })
        },
      }),
      ...routes.map((spec) =>
        connection.fetch.register({
          path: spec.path,
          methods: ['POST'],
          requestBody: 'buffered',
          async fetch(request) {
            const body = await parseJsonRequest(request)
            if (!body || typeof body !== 'object') {
              return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400)
            }
            const res = await spec.run(body)
            const errStatus = Number.isInteger(res?.status) ? res.status : 400
            return jsonResponse(res, res?.ok === false ? errStatus : 200)
          },
        }),
      ),
    ]

    ctx.effect(() => () => {
      for (const d of disposers) d()
    }, 'webhook-triggers: browser api routes')
  })
}

function buildDefaultTestHeaders(rule) {
  if (rule?.provider === 'github') {
    return { 'content-type': 'application/json', 'user-agent': 'dsh-ui-test', 'x-github-event': 'issues' }
  }
  return { 'content-type': 'application/json', 'user-agent': 'dsh-ui-test' }
}

function buildDefaultTestPayload(rule) {
  const now = new Date().toISOString()
  if (rule?.provider === 'github') {
    return {
      action: 'opened',
      repository: { full_name: 'demo/repo' },
      issue: { number: 101, title: 'Sample UI Test Issue', state: 'open', body: 'Triggered via Test Fire', html_url: 'https://github.com/demo/repo/issues/101' },
      sender: { login: 'ui-tester', type: 'User' },
      triggered_at: now,
    }
  }
  if (rule?.provider === 'azure_devops') {
    return {
      id: `test-${Date.now()}`,
      eventType: 'workitem.updated',
      resource: {
        workItemId: 1042,
        fields: { 'System.State': { oldValue: 'New', newValue: 'Active' } },
        revision: {
          id: 1042,
          fields: {
            'System.TeamProject': 'DemoProject',
            'System.WorkItemType': 'Bug',
            'System.Title': 'Sample Azure DevOps WorkItem',
            'System.State': 'Active',
            'System.AssignedTo': { displayName: 'UI Tester', uniqueName: 'tester@example.com' },
          },
        },
        _links: { html: { href: 'https://dev.azure.com/org/DemoProject/_workitems/edit/1042' } },
      },
      detailedMessage: { text: 'Bug #1042 updated from New to Active' },
      createdDate: now,
    }
  }
  return { event: 'manual.test', triggered_at: now, source: 'ui' }
}
