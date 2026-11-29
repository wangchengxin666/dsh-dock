import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import {
  evaluateWebhookFilter,
  formatExtractedSummary,
  renderPromptTemplate,
  resolveCorrelationKey,
} from '../shared/model.js'
import { getWebhookProvider } from './providers.js'

const MAX_BODY_BYTES = 2 * 1024 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function constantTimeEqualsHexOrUtf8(aStr, bStr) {
  if (!aStr || !bStr) return false
  const aBuf = Buffer.from(String(aStr), 'utf8')
  const bBuf = Buffer.from(String(bStr), 'utf8')
  if (aBuf.length !== bBuf.length) return false
  return timingSafeEqual(aBuf, bBuf)
}

function verifyBasicCredentials(authHeader, expectedUser, expectedSecret) {
  if (!authHeader || !authHeader.toLowerCase().startsWith('basic ')) return false
  const encoded = authHeader.slice(6).trim()
  if (!encoded) return false
  let decoded = ''
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8')
  } catch {
    return false
  }
  const colonIdx = decoded.indexOf(':')
  if (colonIdx === -1) return false
  const providedUser = decoded.slice(0, colonIdx)
  const providedPass = decoded.slice(colonIdx + 1)

  if (!constantTimeEqualsHexOrUtf8(providedPass, expectedSecret)) return false
  const cleanExpectedUser = String(expectedUser || '').trim()
  if (cleanExpectedUser) {
    return constantTimeEqualsHexOrUtf8(providedUser, cleanExpectedUser)
  }
  return Boolean(providedUser)
}

export function verifyWebhookRequest(rule, headers, rawBodyBuffer) {
  const mode = rule.auth_mode || 'hmac_sha256'
  if (mode === 'open') return { ok: true }

  const secret = String(rule.secret || '')
  if (!secret) return { ok: false, error: 'Rule secret is not configured' }

  const authHeader = String(headers['authorization'] || '')
  const bearerProvided = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : String(headers['x-webhook-secret'] || '').trim()

  const sigHeader = String(
    headers['x-hub-signature-256'] ||
    headers['x-webhook-signature'] ||
    '',
  ).trim()

  const bearerValid = bearerProvided ? constantTimeEqualsHexOrUtf8(bearerProvided, secret) : false

  let hmacValid = false
  if (sigHeader.toLowerCase().startsWith('sha256=')) {
    const providedHex = sigHeader.slice(7).trim().toLowerCase()
    const expectedHex = createHmac('sha256', secret).update(rawBodyBuffer).digest('hex')
    hmacValid = constantTimeEqualsHexOrUtf8(providedHex, expectedHex)
  }

  const basicValid = verifyBasicCredentials(authHeader, rule.auth_username, secret)

  if (mode === 'bearer') return bearerValid ? { ok: true } : { ok: false, error: 'Invalid Bearer token' }
  if (mode === 'hmac_sha256') return hmacValid ? { ok: true } : { ok: false, error: 'Invalid HMAC-SHA256 signature' }
  if (mode === 'basic') return basicValid ? { ok: true } : { ok: false, error: 'Invalid HTTP Basic credentials' }
  if (mode === 'both') return (bearerValid || hmacValid) ? { ok: true } : { ok: false, error: 'Missing valid Bearer or HMAC-SHA256 authentication' }
  return { ok: false, error: `Unsupported auth_mode: ${mode}` }
}

function summarizeHeaders(headers) {
  const picked = {}
  for (const k of [
    'content-type',
    'user-agent',
    'x-github-event',
    'x-github-delivery',
    'x-vss-event',
    'x-webhook-event',
    'x-webhook-delivery',
    'idempotency-key',
  ]) {
    if (headers[k]) picked[k] = String(headers[k]).slice(0, 200)
  }
  return picked
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      total += chunk.length
      if (total > maxBytes) {
        tooLarge = true
        reject(Object.assign(new Error('Payload exceeds 2 MiB limit'), { statusCode: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks))
    })
    req.on('error', reject)
  })
}

export function prepareWebhookJob({ rule, deliveryId, payload, rawText, headers, payloadPath, route = {}, receivedAt }) {
  const provider = getWebhookProvider(rule?.provider)
  const eventName = provider.detectEventName(headers, payload) || ''
  const previewSource = payload !== undefined
    ? JSON.stringify(payload, null, 2)
    : String(rawText || '')
  const payloadPreview = previewSource.length > 4000
    ? `${previewSource.slice(0, 4000)}\n... (truncated; read full file at ${payloadPath})`
    : previewSource

  const baseVars = {
    hook: rule,
    delivery: { id: deliveryId },
    route,
    event_name: eventName,
    payload,
    headers,
    payload_path: payloadPath,
    payload_preview: payloadPreview,
  }

  const correlationKey = resolveCorrelationKey(rule, baseVars)
  const extracted = provider.extractCompactFields(rule, { ...baseVars, correlation_key: correlationKey })
  const extractedSummary = formatExtractedSummary(extracted)

  const promptText = renderPromptTemplate(rule.prompt_template, {
    ...baseVars,
    correlation_key: correlationKey,
    extracted,
    extracted_summary: extractedSummary,
  })

  return {
    rule,
    deliveryId,
    eventName,
    correlationKey,
    extracted,
    extractedSummary,
    promptText,
    payload,
    rawText,
    headers,
    payloadPath,
    route,
    receivedAt: receivedAt || new Date().toISOString(),
  }
}

export function createWebhookHttpHandler({ store, dispatcher, logger }) {
  return async function handleHttp(req, res) {
    let urlObj
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Malformed request URL' })
    }

    const pathname = urlObj.pathname.replace(/\/+$/, '') || '/'
    if (pathname === '/hooks/healthz' || pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, rules: store.listRules().length })
    }

    const match = pathname.match(/^\/hooks\/([a-z0-9][a-z0-9_-]{0,47})(?:\/(.+))?$/i)
    if (!match) {
      return sendJson(res, 404, { ok: false, error: 'Route not found (expected /hooks/<slug>)' })
    }
    if (req.method !== 'POST' && req.method !== 'PUT') {
      return sendJson(res, 405, { ok: false, error: 'Method not allowed; use POST or PUT' })
    }

    const slug = match[1].toLowerCase()
    const subpath = String(match[2] || '').trim()
    const rule = store.findRuleBySlug(slug)
    if (!rule) {
      return sendJson(res, 404, { ok: false, error: `No webhook trigger registered for /hooks/${slug}` })
    }
    if (!rule.enabled) {
      return sendJson(res, 403, { ok: false, error: `Webhook /hooks/${slug} is disabled` })
    }

    let rawBody
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES)
    } catch (err) {
      return sendJson(res, err?.statusCode === 413 ? 413 : 400, { ok: false, error: err?.message || 'Body read failed' })
    }

    const lowerHeaders = {}
    for (const [k, v] of Object.entries(req.headers || {})) {
      lowerHeaders[k.toLowerCase()] = Array.isArray(v) ? v[0] : v
    }

    const auth = verifyWebhookRequest(rule, lowerHeaders, rawBody)
    if (!auth.ok) {
      return sendJson(res, 401, { ok: false, error: auth.error })
    }

    const rawText = rawBody.toString('utf8')
    let parsedPayload = undefined
    const contentType = String(lowerHeaders['content-type'] || '').toLowerCase()
    if (rawText.trim() && (contentType.includes('json') || rawText.trim().startsWith('{') || rawText.trim().startsWith('['))) {
      try {
        parsedPayload = JSON.parse(rawText)
      } catch {
        parsedPayload = undefined
      }
    }

    const provider = getWebhookProvider(rule.provider)
    const challengeRes = provider.handleChallenge?.(rule, { payload: parsedPayload, headers: lowerHeaders, rawText })
    if (challengeRes) {
      return sendJson(res, challengeRes.status || 200, challengeRes.body)
    }

    const deliveryKey = provider.detectDeliveryKey(lowerHeaders, parsedPayload)
    if (deliveryKey) {
      const dup = store.findDuplicateDelivery(rule.id, deliveryKey)
      if (dup) {
        return sendJson(res, 200, {
          ok: true,
          duplicate: true,
          delivery_id: dup.id,
          session_id: dup.session_id || null,
          status: dup.status,
        })
      }
    }

    const receivedAt = new Date().toISOString()
    const deliveryId = `del_${randomUUID().slice(0, 8)}`
    const routeInfo = { slug, subpath, query: Object.fromEntries(urlObj.searchParams.entries()) }
    const headersSummary = summarizeHeaders(lowerHeaders)

    const job = prepareWebhookJob({
      rule,
      deliveryId,
      payload: parsedPayload,
      rawText,
      headers: lowerHeaders,
      payloadPath: '',
      route: routeInfo,
      receivedAt,
    })

    const filterCheck = evaluateWebhookFilter(rule, {
      hook: rule,
      route: routeInfo,
      event_name: job.eventName,
      payload: parsedPayload,
      headers: lowerHeaders,
      extracted: job.extracted,
      correlation_key: job.correlationKey,
    })

    if (!filterCheck.pass) {
      store.recordDelivery({
        id: deliveryId,
        delivery_key: deliveryKey || '',
        rule_id: rule.id,
        rule_slug: rule.slug,
        rule_name: rule.name,
        event_name: job.eventName,
        correlation_key: job.correlationKey,
        received_at: receivedAt,
        finished_at: receivedAt,
        status: 'ignored',
        status_code: 200,
        source_ip: req.socket?.remoteAddress || '',
        headers_summary: headersSummary,
        payload_path: '',
        extracted_summary: job.extractedSummary.slice(0, 400),
        session_id: '',
        reply_preview: '',
        error: filterCheck.reason || 'Filtered out by rule',
      })
      return sendJson(res, 200, {
        ok: true,
        filtered: true,
        delivery_id: deliveryId,
        event_name: job.eventName || undefined,
        reason: filterCheck.reason,
      })
    }

    if (rule.session_mode === 'by_key' && !job.correlationKey && rule.on_missing_key === 'ignore') {
      const reason = 'Correlation key resolved empty and on_missing_key=ignore'
      store.recordDelivery({
        id: deliveryId,
        delivery_key: deliveryKey || '',
        rule_id: rule.id,
        rule_slug: rule.slug,
        rule_name: rule.name,
        event_name: job.eventName,
        correlation_key: '',
        received_at: receivedAt,
        finished_at: receivedAt,
        status: 'ignored',
        status_code: 200,
        source_ip: req.socket?.remoteAddress || '',
        headers_summary: headersSummary,
        payload_path: '',
        extracted_summary: job.extractedSummary.slice(0, 400),
        session_id: '',
        reply_preview: '',
        error: reason,
      })
      return sendJson(res, 200, {
        ok: true,
        ignored: true,
        delivery_id: deliveryId,
        event_name: job.eventName || undefined,
        reason,
      })
    }

    const payloadPath = store.archivePayload(deliveryId, rawText, parsedPayload, headersSummary, job.extracted)
    job.payloadPath = payloadPath
    job.promptText = prepareWebhookJob({ ...job, payloadPath }).promptText

    const queueKey = rule.session_mode === 'by_key' && job.correlationKey
      ? `${rule.id}:key:${job.correlationKey}`
      : rule.session_mode === 'pinned' && rule.pinned_session_id
        ? `pinned:${rule.pinned_session_id}`
        : `new:${deliveryId}`

    store.recordDelivery({
      id: deliveryId,
      delivery_key: deliveryKey || '',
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
      source_ip: req.socket?.remoteAddress || '',
      headers_summary: headersSummary,
      payload_path: payloadPath,
      extracted_summary: job.extractedSummary.slice(0, 800),
      session_id: '',
      merged_into: '',
      reply_preview: '',
      error: '',
    })

    // Enqueue asynchronously after returning HTTP 202 Accepted immediately
    setImmediate(() => {
      const enqueueFn = typeof dispatcher?.enqueue === 'function'
        ? dispatcher.enqueue.bind(dispatcher)
        : dispatcher.dispatch.bind(dispatcher)
      Promise.resolve(enqueueFn({ ...job, queueKey })).catch((err) => {
        logger?.warn?.(`webhook dispatch failed (${deliveryId}): ${err?.message || err}`)
      })
    })

    return sendJson(res, 202, {
      ok: true,
      accepted: true,
      queued: true,
      delivery_id: deliveryId,
      slug: rule.slug,
      event_name: job.eventName || undefined,
      correlation_key: job.correlationKey || undefined,
      payload_path: payloadPath,
    })
  }
}

export function startWebhookHttpServer(ctx, { store, dispatcher, logger, port, host = '127.0.0.1' }) {
  const listenPort = Number(port || process.env.WEBHOOK_PORT || 4095)
  const handler = createWebhookHttpHandler({ store, dispatcher, logger })
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      logger?.warn?.(`webhook HTTP unhandled error: ${err?.message || err}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal webhook receiver error' })
    })
  })

  server.listen(listenPort, host, () => {
    logger?.info?.(`webhook-triggers listening on http://${host}:${listenPort}/hooks/<slug>`)
  })
  server.on('error', (err) => {
    logger?.warn?.(`webhook-triggers server error on ${host}:${listenPort}: ${err?.message || err}`)
  })

  ctx?.effect?.(() => () => {
    try { server.close() } catch {}
  }, 'webhook-triggers: http server')

  return server
}
