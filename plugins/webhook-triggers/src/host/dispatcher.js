import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { renderCoalescedPrompt, renderPromptTemplate } from '../shared/model.js'
import { prepareWebhookJob } from './server.js'

const GLOBAL_DSH_NM = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const DEFAULT_MAX_CONCURRENT_RUNS = 2
const DEFAULT_MAX_QUEUE_PER_KEY = 50
const DEFAULT_MAX_COALESCE_BATCH = 20

async function importDshPkg(pkgShortName, fullPkgName) {
  try {
    return await import(fullPkgName)
  } catch {
    const candidate = `${GLOBAL_DSH_NM}/${pkgShortName}/lib/index.js`
    if (existsSync(candidate)) {
      return import(pathToFileURL(candidate).href)
    }
    return null
  }
}

function inspectTurnOutcome(agent) {
  let replyPreview = ''
  let turnError = ''
  try {
    const events = typeof agent?.session?.snapshotEvents === 'function'
      ? agent.session.snapshotEvents()
      : (Array.isArray(agent?.session?.log) ? agent.session.log : [])

    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (!ev || typeof ev !== 'object') continue
      if (!turnError && ev.type === 'turn/end' && ev.data?.reason?.kind === 'error') {
        turnError = String(
          ev.data.reason.error?.message || ev.data.reason.message || 'Agent turn ended with an error',
        ).trim().slice(0, 600)
        break
      }
      if (ev.type === 'assistant/message') {
        const parts = Array.isArray(ev.data?.message?.content) ? ev.data.message.content : []
        const text = parts
          .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text.trim())
          .filter(Boolean)
          .join('\n')
        if (text) {
          replyPreview = text.slice(0, 600)
          break
        }
      }
      if (ev.type === 'turn/start') break
    }

    if (!replyPreview && !turnError && Array.isArray(agent?.session?.messages)) {
      const msgs = agent.session.messages
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i]
        if (!m || m.role !== 'assistant') continue
        const parts = Array.isArray(m.content) ? m.content : []
        const text = parts
          .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text.trim())
          .filter(Boolean)
          .join('\n')
        if (text) {
          replyPreview = text.slice(0, 600)
          break
        }
      }
    }
  } catch {}
  return { replyPreview, turnError }
}

function shortHash(text) {
  return createHash('sha1').update(String(text || '')).digest('hex').slice(0, 8)
}

export function createWebhookDispatcher(ctx, store, {
  logger,
  fetchImpl = globalThis.fetch,
  maxConcurrentRuns = DEFAULT_MAX_CONCURRENT_RUNS,
  maxQueuePerKey = DEFAULT_MAX_QUEUE_PER_KEY,
  maxCoalesceBatch = DEFAULT_MAX_COALESCE_BATCH,
} = {}) {
  let agentDeps = null
  let recoveredOnce = false
  let runningGlobalCount = 0

  const activeKeys = new Set()
  const queuesByKey = new Map()
  const knownQueuedIds = new Set()
  const drainWaiters = []

  function maybeResolveDrain() {
    if (runningGlobalCount > 0 || activeKeys.size > 0) return
    for (const q of queuesByKey.values()) {
      if (q.length > 0) return
    }
    while (drainWaiters.length > 0) {
      drainWaiters.shift()()
    }
  }

  function whenDrained() {
    if (runningGlobalCount === 0 && activeKeys.size === 0 && [...queuesByKey.values()].every((q) => q.length === 0)) {
      return Promise.resolve()
    }
    return new Promise((resolve) => drainWaiters.push(resolve))
  }

  async function buildUserMessage(text) {
    const llmMod = await importDshPkg('dsh-llm', '@deepseek-ai/dsh-llm')
    if (typeof llmMod?.createUserMessage === 'function') {
      return llmMod.createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      })
    }
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
      timestamp: Date.now(),
    }
  }

  async function postCallback(rule, payload) {
    if (!rule?.callback_url || typeof fetchImpl !== 'function') return
    try {
      await fetchImpl(rule.callback_url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      })
    } catch (err) {
      logger?.warn?.(`webhook callback POST failed (${rule.callback_url}): ${err?.message || err}`)
    }
  }

  async function resolveOrCreateAgentSession(rule, lead) {
    let sessionId = `webhook-${rule.slug}-${lead.deliveryId.replace(/^del_/, '')}`
    let resolved = null
    const useCorrelation = rule.session_mode === 'by_key' && lead.correlationKey

    if (rule.session_mode === 'pinned' && rule.pinned_session_id) {
      sessionId = rule.pinned_session_id
      try {
        resolved = await agentDeps.sessionController.resolveAgent(sessionId)
      } catch {
        resolved = null
      }
    } else if (useCorrelation) {
      const mapped = store.getCorrelatedSession?.(rule.id, lead.correlationKey)
      if (mapped?.session_id) {
        sessionId = mapped.session_id
        try {
          resolved = await agentDeps.sessionController.resolveAgent(sessionId)
        } catch {
          resolved = null
        }
      }
      if (!resolved) {
        sessionId = `wh-${rule.slug}-${shortHash(lead.correlationKey)}-${randomUUID().slice(0, 4)}`
      }
    }

    if (!resolved) {
      await agentDeps.sessionController.create({
        sessionId,
        ...(rule.cwd ? { cwd: rule.cwd } : {}),
      })
      resolved = await agentDeps.sessionController.resolveAgent(sessionId)
      try {
        const wsRegistry = agentDeps.getService('workspaceRegistry')
        if (wsRegistry && rule.cwd) {
          await (await wsRegistry.resolveByPath(rule.cwd))?.attachSession?.(sessionId)
        }
      } catch {}
    }

    const agent = resolved?.agent || resolved
    if (!agent || typeof agent.followup !== 'function') {
      throw new Error(`Failed to resolve agent for session ${sessionId}`)
    }
    const finalSessionId = agent.session?.id || sessionId

    const extractedTitle = lead.extracted?.title ? ` · ${String(lead.extracted.title).slice(0, 60)}` : ''
    const desiredTitle = useCorrelation
      ? `[${rule.name}] ${lead.correlationKey}${extractedTitle}`
      : `Hook: ${rule.name} (${lead.deliveryId})`

    try {
      const titles = agentDeps.getService('sessionTitle')
      if (titles && titles.get?.(agent.session) === undefined) {
        titles.rename?.(agent.session, desiredTitle)
      }
    } catch {}

    if (useCorrelation) {
      store.upsertCorrelatedSession?.({
        ruleId: rule.id,
        ruleSlug: rule.slug,
        correlationKey: lead.correlationKey,
        sessionId: finalSessionId,
        title: desiredTitle,
        deliveryId: lead.deliveryId,
      })
    }

    return { agent, sessionId: finalSessionId }
  }

  async function executeBatch(queueKey, batch) {
    const lead = batch[0]
    const rule = store.findRuleById?.(lead.rule.id) || store.findRuleBySlug?.(lead.rule.slug) || lead.rule

    if (!agentDeps?.sessionController || !agentDeps?.sessions) {
      const finishedAt = new Date().toISOString()
      for (const job of batch) {
        store.recordDelivery({
          id: job.deliveryId,
          status: 'failed',
          error: 'DSH sessionController is not ready yet',
          finished_at: finishedAt,
        })
        job.resolve?.({ ok: false, delivery_id: job.deliveryId, error: 'DSH sessionController unavailable' })
      }
      return
    }

    const combinedPrompt = batch.length > 1
      ? renderCoalescedPrompt(rule, batch)
      : (lead.promptText || renderPromptTemplate(rule.prompt_template, {
          hook: rule,
          delivery: { id: lead.deliveryId },
          event_name: lead.eventName,
          correlation_key: lead.correlationKey,
          extracted: lead.extracted,
          extracted_summary: lead.extractedSummary,
          payload: lead.payload,
          headers: lead.headers,
          payload_path: lead.payloadPath,
          payload_preview: '',
        }))

    let sessionId = ''
    try {
      const resolved = await resolveOrCreateAgentSession(rule, lead)
      sessionId = resolved.sessionId
      const agent = resolved.agent

      for (let i = 0; i < batch.length; i += 1) {
        const job = batch[i]
        store.recordDelivery({
          id: job.deliveryId,
          session_id: sessionId,
          status: i === 0 ? 'running' : 'merged',
          ...(i > 0 ? { merged_into: lead.deliveryId } : {}),
        })
      }

      const msg = await buildUserMessage(combinedPrompt)
      agent.followup(msg)
      await agentDeps.sessions.flush(agent.session)

      if (typeof agent.whenIdle === 'function') {
        await agent.whenIdle()
      }

      const { replyPreview, turnError } = inspectTurnOutcome(agent)
      const finishedAt = new Date().toISOString()
      const failed = Boolean(turnError && !replyPreview)

      for (let i = 0; i < batch.length; i += 1) {
        const job = batch[i]
        const status = failed ? 'failed' : (i === 0 ? 'completed' : 'merged')
        store.recordDelivery({
          id: job.deliveryId,
          session_id: sessionId,
          status,
          ...(i > 0 ? { merged_into: lead.deliveryId } : {}),
          reply_preview: replyPreview,
          error: turnError,
          finished_at: finishedAt,
        })
        job.resolve?.({
          ok: !failed,
          delivery_id: job.deliveryId,
          session_id: sessionId,
          status,
          coalesced_count: batch.length,
          ...(i > 0 ? { merged_into: lead.deliveryId } : {}),
          ...(turnError ? { error: turnError } : {}),
        })
      }

      await postCallback(rule, {
        ok: !failed,
        delivery_id: lead.deliveryId,
        rule_slug: rule.slug,
        event_name: lead.eventName || undefined,
        correlation_key: lead.correlationKey || undefined,
        coalesced_count: batch.length,
        merged_delivery_ids: batch.slice(1).map((j) => j.deliveryId),
        session_id: sessionId,
        status: failed ? 'failed' : 'completed',
        reply_preview: replyPreview,
        ...(turnError ? { error: turnError } : {}),
        finished_at: finishedAt,
      })
    } catch (err) {
      const finishedAt = new Date().toISOString()
      const errMsg = err?.message || String(err)
      for (const job of batch) {
        store.recordDelivery({
          id: job.deliveryId,
          session_id: sessionId,
          status: 'failed',
          error: errMsg,
          finished_at: finishedAt,
        })
        job.resolve?.({ ok: false, delivery_id: job.deliveryId, session_id: sessionId, error: errMsg })
      }
      await postCallback(rule, {
        ok: false,
        delivery_id: lead.deliveryId,
        rule_slug: rule.slug,
        session_id: sessionId,
        coalesced_count: batch.length,
        status: 'failed',
        error: errMsg,
        finished_at: finishedAt,
      })
    }
  }

  function schedulePump() {
    while (runningGlobalCount < maxConcurrentRuns) {
      let nextKey = null
      for (const [k, q] of queuesByKey.entries()) {
        if (q.length > 0 && !activeKeys.has(k)) {
          nextKey = k
          break
        }
      }
      if (!nextKey) break

      const queue = queuesByKey.get(nextKey)
      const headRule = queue[0]?.rule
      const queueMode = headRule?.queue_mode || 'coalesce'
      const batchSize = queueMode === 'fifo' ? 1 : Math.min(queue.length, maxCoalesceBatch)
      const batch = queue.splice(0, batchSize)
      if (queue.length === 0) queuesByKey.delete(nextKey)
      for (const j of batch) knownQueuedIds.delete(j.deliveryId)

      activeKeys.add(nextKey)
      runningGlobalCount += 1

      void executeBatch(nextKey, batch).finally(() => {
        activeKeys.delete(nextKey)
        runningGlobalCount = Math.max(0, runningGlobalCount - 1)
        schedulePump()
        maybeResolveDrain()
      })
    }
    maybeResolveDrain()
  }

  function enqueue(jobInput) {
    return new Promise((resolve) => {
      const rule = jobInput.rule || {}
      const queueKey = jobInput.queueKey || (
        rule.session_mode === 'by_key' && jobInput.correlationKey
          ? `${rule.id}:key:${jobInput.correlationKey}`
          : rule.session_mode === 'pinned' && rule.pinned_session_id
            ? `pinned:${rule.pinned_session_id}`
            : `new:${jobInput.deliveryId}`
      )

      if (knownQueuedIds.has(jobInput.deliveryId)) {
        resolve({ ok: true, already_queued: true, delivery_id: jobInput.deliveryId })
        return
      }

      if (!queuesByKey.has(queueKey)) queuesByKey.set(queueKey, [])
      const queue = queuesByKey.get(queueKey)

      if (queue.length >= maxQueuePerKey) {
        const finishedAt = new Date().toISOString()
        const err = `Queue overflow for key "${queueKey}" (max ${maxQueuePerKey})`
        store.recordDelivery({
          id: jobInput.deliveryId,
          status: 'failed',
          error: err,
          finished_at: finishedAt,
        })
        resolve({ ok: false, delivery_id: jobInput.deliveryId, error: err })
        return
      }

      knownQueuedIds.add(jobInput.deliveryId)
      queue.push({ ...jobInput, queueKey, resolve })
      schedulePump()
    })
  }

  function recoverPendingQueue() {
    if (recoveredOnce) return
    recoveredOnce = true

    const deliveries = store.listDeliveries?.(100) || []
    const now = new Date().toISOString()

    // Mark interrupted in-flight deliveries cleanly instead of blindly duplicating turns
    for (const del of deliveries) {
      if (del?.status === 'running') {
        store.recordDelivery({
          id: del.id,
          status: 'failed',
          error: 'Interrupted by host restart (use Replay to re-run)',
          finished_at: now,
        })
      }
    }

    // Re-queue unstarted queued items oldest-first
    const pending = deliveries
      .filter((d) => d?.status === 'queued')
      .sort((a, b) => String(a.received_at || '').localeCompare(String(b.received_at || '')))

    for (const del of pending) {
      const rule = store.findRuleById?.(del.rule_id) || store.findRuleBySlug?.(del.rule_slug)
      if (!rule || !rule.enabled) {
        store.recordDelivery({
          id: del.id,
          status: 'failed',
          error: 'Rule removed or disabled before queued delivery ran',
          finished_at: now,
        })
        continue
      }
      const archived = store.readArchivedPayload?.(del.payload_path)
      const job = prepareWebhookJob({
        rule,
        deliveryId: del.id,
        payload: archived?.payload ?? undefined,
        rawText: archived?.raw_text || '',
        headers: archived?.headers || del.headers_summary || {},
        payloadPath: del.payload_path || '',
        receivedAt: del.received_at,
      })
      void enqueue({ ...job, queueKey: del.queue_key || undefined })
    }
  }

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['sessions', 'sessionController'], (agentCtx) => {
      agentDeps = {
        sessions: agentCtx.sessions,
        sessionController: agentCtx.sessionController,
        getService: (k) => agentCtx.get?.(k),
      }
      recoverPendingQueue()
      agentCtx.effect?.(() => () => {
        agentDeps = null
      }, 'webhook-triggers: session dispatcher')
    })
  }

  function dispatch(jobInput) {
    return enqueue(jobInput)
  }

  function getQueueMetrics() {
    let queued = 0
    for (const q of queuesByKey.values()) queued += q.length
    return {
      running: runningGlobalCount,
      active_keys: activeKeys.size,
      queued,
    }
  }

  return {
    enqueue,
    dispatch,
    whenDrained,
    recoverPendingQueue,
    getQueueMetrics,
  }
}
