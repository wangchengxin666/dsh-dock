export const HOOK_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
export const VALID_PROVIDERS = ['generic', 'github', 'azure_devops']
export const VALID_AUTH_MODES = ['hmac_sha256', 'bearer', 'basic', 'both', 'open']
export const VALID_SESSION_MODES = ['new', 'pinned', 'by_key']
export const VALID_QUEUE_MODES = ['coalesce', 'fifo']
export const VALID_MISSING_KEY_MODES = ['new', 'ignore']
export const VALID_FILTER_OPS = ['eq', 'neq', 'in', 'not_in', 'contains', 'exists', 'not_exists', 'regex']

export function normalizeSlug(raw) {
  return String(raw || '').trim().toLowerCase()
}

export function normalizeEnum(value, allowed, fallback) {
  const clean = String(value || '').trim().toLowerCase()
  return allowed.includes(clean) ? clean : fallback
}

/**
 * Parse a JSON/expression path into property tokens, supporting quoted keys
 * with dots (e.g. `resource.fields['System.Title']`) and array indices (`labels[0].name`).
 */
export function parsePathSegments(pathExpr) {
  const raw = String(pathExpr || '').trim()
  if (!raw) return []

  const parts = []
  let i = 0
  while (i < raw.length) {
    if (raw[i] === '.') {
      i += 1
      continue
    }
    if (raw[i] === '[') {
      const close = raw.indexOf(']', i + 1)
      if (close === -1) break
      let inner = raw.slice(i + 1, close).trim()
      if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
        inner = inner.slice(1, -1)
      }
      if (inner !== '') parts.push(inner)
      i = close + 1
      continue
    }
    let end = i
    while (end < raw.length && raw[end] !== '.' && raw[end] !== '[') end += 1
    const token = raw.slice(i, end).trim()
    if (token !== '') parts.push(token)
    i = end
  }
  return parts
}

export function lookupRawPath(obj, expr) {
  if (!obj || typeof obj !== 'object' || !expr) return undefined
  let cur = obj
  for (const part of parsePathSegments(expr)) {
    if (cur == null || typeof cur !== 'object') return undefined
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      const idx = Number(part)
      if (idx < 0 || idx >= cur.length) return undefined
      cur = cur[idx]
    } else if (Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part]
    } else {
      return undefined
    }
  }
  return cur
}

export function stringifyExtractedValue(val, maxLen = 1500) {
  if (val === undefined || val === null) return ''
  let out
  if (typeof val === 'string') {
    out = val.trim()
  } else if (typeof val === 'number' || typeof val === 'boolean') {
    out = String(val)
  } else if (typeof val === 'object') {
    if (typeof val.displayName === 'string' && val.uniqueName) {
      out = `${val.displayName} <${val.uniqueName}>`
    } else if (typeof val.displayName === 'string') {
      out = val.displayName
    } else if (typeof val.login === 'string') {
      out = val.login
    } else if (typeof val.newValue !== 'undefined' && Object.keys(val).length <= 2) {
      out = String(val.newValue ?? '')
    } else {
      try { out = JSON.stringify(val) } catch { out = '' }
    }
  } else {
    out = String(val)
  }
  if (!out) return ''
  return maxLen > 0 && out.length > maxLen ? `${out.slice(0, maxLen)}…` : out
}

function resolveSingleRootExpr(rootVars, expr) {
  const trimmed = String(expr || '').trim()
  if (!trimmed) return undefined
  if (trimmed === 'payload_path') return rootVars.payload_path
  if (trimmed === 'payload_preview') return rootVars.payload_preview
  if (trimmed === 'event_name') return rootVars.event_name
  if (trimmed === 'correlation_key') return rootVars.correlation_key
  if (trimmed === 'extracted_summary') return rootVars.extracted_summary
  if (trimmed === 'hook.slug') return rootVars.hook?.slug
  if (trimmed === 'hook.name') return rootVars.hook?.name
  if (trimmed === 'delivery.id') return rootVars.delivery?.id
  if (trimmed.startsWith('payload.')) return lookupRawPath(rootVars.payload, trimmed.slice('payload.'.length))
  if (trimmed.startsWith('payload[')) return lookupRawPath(rootVars.payload, trimmed.slice('payload'.length))
  if (trimmed.startsWith('headers.')) {
    const sub = trimmed.slice('headers.'.length)
    const segs = parsePathSegments(sub)
    if (segs.length === 1) return rootVars.headers?.[segs[0].toLowerCase()]
    return lookupRawPath(rootVars.headers, sub.toLowerCase())
  }
  if (trimmed.startsWith('extracted.')) return lookupRawPath(rootVars.extracted, trimmed.slice('extracted.'.length))
  return lookupRawPath(rootVars, trimmed)
}

export function resolveFallbackRaw(vars, expr, { allowMissingFallback = true } = {}) {
  const candidates = allowMissingFallback ? String(expr || '').split('??') : [String(expr || '')]
  for (const cand of candidates) {
    const val = resolveSingleRootExpr(vars, cand)
    if (val !== undefined && val !== null && val !== '') return val
  }
  return undefined
}

export function lookupPath(obj, dotPath) {
  return stringifyExtractedValue(lookupRawPath(obj, dotPath), 0)
}

export function renderTemplateString(template, vars = {}) {
  const source = String(template || '')
  if (!source) return ''
  return source.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, expr) => {
    const raw = resolveFallbackRaw(vars, expr)
    return stringifyExtractedValue(raw, 0)
  })
}

export function parseExtractFieldsSpec(input) {
  if (Array.isArray(input)) {
    return input
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        label: String(item.label || item.key || '').trim(),
        path: String(item.path || item.expr || '').trim(),
      }))
      .filter((item) => item.label && item.path)
  }
  const lines = String(input || '').split(/\r?\n/)
  const out = []
  for (const line of lines) {
    const clean = line.trim()
    if (!clean || clean.startsWith('#')) continue
    const eq = clean.indexOf('=')
    if (eq === -1) {
      const colon = clean.indexOf(':')
      if (colon === -1) continue
      const label = clean.slice(0, colon).trim()
      const path = clean.slice(colon + 1).trim()
      if (label && path) out.push({ label, path })
      continue
    }
    const label = clean.slice(0, eq).trim()
    const path = clean.slice(eq + 1).trim()
    if (label && path) out.push({ label, path })
  }
  return out
}

export function formatExtractFieldsText(list) {
  return parseExtractFieldsSpec(list).map((f) => `${f.label} = ${f.path}`).join('\n')
}

export function parseFilterRulesSpec(input) {
  if (Array.isArray(input)) {
    return input
      .filter((r) => r && typeof r === 'object')
      .map((r) => ({
        path: String(r.path || '').trim(),
        op: normalizeEnum(r.op, VALID_FILTER_OPS, 'eq'),
        value: r.value === undefined || r.value === null ? '' : String(r.value),
      }))
      .filter((r) => r.path)
  }
  const text = String(input || '').trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      return parseFilterRulesSpec(JSON.parse(text))
    } catch {
      return []
    }
  }
  const out = []
  const opMap = [
    ['!==', 'neq'],
    ['!=', 'neq'],
    ['===', 'eq'],
    ['==', 'eq'],
    ['=', 'eq'],
    [' not_in ', 'not_in'],
    [' in ', 'in'],
    [' contains ', 'contains'],
    [' regex ', 'regex'],
    ['~=', 'regex'],
  ]
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean || clean.startsWith('#')) continue
    if (clean.endsWith(' exists')) {
      out.push({ path: clean.slice(0, -' exists'.length).trim(), op: 'exists', value: '' })
      continue
    }
    if (clean.endsWith(' not_exists')) {
      out.push({ path: clean.slice(0, -' not_exists'.length).trim(), op: 'not_exists', value: '' })
      continue
    }
    let matched = false
    for (const [token, op] of opMap) {
      const idx = clean.indexOf(token)
      if (idx > 0) {
        const path = clean.slice(0, idx).trim()
        let val = clean.slice(idx + token.length).trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1)
        }
        if (path) out.push({ path, op, value: val })
        matched = true
        break
      }
    }
    if (!matched && clean) {
      out.push({ path: clean, op: 'exists', value: '' })
    }
  }
  return out
}

export function formatFilterRulesText(list) {
  return parseFilterRulesSpec(list).map((r) => {
    if (r.op === 'exists' || r.op === 'not_exists') return `${r.path} ${r.op}`
    if (r.op === 'eq') return `${r.path} == ${r.value}`
    if (r.op === 'neq') return `${r.path} != ${r.value}`
    return `${r.path} ${r.op} ${r.value}`
  }).join('\n')
}

function wildcardToRegex(pattern) {
  const escaped = String(pattern || '').trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`, 'i')
}

export function evaluateWebhookFilter(rule, context = {}) {
  const allowedEvents = String(rule?.event_types || '')
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)

  if (allowedEvents.length > 0) {
    const eventName = String(context.event_name || '').trim()
    const matchedEvent = eventName && allowedEvents.some((pat) => wildcardToRegex(pat).test(eventName))
    if (!matchedEvent) {
      return {
        pass: false,
        reason: `Event "${eventName || 'unknown'}" did not match event_types (${allowedEvents.join(', ')})`,
      }
    }
  }

  const filterRules = parseFilterRulesSpec(rule?.filter_rules)
  for (const cond of filterRules) {
    const raw = resolveFallbackRaw(context, cond.path, { allowMissingFallback: false })
    const exists = raw !== undefined && raw !== null && raw !== ''
    const actualStr = stringifyExtractedValue(raw, 0)
    const target = String(cond.value || '')

    if (cond.op === 'exists' && !exists) {
      return { pass: false, reason: `Filter failed: ${cond.path} missing` }
    }
    if (cond.op === 'not_exists' && exists) {
      return { pass: false, reason: `Filter failed: ${cond.path} exists` }
    }
    if (cond.op === 'eq' && actualStr !== target) {
      return { pass: false, reason: `Filter failed: ${cond.path} ("${actualStr}") != "${target}"` }
    }
    if (cond.op === 'neq' && exists && actualStr === target) {
      return { pass: false, reason: `Filter rejected: ${cond.path} == "${target}"` }
    }
    if (cond.op === 'contains' && !actualStr.toLowerCase().includes(target.toLowerCase())) {
      return { pass: false, reason: `Filter failed: ${cond.path} does not contain "${target}"` }
    }
    if (cond.op === 'in') {
      const allowedVals = target.split(',').map((s) => s.trim()).filter(Boolean)
      if (!allowedVals.includes(actualStr)) {
        return { pass: false, reason: `Filter failed: ${cond.path} ("${actualStr}") not in [${allowedVals.join(', ')}]` }
      }
    }
    if (cond.op === 'not_in') {
      const blockedVals = target.split(',').map((s) => s.trim()).filter(Boolean)
      if (exists && blockedVals.includes(actualStr)) {
        return { pass: false, reason: `Filter rejected: ${cond.path} ("${actualStr}") in blocked list` }
      }
    }
    if (cond.op === 'regex') {
      try {
        if (!new RegExp(target, 'i').test(actualStr)) {
          return { pass: false, reason: `Filter failed: ${cond.path} did not match /${target}/` }
        }
      } catch {
        return { pass: false, reason: `Invalid regex in filter: ${target}` }
      }
    }
  }

  return { pass: true }
}

export function resolveCorrelationKey(rule, context = {}) {
  const mode = normalizeEnum(rule?.session_mode, VALID_SESSION_MODES, 'new')
  if (mode !== 'by_key') return ''
  const tpl = String(rule?.session_key_template || '').trim()
  if (!tpl) return ''
  return renderTemplateString(tpl, context).trim().slice(0, 180)
}

export function formatExtractedSummary(extracted) {
  if (!extracted || typeof extracted !== 'object') return ''
  const lines = []
  for (const [k, v] of Object.entries(extracted)) {
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v)) {
      if (v.length === 0) continue
      lines.push(`- ${k}:`)
      for (const entry of v.slice(0, 20)) {
        lines.push(`  - ${typeof entry === 'string' ? entry : JSON.stringify(entry)}`)
      }
    } else if (typeof v === 'object') {
      lines.push(`- ${k}: ${JSON.stringify(v)}`)
    } else {
      const str = String(v)
      if (str.includes('\n')) {
        lines.push(`- ${k}:\n${str.split('\n').map((l) => `  ${l}`).join('\n')}`)
      } else {
        lines.push(`- ${k}: ${str}`)
      }
    }
  }
  return lines.join('\n')
}

export function renderPromptTemplate(template, vars = {}) {
  const summaryText = vars.extracted_summary ?? formatExtractedSummary(vars.extracted)
  const mergedVars = { ...vars, extracted_summary: summaryText }
  const source = String(template || '').trim()
  if (!source) {
    return [
      `Webhook event triggered: ${vars.hook?.name || vars.hook?.slug || 'unknown'} (/hooks/${vars.hook?.slug || ''})`,
      vars.event_name ? `Event: ${vars.event_name}` : '',
      vars.correlation_key ? `Entity Key: ${vars.correlation_key}` : '',
      vars.delivery?.id ? `Delivery ID: ${vars.delivery.id}` : '',
      summaryText ? `Extracted Key Fields:\n${summaryText}` : '',
      !summaryText && vars.payload_preview ? `Payload preview:\n\`\`\`json\n${vars.payload_preview}\n\`\`\`` : '',
      vars.payload_path ? `Full raw payload saved at: ${vars.payload_path}` : '',
    ].filter(Boolean).join('\n\n')
  }

  return renderTemplateString(source, mergedVars)
}

export function renderCoalescedPrompt(rule, jobs = []) {
  if (!Array.isArray(jobs) || jobs.length === 0) return ''
  if (jobs.length === 1) return jobs[0].promptText

  const lead = jobs[0]
  const lines = [
    `[Coalesced Webhook Batch: ${jobs.length} queued updates combined for ${lead.correlationKey || rule?.name || rule?.slug}]`,
    `Hook: ${rule?.name || rule?.slug || 'unknown'} (/hooks/${rule?.slug || ''})`,
    `While the previous turn was busy, ${jobs.length} updates arrived in chronological order:`,
    '',
  ]
  jobs.forEach((job, idx) => {
    const summary = formatExtractedSummary(job.extracted) || job.promptText
    lines.push(`### Update ${idx + 1}/${jobs.length} · ${job.deliveryId} (${job.eventName || 'event'} @ ${job.receivedAt || ''})`)
    lines.push(summary)
    if (job.payloadPath) lines.push(`Raw payload: ${job.payloadPath}`)
    lines.push('')
  })
  lines.push('Review the chronological updates above and respond cleanly based on the latest state.')
  return lines.join('\n')
}

export const WEBHOOK_PRESETS = {
  generic: {
    id: 'generic',
    provider: 'generic',
    auth_mode: 'hmac_sha256',
    auth_username: '',
    session_mode: 'new',
    session_key_template: '',
    on_missing_key: 'new',
    queue_mode: 'coalesce',
    event_types: '',
    filter_rules: [],
    extract_fields: [],
    prompt_template: '',
  },
  github: {
    id: 'github',
    provider: 'github',
    auth_mode: 'hmac_sha256',
    auth_username: '',
    session_mode: 'by_key',
    session_key_template: 'gh:{{payload.repository.full_name}}#{{payload.issue.number ?? payload.pull_request.number}}',
    on_missing_key: 'ignore',
    queue_mode: 'coalesce',
    event_types: 'issues.opened, issues.reopened, issues.edited, issue_comment.created, pull_request.opened, pull_request.synchronize',
    filter_rules: [
      { path: 'payload.sender.type', op: 'neq', value: 'Bot' },
    ],
    extract_fields: [
      { label: 'repo', path: 'payload.repository.full_name' },
      { label: 'number', path: 'payload.issue.number ?? payload.pull_request.number' },
      { label: 'title', path: 'payload.issue.title ?? payload.pull_request.title' },
      { label: 'state', path: 'payload.issue.state ?? payload.pull_request.state' },
      { label: 'sender', path: 'payload.sender.login' },
      { label: 'url', path: 'payload.comment.html_url ?? payload.issue.html_url ?? payload.pull_request.html_url' },
      { label: 'body', path: 'payload.comment.body ?? payload.issue.body ?? payload.pull_request.body' },
    ],
    prompt_template: '',
  },
  azure_devops: {
    id: 'azure_devops',
    provider: 'azure_devops',
    auth_mode: 'basic',
    auth_username: 'ado-hook',
    session_mode: 'by_key',
    session_key_template: "ado:{{payload.resource.revision.fields['System.TeamProject'] ?? payload.resourceContainers.project.id}}#{{payload.resource.workItemId ?? payload.resource.revision.id ?? payload.resource.id}}",
    on_missing_key: 'new',
    queue_mode: 'coalesce',
    event_types: 'workitem.created, workitem.updated, workitem.commented',
    filter_rules: [],
    extract_fields: [
      { label: 'project', path: "payload.resource.revision.fields['System.TeamProject'] ?? payload.resource.fields['System.TeamProject']" },
      { label: 'workItemId', path: 'payload.resource.workItemId ?? payload.resource.revision.id ?? payload.resource.id' },
      { label: 'type', path: "payload.resource.revision.fields['System.WorkItemType'] ?? payload.resource.fields['System.WorkItemType']" },
      { label: 'title', path: "payload.resource.revision.fields['System.Title'] ?? payload.resource.fields['System.Title'].newValue ?? payload.resource.fields['System.Title']" },
      { label: 'state', path: "payload.resource.revision.fields['System.State'] ?? payload.resource.fields['System.State'].newValue ?? payload.resource.fields['System.State']" },
      { label: 'assignedTo', path: "payload.resource.revision.fields['System.AssignedTo'] ?? payload.resource.fields['System.AssignedTo'].newValue ?? payload.resource.fields['System.AssignedTo']" },
      { label: 'comment', path: 'payload.resource.comment ?? payload.detailedMessage.text ?? payload.message.text' },
      { label: 'url', path: 'payload.resource._links.html.href ?? payload.resource.url' },
    ],
    prompt_template: '',
  },
}
