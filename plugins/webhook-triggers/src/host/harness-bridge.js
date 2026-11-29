import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { WEBHOOK_PRESETS } from '../shared/model.js'

const GLOBAL_DSH_NM = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'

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

export const WEBHOOK_TOOL_NAMES = [
  'webhook_list',
  'webhook_create',
  'webhook_recent_deliveries',
  'webhook_sessions',
]

export function buildWebhookSkillMarkdown() {
  return [
    '---',
    'name: webhook-triggers',
    'description: Configure inbound HTTP webhook endpoints at /hooks/<slug>, verify signatures (HMAC-SHA256, Bearer, HTTP Basic for Azure DevOps), filter events, extract compact fields, correlate sessions by payload key, and coalesce burst queues.',
    'whenToUse: The user asks to expose a webhook URL for GitHub, Azure DevOps, CI/CD, or custom scripts, inspect webhook deliveries, or reset correlated Issue/WorkItem sessions.',
    '---',
    '',
    '# Webhook Triggers',
    '',
    'Caddy forwards `/hooks/<slug>` (and optional `/hooks/<slug>/<subpath>`) directly to `127.0.0.1:4095`.',
    'Supported authentication modes: `hmac_sha256` (GitHub), `basic` (Azure DevOps Service Hooks), `bearer`, `both`, and `open`.',
    'Key capabilities:',
    '- **Event & condition filtering**: drop noise (`event_types`, `filter_rules` like `payload.sender.type != Bot`) cleanly before waking the LLM.',
    '- **Compact field extraction**: `extract_fields` pulls only important fields & ADO diffs instead of stuffing large JSON payloads into context (`{{payload_path}}` keeps raw payload archived).',
    '- **Payload session correlation (`by_key`) + coalescing queue**: keep persistent DSH context per Issue/WorkItem key (`gh:{{payload.repository.full_name}}#{{payload.issue.number}}`, `ado:...`), queue concurrent deliveries per key, and coalesce bursts into a single chronological prompt.',
  ].join('\n')
}

export function wireHarnessRuntime(ctx, store, { logger } = {}) {
  ctx.inject(['skills'], (skillCtx) => {
    let invalidated = false
    const unregister = skillCtx.skills.registerProvider({
      name: 'webhook-triggers',
      list() {
        return [{
          name: 'webhook-triggers',
          description: 'Create GitHub / Azure DevOps / custom /hooks/<slug> triggers with payload session correlation, filtering, field extraction, and coalescing queues.',
          whenToUse: 'Use when setting up inbound webhooks, configuring GitHub/Azure DevOps integrations, or debugging deliveries/sessions.',
          locator: 'plugin://webhook-triggers/guide',
        }]
      },
      get() {
        return { content: buildWebhookSkillMarkdown() }
      },
    })
    skillCtx.effect(() => {
      if (!invalidated) {
        invalidated = true
        skillCtx.skills.invalidate?.()
      }
      return () => { try { unregister?.() } catch {} }
    }, 'webhook-triggers: skill')
  })

  ctx.inject(['tools'], (toolCtx) => {
    const disposers = []
    let disposed = false

    ;(async () => {
      const toolsMod = await importDshPkg('dsh-tools', '@deepseek-ai/dsh-tools')
      const defineTool = toolsMod?.defineTool || ((spec) => spec)
      if (disposed) return

      const reg = (spec) => {
        const d = toolCtx.tools.register(defineTool(spec))
        if (typeof d === 'function') disposers.push(d)
      }

      reg({
        name: 'webhook_list',
        description: 'List all configured inbound webhook rules and their public /hooks/<slug> endpoints.',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, val) => {
            if (!val?.ok) return [{ type: 'text', text: 'Failed to list webhooks.' }]
            const rules = val.rules || []
            if (rules.length === 0) return [{ type: 'text', text: 'No webhooks configured yet.' }]
            const lines = rules.map((r) => `- ${r.slug} [${r.provider || 'generic'}/${r.auth_mode}, session=${r.session_mode}, queue=${r.queue_mode || 'coalesce'}] -> ${r.endpoint_url}`)
            return [{ type: 'text', text: `Configured Webhooks (${rules.length}):\n${lines.join('\n')}` }]
          },
        },
        async execute() {
          const rules = store.listRules({ includeSecret: false })
          return { ok: true, rules }
        },
        presentCall: () => ({ card: 'generic', title: 'List webhook triggers', kind: 'other' }),
      })

      reg({
        name: 'webhook_create',
        description: 'Create or update an inbound webhook rule mounted at /hooks/<slug>. Supports preset ("github" or "azure_devops"), event filtering, field extraction, payload session correlation (by_key), and coalescing queue.',
        parameters: {
          slug: { type: 'string', required: true, description: 'URL slug matching [a-z0-9_-]+ (mounted at /hooks/<slug>).' },
          preset: { type: 'string', description: 'Optional platform preset to populate defaults: generic, github, azure_devops.' },
          name: { type: 'string', description: 'Human-readable display name.' },
          provider: { type: 'string', description: 'Provider adapter: generic, github, azure_devops.' },
          auth_mode: { type: 'string', description: 'One of: hmac_sha256, bearer, basic, both, open.' },
          auth_username: { type: 'string', description: 'Username for HTTP Basic auth (e.g. Azure DevOps Service Hooks).' },
          prompt_template: { type: 'string', description: 'Optional instruction template with {{extracted_summary}}, {{payload_path}}, {{payload.*}}.' },
          session_mode: { type: 'string', description: 'new (fresh per event), pinned (reuse pinned_session_id), or by_key (correlate per Issue/WorkItem).' },
          session_key_template: { type: 'string', description: 'Key template when session_mode=by_key (e.g. gh:{{payload.repository.full_name}}#{{payload.issue.number}}).' },
          on_missing_key: { type: 'string', description: 'Fallback when by_key resolves empty: new (default) or ignore.' },
          queue_mode: { type: 'string', description: 'Same-key queuing behavior: coalesce (default, merges queued bursts) or fifo.' },
          event_types: { type: 'string', description: 'Comma-separated event allowlist (e.g. issues.opened, workitem.updated).' },
          filter_rules: { type: 'string', description: 'Optional newline-separated conditions (e.g. payload.sender.type != Bot).' },
          extract_fields: { type: 'string', description: 'Optional key=path lines for compact context extraction.' },
          callback_url: { type: 'string', description: 'Optional HTTP URL to POST completion status and reply preview.' },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, val) => {
            if (!val?.ok) return [{ type: 'text', text: `Failed to save webhook: ${val?.error || 'unknown error'}` }]
            const r = val.rule
            return [{
              type: 'text',
              text: `Webhook "/hooks/${r.slug}" saved (${r.provider}/${r.auth_mode}, session=${r.session_mode}, queue=${r.queue_mode}).\nEndpoint: ${r.endpoint_url}\nSecret: ${r.secret}`,
            }]
          },
        },
        async execute(args) {
          const presetKey = String(args?.preset || '').trim().toLowerCase()
          const preset = WEBHOOK_PRESETS[presetKey] || {}
          return store.saveRule({
            ...preset,
            ...Object.fromEntries(Object.entries(args || {}).filter(([, v]) => v !== undefined && v !== '')),
            slug: args?.slug,
          })
        },
        presentCall: (args) => ({ card: 'generic', title: `Create webhook /hooks/${args?.slug || ''}`, kind: 'other' }),
      })

      reg({
        name: 'webhook_recent_deliveries',
        description: 'Inspect recent webhook deliveries, status (queued/running/completed/merged/ignored/failed), correlation keys, session IDs, and reply previews.',
        parameters: {
          limit: { type: 'number', description: 'Max number of recent deliveries to return (default 15).' },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, val) => {
            if (!val?.ok) return [{ type: 'text', text: 'Failed to load deliveries.' }]
            const items = val.deliveries || []
            if (items.length === 0) return [{ type: 'text', text: 'No webhook deliveries recorded yet.' }]
            return [{
              type: 'text',
              text: items.map((d) => `- ${d.id} [/hooks/${d.rule_slug}${d.event_name ? `:${d.event_name}` : ''}] ${d.status}${d.correlation_key ? ` (${d.correlation_key})` : ''} @ ${d.received_at}${d.session_id ? ` · session=${d.session_id}` : ''}`).join('\n'),
            }]
          },
        },
        async execute(args) {
          return { ok: true, deliveries: store.listDeliveries(args?.limit || 15) }
        },
        presentCall: () => ({ card: 'generic', title: 'Inspect recent webhook deliveries', kind: 'other' }),
      })

      reg({
        name: 'webhook_sessions',
        description: 'List or unbind persistent entity-correlated webhook sessions (e.g. GitHub Issues / Azure DevOps WorkItems).',
        parameters: {
          action: { type: 'string', description: 'list (default) or unbind.' },
          correlation_key: { type: 'string', description: 'Correlation key to unbind when action=unbind.' },
          session_id: { type: 'string', description: 'Session ID to unbind when action=unbind.' },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, val) => {
            if (!val?.ok) return [{ type: 'text', text: val?.error || 'Failed to handle webhook sessions.' }]
            if (val.unbound) return [{ type: 'text', text: 'Correlated session binding removed; next event will start a fresh session.' }]
            const list = val.sessions || []
            if (list.length === 0) return [{ type: 'text', text: 'No correlated Issue/WorkItem sessions bound yet.' }]
            return [{
              type: 'text',
              text: list.map((s) => `- ${s.correlation_key} -> ${s.session_id} (${s.hit_count} hits, last=${s.last_delivery_at})`).join('\n'),
            }]
          },
        },
        async execute(args) {
          if (args?.action === 'unbind') {
            const res = store.unbindCorrelatedSession({
              correlationKey: args?.correlation_key,
              sessionId: args?.session_id,
            })
            return res.ok ? { ok: true, unbound: true } : res
          }
          return { ok: true, sessions: store.listCorrelatedSessions(30) }
        },
        presentCall: () => ({ card: 'generic', title: 'Manage correlated webhook sessions', kind: 'other' }),
      })
    })().catch((err) => {
      logger?.warn?.(`Failed to register webhook-triggers tools: ${err?.message || err}`)
    })

    toolCtx.effect(() => () => {
      disposed = true
      for (const d of disposers) { try { d() } catch {} }
    }, 'webhook-triggers: harness tools')
  })
}
