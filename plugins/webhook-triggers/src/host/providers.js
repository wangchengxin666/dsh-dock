import {
  WEBHOOK_PRESETS,
  parseExtractFieldsSpec,
  resolveFallbackRaw,
  stringifyExtractedValue,
} from '../shared/model.js'

const PROVIDER_REGISTRY = new Map()

function firstHeader(headers, keys) {
  if (!headers) return ''
  for (const k of keys) {
    const v = headers[String(k).toLowerCase()]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function extractMappedFields(fieldsSpec, vars) {
  const out = {}
  for (const field of fieldsSpec) {
    const raw = resolveFallbackRaw(vars, field.path)
    const str = stringifyExtractedValue(raw, 1500)
    if (str !== '') out[field.label] = str
  }
  return out
}

function extractAdoFieldDiffs(payload) {
  const rawFields = payload?.resource?.fields
  if (!rawFields || typeof rawFields !== 'object') return []
  const diffs = []
  for (const [key, val] of Object.entries(rawFields)) {
    if (key === 'System.Rev' || key === 'System.Watermark' || key === 'System.ChangedDate') continue
    if (val && typeof val === 'object' && ('oldValue' in val || 'newValue' in val)) {
      const oldV = stringifyExtractedValue(val.oldValue, 200) || '(empty)'
      const newV = stringifyExtractedValue(val.newValue, 200) || '(empty)'
      if (oldV !== newV) diffs.push(`${key}: ${oldV} -> ${newV}`)
    }
  }
  return diffs.slice(0, 15)
}

function extractGithubLabels(payload) {
  const rawLabels = payload?.issue?.labels || payload?.pull_request?.labels
  if (!Array.isArray(rawLabels) || rawLabels.length === 0) return ''
  const names = rawLabels
    .map((l) => (typeof l === 'string' ? l : l?.name))
    .filter(Boolean)
    .slice(0, 12)
  return names.join(', ')
}

export function registerWebhookProvider(id, adapter) {
  const cleanId = String(id || '').trim().toLowerCase()
  if (!cleanId || !adapter || typeof adapter !== 'object') {
    throw new Error('registerWebhookProvider requires valid id and adapter')
  }
  PROVIDER_REGISTRY.set(cleanId, { id: cleanId, ...adapter })
}

export function getWebhookProvider(id) {
  const cleanId = String(id || '').trim().toLowerCase()
  return PROVIDER_REGISTRY.get(cleanId) || PROVIDER_REGISTRY.get('generic')
}

export function listWebhookProviders() {
  return [...PROVIDER_REGISTRY.values()].map((p) => p.id)
}

registerWebhookProvider('generic', {
  detectEventName(headers, payload) {
    const base = firstHeader(headers, ['x-webhook-event', 'x-github-event', 'x-gitlab-event']) ||
      (typeof payload?.eventType === 'string' ? payload.eventType.trim() : '') ||
      (typeof payload?.event === 'string' ? payload.event.trim() : '')
    const action = typeof payload?.action === 'string' ? payload.action.trim() : ''
    if (base && action && !base.endsWith(`.${action}`)) return `${base}.${action}`
    return base
  },
  detectDeliveryKey(headers, payload) {
    return firstHeader(headers, ['x-github-delivery', 'x-webhook-delivery', 'idempotency-key']) ||
      (typeof payload?.id === 'string' && payload.id.trim()) ||
      ''
  },
  extractCompactFields(rule, vars) {
    const spec = parseExtractFieldsSpec(rule?.extract_fields)
    if (spec.length > 0) return extractMappedFields(spec, vars)
    return {}
  },
})

registerWebhookProvider('github', {
  detectEventName(headers, payload) {
    const ghEvent = firstHeader(headers, ['x-github-event', 'x-webhook-event']) ||
      (typeof payload?.event === 'string' ? payload.event.trim() : '')
    const action = typeof payload?.action === 'string' ? payload.action.trim() : ''
    if (ghEvent && action) return `${ghEvent}.${action}`
    return ghEvent
  },
  detectDeliveryKey(headers, _payload) {
    return firstHeader(headers, ['x-github-delivery', 'x-webhook-delivery', 'idempotency-key'])
  },
  extractCompactFields(rule, vars) {
    const explicit = parseExtractFieldsSpec(rule?.extract_fields)
    const spec = explicit.length > 0 ? explicit : WEBHOOK_PRESETS.github.extract_fields
    const out = extractMappedFields(spec, vars)
    const labels = extractGithubLabels(vars?.payload)
    if (labels && !out.labels) out.labels = labels
    return out
  },
})

registerWebhookProvider('azure_devops', {
  detectEventName(headers, payload) {
    return (typeof payload?.eventType === 'string' && payload.eventType.trim()) ||
      firstHeader(headers, ['x-vss-event', 'x-webhook-event']) ||
      ''
  },
  detectDeliveryKey(headers, payload) {
    return firstHeader(headers, ['x-webhook-delivery', 'idempotency-key']) ||
      (typeof payload?.id === 'string' && payload.id.trim()) ||
      ''
  },
  extractCompactFields(rule, vars) {
    const explicit = parseExtractFieldsSpec(rule?.extract_fields)
    const spec = explicit.length > 0 ? explicit : WEBHOOK_PRESETS.azure_devops.extract_fields
    const out = extractMappedFields(spec, vars)
    const diffs = extractAdoFieldDiffs(vars?.payload)
    if (diffs.length > 0) out.changedFields = diffs
    return out
  },
})
