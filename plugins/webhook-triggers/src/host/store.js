import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import {
  HOOK_SLUG_RE,
  VALID_AUTH_MODES,
  VALID_MISSING_KEY_MODES,
  VALID_PROVIDERS,
  VALID_QUEUE_MODES,
  VALID_SESSION_MODES,
  normalizeEnum,
  normalizeSlug,
  parseExtractFieldsSpec,
  parseFilterRulesSpec,
} from '../shared/model.js'

const MAX_DELIVERIES = 100
const MAX_CORRELATED_SESSIONS = 200

function atomicWriteJson(filePath, data) {
  mkdirSync(join(filePath, '..'), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, filePath)
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

export function generateWebhookSecret() {
  return `whsec_${randomBytes(24).toString('hex')}`
}

export function makeCorrelationMapKey(ruleId, correlationKey) {
  return `${String(ruleId || '').trim()}::${String(correlationKey || '').trim()}`
}

export function createWebhookStore(options = {}) {
  const env = options.env || process.env
  const homeDir = options.homeDir || env.HOME || os.homedir()
  const sandboxDir = options.sandboxDir || join(homeDir, '.dsh-sandbox')
  const webhooksDir = options.webhooksDir || env.WEBHOOK_STORE_DIR || join(sandboxDir, 'webhooks')
  const rulesPath = join(webhooksDir, 'webhooks.json')
  const deliveriesPath = join(webhooksDir, 'deliveries.json')
  const sessionsPath = join(webhooksDir, 'sessions.json')
  const payloadsDir = join(webhooksDir, 'payloads')

  mkdirSync(payloadsDir, { recursive: true })

  function readRulesDoc() {
    const doc = readJsonSafe(rulesPath, { version: 1, rules: [] })
    const rules = Array.isArray(doc?.rules) ? doc.rules.filter((r) => r && typeof r === 'object') : []
    return { version: 1, rules }
  }

  function writeRulesDoc(rules) {
    atomicWriteJson(rulesPath, {
      version: 1,
      updated_at: new Date().toISOString(),
      rules,
    })
  }

  function readDeliveriesDoc() {
    const doc = readJsonSafe(deliveriesPath, { version: 1, deliveries: [] })
    const deliveries = Array.isArray(doc?.deliveries)
      ? doc.deliveries.filter((d) => d && typeof d === 'object')
      : []
    return { version: 1, deliveries }
  }

  function writeDeliveriesDoc(deliveries) {
    atomicWriteJson(deliveriesPath, {
      version: 1,
      updated_at: new Date().toISOString(),
      deliveries: deliveries.slice(0, MAX_DELIVERIES),
    })
  }

  function readSessionsDoc() {
    const doc = readJsonSafe(sessionsPath, { version: 1, sessions: [] })
    const sessions = Array.isArray(doc?.sessions)
      ? doc.sessions.filter((s) => s && typeof s === 'object')
      : []
    return { version: 1, sessions }
  }

  function writeSessionsDoc(sessions) {
    atomicWriteJson(sessionsPath, {
      version: 1,
      updated_at: new Date().toISOString(),
      sessions: sessions.slice(0, MAX_CORRELATED_SESSIONS),
    })
  }

  function readSandboxOrigin() {
    const info = readJsonSafe(join(sandboxDir, 'info.json'), {})
    const publicOrigin = String(info?.public_origin || env.SANDBOX_PUBLIC_ORIGIN || 'http://localhost:8080').replace(/\/+$/, '')
    return { publicOrigin, hooksBaseUrl: `${publicOrigin}/hooks` }
  }

  function formatRule(rule, includeSecret = true) {
    const { hooksBaseUrl } = readSandboxOrigin()
    return {
      provider: 'generic',
      auth_username: '',
      session_mode: 'new',
      pinned_session_id: '',
      session_key_template: '',
      on_missing_key: 'new',
      queue_mode: 'coalesce',
      event_types: '',
      filter_rules: [],
      extract_fields: [],
      ...rule,
      endpoint_url: `${hooksBaseUrl}/${rule.slug}`,
      secret: includeSecret ? rule.secret : `whsec_...${String(rule.secret || '').slice(-4)}`,
    }
  }

  function listRules({ includeSecret = true } = {}) {
    return readRulesDoc().rules.map((r) => formatRule(r, includeSecret))
  }

  function findRuleBySlug(slug) {
    const clean = normalizeSlug(slug)
    const found = readRulesDoc().rules.find((r) => r.slug === clean)
    return found ? formatRule(found, true) : null
  }

  function findRuleById(id) {
    const found = readRulesDoc().rules.find((r) => r.id === id)
    return found ? formatRule(found, true) : null
  }

  function saveRule(input = {}) {
    const slug = normalizeSlug(input.slug)
    if (!HOOK_SLUG_RE.test(slug)) {
      return { ok: false, status: 400, error: 'Webhook slug must match ^[a-z0-9][a-z0-9_-]{0,47}$' }
    }

    const rules = readRulesDoc().rules
    const existingIdx = rules.findIndex((r) => (input.id && r.id === input.id) || r.slug === slug)
    if (existingIdx >= 0 && input.id && rules[existingIdx].slug !== slug && rules.some((r) => r.slug === slug)) {
      return { ok: false, status: 409, error: `Slug already in use: ${slug}` }
    }

    const now = new Date().toISOString()
    const prev = existingIdx >= 0 ? rules[existingIdx] : null
    const cleanCallback = String(input.callback_url ?? prev?.callback_url ?? '').trim()
    if (cleanCallback && !/^https?:\/\/\S+$/i.test(cleanCallback)) {
      return { ok: false, status: 400, error: 'callback_url must be an http:// or https:// URL' }
    }

    const provider = normalizeEnum(input.provider ?? prev?.provider, VALID_PROVIDERS, 'generic')
    const authMode = normalizeEnum(input.auth_mode ?? prev?.auth_mode, VALID_AUTH_MODES, 'hmac_sha256')
    const sessionMode = normalizeEnum(input.session_mode ?? prev?.session_mode, VALID_SESSION_MODES, 'new')
    const queueMode = normalizeEnum(input.queue_mode ?? prev?.queue_mode, VALID_QUEUE_MODES, 'coalesce')
    const onMissingKey = normalizeEnum(input.on_missing_key ?? prev?.on_missing_key, VALID_MISSING_KEY_MODES, 'new')

    const record = {
      id: prev?.id || `wh_${randomUUID().slice(0, 8)}`,
      slug,
      name: String(input.name ?? prev?.name ?? slug).trim() || slug,
      provider,
      enabled: input.enabled === undefined ? (prev?.enabled ?? true) : Boolean(input.enabled),
      auth_mode: authMode,
      auth_username: String(input.auth_username ?? prev?.auth_username ?? '').trim(),
      secret: String(input.secret || '').trim() || prev?.secret || generateWebhookSecret(),
      prompt_template: String(input.prompt_template ?? prev?.prompt_template ?? ''),
      cwd: String(input.cwd || prev?.cwd || join(homeDir, 'default-workspace')).trim(),
      session_mode: sessionMode,
      pinned_session_id: sessionMode === 'pinned' ? String(input.pinned_session_id ?? prev?.pinned_session_id ?? '').trim() : '',
      session_key_template: sessionMode === 'by_key' ? String(input.session_key_template ?? prev?.session_key_template ?? '').trim() : '',
      on_missing_key: onMissingKey,
      queue_mode: queueMode,
      event_types: String(input.event_types ?? prev?.event_types ?? '').trim(),
      filter_rules: input.filter_rules !== undefined ? parseFilterRulesSpec(input.filter_rules) : parseFilterRulesSpec(prev?.filter_rules),
      extract_fields: input.extract_fields !== undefined ? parseExtractFieldsSpec(input.extract_fields) : parseExtractFieldsSpec(prev?.extract_fields),
      callback_url: cleanCallback,
      created_at: prev?.created_at || now,
      updated_at: now,
    }

    if (existingIdx >= 0) rules[existingIdx] = record
    else rules.unshift(record)
    writeRulesDoc(rules)
    return { ok: true, rule: formatRule(record, true) }
  }

  function rotateSecret({ id, slug }) {
    const rules = readRulesDoc().rules
    const rule = rules.find((r) => (id && r.id === id) || (slug && r.slug === normalizeSlug(slug)))
    if (!rule) return { ok: false, status: 404, error: 'Webhook rule not found' }
    rule.secret = generateWebhookSecret()
    rule.updated_at = new Date().toISOString()
    writeRulesDoc(rules)
    return { ok: true, rule: formatRule(rule, true) }
  }

  function deleteRule({ id, slug }) {
    const rules = readRulesDoc().rules
    const cleanSlug = slug ? normalizeSlug(slug) : ''
    const removed = rules.find((r) => (id && r.id === id) || (cleanSlug && r.slug === cleanSlug))
    if (!removed) {
      return { ok: false, status: 404, error: 'Webhook rule not found' }
    }
    const next = rules.filter((r) => r !== removed)
    writeRulesDoc(next)

    const sessions = readSessionsDoc().sessions.filter((s) => s.rule_id !== removed.id)
    writeSessionsDoc(sessions)
    return { ok: true }
  }

  function getCorrelatedSession(ruleId, correlationKey) {
    const mapKey = makeCorrelationMapKey(ruleId, correlationKey)
    return readSessionsDoc().sessions.find((s) => s.key === mapKey) || null
  }

  function upsertCorrelatedSession({ ruleId, ruleSlug, correlationKey, sessionId, title = '', deliveryId = '' }) {
    const cleanCorr = String(correlationKey || '').trim()
    if (!ruleId || !cleanCorr || !sessionId) return null
    const mapKey = makeCorrelationMapKey(ruleId, cleanCorr)
    const now = new Date().toISOString()
    const sessions = readSessionsDoc().sessions
    const idx = sessions.findIndex((s) => s.key === mapKey)
    const prev = idx >= 0 ? sessions[idx] : null
    const entry = {
      key: mapKey,
      rule_id: ruleId,
      rule_slug: ruleSlug || prev?.rule_slug || '',
      correlation_key: cleanCorr,
      session_id: sessionId,
      title: String(title || prev?.title || cleanCorr).slice(0, 140),
      hit_count: (prev?.hit_count || 0) + 1,
      last_delivery_id: deliveryId || prev?.last_delivery_id || '',
      created_at: prev?.created_at || now,
      last_delivery_at: now,
    }
    if (idx >= 0) sessions.splice(idx, 1)
    sessions.unshift(entry)
    writeSessionsDoc(sessions)
    return entry
  }

  function listCorrelatedSessions(limit = 50) {
    return readSessionsDoc().sessions.slice(0, Math.min(Math.max(Number(limit) || 50, 1), MAX_CORRELATED_SESSIONS))
  }

  function unbindCorrelatedSession({ key, ruleId, correlationKey, sessionId } = {}) {
    const targetKey = key || (ruleId && correlationKey ? makeCorrelationMapKey(ruleId, correlationKey) : '')
    const sessions = readSessionsDoc().sessions
    const next = sessions.filter((s) => {
      if (targetKey && s.key === targetKey) return false
      if (sessionId && s.session_id === sessionId) return false
      return true
    })
    if (next.length === sessions.length) {
      return { ok: false, status: 404, error: 'Correlated session binding not found' }
    }
    writeSessionsDoc(next)
    return { ok: true }
  }

  function listDeliveries(limit = 40) {
    return readDeliveriesDoc().deliveries.slice(0, Math.min(Math.max(Number(limit) || 40, 1), MAX_DELIVERIES))
  }

  function findDuplicateDelivery(ruleId, deliveryKey) {
    if (!deliveryKey) return null
    return readDeliveriesDoc().deliveries.find(
      (d) => d.rule_id === ruleId && d.delivery_key === deliveryKey && d.status !== 'failed',
    ) || null
  }

  function archivePayload(deliveryId, rawText, parsedPayload, headersSummary, extractedFields = undefined) {
    mkdirSync(payloadsDir, { recursive: true })
    const filePath = join(payloadsDir, `${deliveryId}.json`)
    const doc = {
      delivery_id: deliveryId,
      saved_at: new Date().toISOString(),
      headers: headersSummary,
      extracted: extractedFields && Object.keys(extractedFields).length > 0 ? extractedFields : undefined,
      payload: parsedPayload !== undefined ? parsedPayload : null,
      raw_text: parsedPayload === undefined ? rawText : undefined,
    }
    atomicWriteJson(filePath, doc)
    return filePath
  }

  function readArchivedPayload(payloadPath) {
    if (!payloadPath || !existsSync(payloadPath)) return null
    return readJsonSafe(payloadPath, null)
  }

  function recordDelivery(entry) {
    const doc = readDeliveriesDoc()
    const idx = doc.deliveries.findIndex((d) => d.id === entry.id)
    if (idx >= 0) {
      doc.deliveries[idx] = { ...doc.deliveries[idx], ...entry }
    } else {
      doc.deliveries.unshift(entry)
    }
    if (doc.deliveries.length > MAX_DELIVERIES) {
      const evicted = doc.deliveries.slice(MAX_DELIVERIES)
      for (const old of evicted) {
        if (old?.payload_path) {
          try { unlinkSync(old.payload_path) } catch {}
        }
      }
      doc.deliveries = doc.deliveries.slice(0, MAX_DELIVERIES)
    }
    writeDeliveriesDoc(doc.deliveries)
    return doc.deliveries.find((d) => d.id === entry.id) || entry
  }

  function getSnapshot(optionsSnapshot = {}) {
    const { hooksBaseUrl } = readSandboxOrigin()
    return {
      webhooks_base_url: hooksBaseUrl,
      listener_port: Number(optionsSnapshot.listenerPort || env.WEBHOOK_PORT || 4095),
      rules: listRules({ includeSecret: true }),
      deliveries: listDeliveries(50),
      sessions: listCorrelatedSessions(50),
      updated_at: new Date().toISOString(),
    }
  }

  return {
    webhooksDir,
    listRules,
    findRuleBySlug,
    findRuleById,
    saveRule,
    rotateSecret,
    deleteRule,
    getCorrelatedSession,
    upsertCorrelatedSession,
    listCorrelatedSessions,
    unbindCorrelatedSession,
    listDeliveries,
    findDuplicateDelivery,
    archivePayload,
    readArchivedPayload,
    recordDelivery,
    getSnapshot,
  }
}
