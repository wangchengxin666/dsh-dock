import {
  WEBHOOK_PRESETS,
  formatExtractFieldsText,
  formatFilterRulesText,
} from '../shared/model.js'
import { createTranslator } from './locale.js'
import { WebhookNavIcon } from './icons.js'

function buildCurlSample(rule) {
  const payload = rule.provider === 'github'
    ? '{"action":"opened","repository":{"full_name":"demo/repo"},"issue":{"number":42,"title":"Demo Issue"},"sender":{"login":"octocat","type":"User"}}'
    : rule.provider === 'azure_devops'
      ? '{"id":"evt-1","eventType":"workitem.updated","resource":{"workItemId":1042,"fields":{"System.State":{"oldValue":"New","newValue":"Active"}},"revision":{"id":1042,"fields":{"System.TeamProject":"Demo","System.Title":"Fix bug","System.State":"Active"}}}}'
      : '{"event":"ping","source":"curl"}'

  if (rule.auth_mode === 'basic') {
    const user = rule.auth_username || 'ado-hook'
    return `curl -X POST "${rule.endpoint_url}" -u "${user}:${rule.secret}" -H "Content-Type: application/json" -d '${payload}'`
  }
  if (rule.auth_mode === 'bearer') {
    return `curl -X POST "${rule.endpoint_url}" -H "Content-Type: application/json" -H "Authorization: Bearer ${rule.secret}" -d '${payload}'`
  }
  if (rule.auth_mode === 'open') {
    return `curl -X POST "${rule.endpoint_url}" -H "Content-Type: application/json" -d '${payload}'`
  }
  const ghHeader = rule.provider === 'github' ? ' -H "X-GitHub-Event: issues" -H "X-GitHub-Delivery: evt-1"' : ''
  return `BODY='${payload}'; SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "${rule.secret}" -r | awk '{print $1}'); curl -X POST "${rule.endpoint_url}" -H "Content-Type: application/json"${ghHeader} -H "X-Hub-Signature-256: sha256=$SIG" -d "$BODY"`
}

export function createWebhookPage({ React, controller, getLocale, subscribeLocale }) {
  const h = React.createElement

  return function WebhookPage() {
    const [snap, setSnap] = React.useState(() => controller.getSnapshot())
    const [localeTick, setLocaleTick] = React.useState(0)
    const [showForm, setShowForm] = React.useState(false)
    const [editingId, setEditingId] = React.useState('')
    const [slug, setSlug] = React.useState('')
    const [name, setName] = React.useState('')
    const [provider, setProvider] = React.useState('generic')
    const [authMode, setAuthMode] = React.useState('hmac_sha256')
    const [authUsername, setAuthUsername] = React.useState('')
    const [sessionMode, setSessionMode] = React.useState('new')
    const [pinnedSessionId, setPinnedSessionId] = React.useState('')
    const [sessionKeyTemplate, setSessionKeyTemplate] = React.useState('')
    const [onMissingKey, setOnMissingKey] = React.useState('new')
    const [queueMode, setQueueMode] = React.useState('coalesce')
    const [eventTypes, setEventTypes] = React.useState('')
    const [filterRulesText, setFilterRulesText] = React.useState('')
    const [extractFieldsText, setExtractFieldsText] = React.useState('')
    const [promptTemplate, setPromptTemplate] = React.useState('')
    const [callbackUrl, setCallbackUrl] = React.useState('')
    const [revealedIds, setRevealedIds] = React.useState(() => new Set())

    React.useEffect(() => {
      const unsub = controller.subscribe(() => setSnap(controller.getSnapshot()))
      const unsubLoc = typeof subscribeLocale === 'function'
        ? subscribeLocale(() => setLocaleTick((n) => n + 1))
        : () => {}
      void controller.syncFromHost()
      return () => { unsub(); unsubLoc() }
    }, [])

    void localeTick
    const t = createTranslator(typeof getLocale === 'function' ? getLocale() : 'en')
    const { state, loading, busy, toast } = snap
    const sessions = Array.isArray(state.sessions) ? state.sessions : []
    const queueMetrics = state.queue_metrics || { running: 0, queued: 0 }

    function applyPreset(presetId) {
      const p = WEBHOOK_PRESETS[presetId] || WEBHOOK_PRESETS.generic
      setProvider(p.provider)
      setAuthMode(p.auth_mode)
      setAuthUsername(p.auth_username || '')
      setSessionMode(p.session_mode)
      setSessionKeyTemplate(p.session_key_template || '')
      setOnMissingKey(p.on_missing_key || 'new')
      setQueueMode(p.queue_mode || 'coalesce')
      setEventTypes(p.event_types || '')
      setFilterRulesText(formatFilterRulesText(p.filter_rules))
      setExtractFieldsText(formatExtractFieldsText(p.extract_fields))
      if (!editingId && !slug.trim()) {
        if (presetId === 'github') {
          setSlug('github-issues')
          setName('GitHub Issue / PR')
        } else if (presetId === 'azure_devops') {
          setSlug('ado-workitems')
          setName('Azure DevOps WorkItems')
        }
      }
    }

    function resetForm() {
      setEditingId('')
      setSlug('')
      setName('')
      applyPreset('generic')
      setPinnedSessionId('')
      setPromptTemplate('')
      setCallbackUrl('')
    }

    function startEditRule(rule) {
      setEditingId(rule.id || '')
      setSlug(rule.slug || '')
      setName(rule.name || '')
      setProvider(rule.provider || 'generic')
      setAuthMode(rule.auth_mode || 'hmac_sha256')
      setAuthUsername(rule.auth_username || '')
      setSessionMode(rule.session_mode || 'new')
      setPinnedSessionId(rule.pinned_session_id || '')
      setSessionKeyTemplate(rule.session_key_template || '')
      setOnMissingKey(rule.on_missing_key || 'new')
      setQueueMode(rule.queue_mode || 'coalesce')
      setEventTypes(rule.event_types || '')
      setFilterRulesText(formatFilterRulesText(rule.filter_rules))
      setExtractFieldsText(formatExtractFieldsText(rule.extract_fields))
      setPromptTemplate(rule.prompt_template || '')
      setCallbackUrl(rule.callback_url || '')
      setShowForm(true)
    }

    async function copyText(text) {
      try {
        await globalThis.navigator?.clipboard?.writeText(String(text || ''))
        controller.notifyCopied()
      } catch {}
    }

    function toggleReveal(id) {
      setRevealedIds((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    }

    async function handleSave(e) {
      e.preventDefault()
      if (!slug.trim()) return
      const res = await controller.saveRule({
        ...(editingId ? { id: editingId } : {}),
        slug: slug.trim().toLowerCase(),
        name: name.trim() || slug.trim(),
        provider,
        auth_mode: authMode,
        auth_username: authUsername.trim(),
        session_mode: sessionMode,
        pinned_session_id: pinnedSessionId.trim(),
        session_key_template: sessionKeyTemplate.trim(),
        on_missing_key: onMissingKey,
        queue_mode: queueMode,
        event_types: eventTypes.trim(),
        filter_rules: filterRulesText,
        extract_fields: extractFieldsText,
        prompt_template: promptTemplate,
        callback_url: callbackUrl.trim(),
      })
      if (res.ok) {
        resetForm()
        setShowForm(false)
      }
    }

    return h(
      'div',
      { className: 'wh-page' },
      h(
        'div',
        { className: 'wh-scroll' },
        h(
          'div',
          { className: 'wh-container' },

          h(
            'div',
            { className: 'wh-header' },
            h(
              'div',
              { className: 'wh-title-wrap' },
              h('div', { className: 'wh-title-badge' }, h(WebhookNavIcon, { React, size: 20 })),
              h(
                'div',
                null,
                h(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' } },
                  h('h1', { className: 'wh-title' }, t('title')),
                  h('span', { className: 'wh-badge wh-badge-brand' }, t('listenerBadge', { port: state.listener_port || 4095 })),
                  h('span', { className: 'wh-badge' }, t('queueBadge', { running: queueMetrics.running || 0, queued: queueMetrics.queued || 0 })),
                ),
                h('p', { className: 'wh-subtitle' }, t('subtitle')),
              ),
            ),
            h(
              'div',
              { className: 'wh-actions' },
              h(
                'button',
                { type: 'button', className: 'wh-btn', disabled: loading, onClick: () => void controller.syncFromHost() },
                loading ? t('refreshing') : t('refresh'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'wh-btn wh-btn-primary',
                  onClick: () => {
                    if (showForm) {
                      resetForm()
                      setShowForm(false)
                    } else {
                      resetForm()
                      setShowForm(true)
                    }
                  },
                },
                showForm ? t('cancel') : t('newRuleBtn'),
              ),
            ),
          ),

          showForm
            ? h(
                'form',
                { className: 'wh-card', onSubmit: handleSave },
                h(
                  'div',
                  { className: 'wh-actions' },
                  h('span', { className: 'wh-label' }, `${t('presetLabel')}:`),
                  [
                    ['generic', t('presetGeneric')],
                    ['github', t('presetGithub')],
                    ['azure_devops', t('presetAdo')],
                  ].map(([pid, label]) =>
                    h(
                      'button',
                      {
                        key: pid,
                        type: 'button',
                        className: `wh-btn wh-btn-sm ${provider === pid ? 'wh-btn-active' : ''}`,
                        onClick: () => applyPreset(pid),
                      },
                      label,
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'wh-grid' },
                  h('input', { className: 'wh-input', placeholder: t('slugPlaceholder'), value: slug, onChange: (e) => setSlug(e.target.value), required: true }),
                  h('input', { className: 'wh-input', placeholder: t('namePlaceholder'), value: name, onChange: (e) => setName(e.target.value) }),
                  h(
                    'select',
                    { className: 'wh-select', value: authMode, onChange: (e) => setAuthMode(e.target.value) },
                    h('option', { value: 'hmac_sha256' }, t('authHmac')),
                    h('option', { value: 'basic' }, t('authBasic')),
                    h('option', { value: 'bearer' }, t('authBearer')),
                    h('option', { value: 'both' }, t('authBoth')),
                    h('option', { value: 'open' }, t('authOpen')),
                  ),
                  h(
                    'select',
                    { className: 'wh-select', value: sessionMode, onChange: (e) => setSessionMode(e.target.value) },
                    h('option', { value: 'new' }, t('sessionNew')),
                    h('option', { value: 'by_key' }, t('sessionByKey')),
                    h('option', { value: 'pinned' }, t('sessionPinned')),
                  ),
                ),
                authMode === 'basic'
                  ? h('input', { className: 'wh-input', placeholder: t('authUsernamePlaceholder'), value: authUsername, onChange: (e) => setAuthUsername(e.target.value) })
                  : null,
                sessionMode === 'pinned'
                  ? h('input', { className: 'wh-input', placeholder: t('pinnedSessionPlaceholder'), value: pinnedSessionId, onChange: (e) => setPinnedSessionId(e.target.value) })
                  : null,
                sessionMode === 'by_key'
                  ? h(
                      'div',
                      { className: 'wh-grid' },
                      h('input', { className: 'wh-input', placeholder: t('sessionKeyPlaceholder'), value: sessionKeyTemplate, onChange: (e) => setSessionKeyTemplate(e.target.value) }),
                      h(
                        'select',
                        { className: 'wh-select', value: onMissingKey, onChange: (e) => setOnMissingKey(e.target.value) },
                        h('option', { value: 'new' }, t('missingKeyNew')),
                        h('option', { value: 'ignore' }, t('missingKeyIgnore')),
                      ),
                    )
                  : null,
                h(
                  'div',
                  { className: 'wh-grid' },
                  h(
                    'select',
                    { className: 'wh-select', value: queueMode, onChange: (e) => setQueueMode(e.target.value) },
                    h('option', { value: 'coalesce' }, t('queueCoalesce')),
                    h('option', { value: 'fifo' }, t('queueFifo')),
                  ),
                  h('input', { className: 'wh-input', placeholder: t('eventTypesPlaceholder'), value: eventTypes, onChange: (e) => setEventTypes(e.target.value) }),
                ),
                h('textarea', { className: 'wh-textarea', placeholder: t('filterRulesPlaceholder'), value: filterRulesText, onChange: (e) => setFilterRulesText(e.target.value) }),
                h('textarea', { className: 'wh-textarea', placeholder: t('extractFieldsPlaceholder'), value: extractFieldsText, onChange: (e) => setExtractFieldsText(e.target.value) }),
                h('textarea', { className: 'wh-textarea', placeholder: t('promptPlaceholder'), value: promptTemplate, onChange: (e) => setPromptTemplate(e.target.value) }),
                h('input', { className: 'wh-input', placeholder: t('callbackPlaceholder'), value: callbackUrl, onChange: (e) => setCallbackUrl(e.target.value) }),
                h(
                  'div',
                  { className: 'wh-actions' },
                  h('button', { type: 'submit', className: 'wh-btn wh-btn-primary', disabled: busy }, editingId ? t('updateRule') : t('saveRule')),
                ),
              )
            : null,

          h(
            'div',
            { className: 'wh-card' },
            h(
              'div',
              { className: 'wh-card-head' },
              h('span', { className: 'wh-card-title' }, `${t('rulesTitle')} (${state.rules.length})`),
            ),
            state.rules.length === 0
              ? h('p', { className: 'wh-muted' }, t('rulesEmpty'))
              : h(
                  'div',
                  { className: 'wh-list' },
                  state.rules.map((rule) => {
                    const isRevealed = revealedIds.has(rule.id)
                    return h(
                      'div',
                      { key: rule.id, className: 'wh-item' },
                      h(
                        'div',
                        { className: 'wh-row' },
                        h(
                          'div',
                          { className: 'wh-actions' },
                          h('strong', null, rule.name || rule.slug),
                          h('span', { className: `wh-badge ${rule.enabled ? 'wh-badge-ok' : 'wh-badge-warn'}` }, rule.enabled ? t('enabled') : t('disabled')),
                          h('span', { className: 'wh-badge wh-badge-info' }, rule.provider || 'generic'),
                          h('span', { className: 'wh-badge' }, rule.auth_mode),
                          h('span', { className: 'wh-badge' }, `${rule.session_mode || 'new'}/${rule.queue_mode || 'coalesce'}`),
                        ),
                        h(
                          'div',
                          { className: 'wh-actions' },
                          h('button', { type: 'button', className: 'wh-btn wh-btn-sm', onClick: () => startEditRule(rule) }, t('editRule')),
                          h('button', { type: 'button', className: 'wh-btn wh-btn-sm', onClick: () => void copyText(rule.endpoint_url) }, t('copyEndpoint')),
                          h('button', { type: 'button', className: 'wh-btn wh-btn-sm', onClick: () => void copyText(buildCurlSample(rule)) }, t('copyCurl')),
                          h('button', { type: 'button', className: 'wh-btn wh-btn-sm wh-btn-primary', disabled: busy, onClick: () => void controller.testFire({ id: rule.id, slug: rule.slug }) }, t('testFire')),
                          h('button', { type: 'button', className: 'wh-btn wh-btn-sm', disabled: busy, onClick: () => void controller.saveRule({ ...rule, enabled: !rule.enabled }) }, rule.enabled ? t('disable') : t('enable')),
                          h('button', { type: 'button', className: 'wh-btn wh-btn-sm', disabled: busy, onClick: () => void controller.rotateSecret({ id: rule.id }) }, t('rotateSecret')),
                          h('button', { type: 'button', className: 'wh-btn wh-btn-sm wh-btn-danger', disabled: busy, onClick: () => void controller.deleteRule({ id: rule.id }) }, t('deleteRule')),
                        ),
                      ),
                      h('div', { className: 'wh-mono' }, rule.endpoint_url),
                      rule.session_key_template ? h('div', { className: 'wh-mono' }, `${t('correlationKey')}: ${rule.session_key_template}`) : null,
                      rule.event_types ? h('div', { className: 'wh-mono' }, `Events: ${rule.event_types}`) : null,
                      rule.auth_mode !== 'open'
                        ? h(
                            'div',
                            { className: 'wh-actions' },
                            rule.auth_mode === 'basic' && rule.auth_username
                              ? h('span', { className: 'wh-mono' }, `user=${rule.auth_username}`)
                              : null,
                            h('span', { className: 'wh-mono' }, isRevealed ? rule.secret : `whsec_••••${String(rule.secret || '').slice(-4)}`),
                            h('button', { type: 'button', className: 'wh-btn wh-btn-sm', onClick: () => toggleReveal(rule.id) }, isRevealed ? t('hideSecret') : t('showSecret')),
                          )
                        : null,
                    )
                  }),
                ),
          ),

          h(
            'div',
            { className: 'wh-card' },
            h(
              'div',
              { className: 'wh-card-head' },
              h('span', { className: 'wh-card-title' }, `${t('sessionsTitle')} (${sessions.length})`),
            ),
            sessions.length === 0
              ? h('p', { className: 'wh-muted' }, t('sessionsEmpty'))
              : h(
                  'div',
                  { className: 'wh-list' },
                  sessions.map((sess) =>
                    h(
                      'div',
                      { key: sess.key, className: 'wh-item' },
                      h(
                        'div',
                        { className: 'wh-row' },
                        h(
                          'div',
                          { className: 'wh-actions' },
                          h('strong', null, sess.correlation_key),
                          h('span', { className: 'wh-badge wh-badge-info' }, t('sessionHits', { count: sess.hit_count || 1 })),
                          h('span', { className: 'wh-muted', style: { fontSize: '12px' } }, sess.last_delivery_at),
                        ),
                        h(
                          'button',
                          { type: 'button', className: 'wh-btn wh-btn-sm wh-btn-danger', disabled: busy, onClick: () => void controller.unbindSession({ key: sess.key }) },
                          t('unbindSession'),
                        ),
                      ),
                      h('div', { className: 'wh-mono' }, `${t('sessionId')}: ${sess.session_id}`),
                    ),
                  ),
                ),
          ),

          h(
            'div',
            { className: 'wh-card' },
            h(
              'div',
              { className: 'wh-card-head' },
              h('span', { className: 'wh-card-title' }, `${t('deliveriesTitle')} (${state.deliveries.length})`),
            ),
            state.deliveries.length === 0
              ? h('p', { className: 'wh-muted' }, t('deliveriesEmpty'))
              : h(
                  'div',
                  { className: 'wh-list' },
                  state.deliveries.map((del) => {
                    const cls = del.status === 'completed' || del.status === 'merged'
                      ? 'wh-badge-ok'
                      : del.status === 'failed'
                        ? 'wh-badge-err'
                        : del.status === 'ignored'
                          ? 'wh-badge'
                          : 'wh-badge-warn'
                    return h(
                      'div',
                      { key: del.id, className: 'wh-item' },
                      h(
                        'div',
                        { className: 'wh-row' },
                        h(
                          'div',
                          { className: 'wh-actions' },
                          h('span', { className: 'wh-mono' }, del.id),
                          h('strong', null, `/hooks/${del.rule_slug}`),
                          del.event_name ? h('span', { className: 'wh-badge wh-badge-info' }, del.event_name) : null,
                          h('span', { className: `wh-badge ${cls}` }, del.status),
                          h('span', { className: 'wh-muted', style: { fontSize: '12px' } }, del.received_at),
                        ),
                        del.payload_path
                          ? h(
                              'button',
                              { type: 'button', className: 'wh-btn wh-btn-sm', disabled: busy, onClick: () => void controller.replayDelivery(del.id) },
                              t('replay'),
                            )
                          : null,
                      ),
                      del.correlation_key ? h('div', { className: 'wh-mono' }, `${t('correlationKey')}: ${del.correlation_key}`) : null,
                      del.merged_into ? h('div', { className: 'wh-mono' }, `${t('mergedInto')}: ${del.merged_into}`) : null,
                      del.session_id ? h('div', { className: 'wh-mono' }, `${t('sessionId')}: ${del.session_id}`) : null,
                      del.payload_path ? h('div', { className: 'wh-mono' }, `${t('payloadFile')}: ${del.payload_path}`) : null,
                      del.extracted_summary ? h('pre', { className: 'wh-pre' }, `${t('extractedPreview')}:\n${del.extracted_summary}`) : null,
                      del.reply_preview ? h('pre', { className: 'wh-pre' }, `${t('replyPreview')}:\n${del.reply_preview}`) : null,
                      del.error ? h('pre', { className: 'wh-pre', style: { color: '#dc2626' } }, del.error) : null,
                    )
                  }),
                ),
          ),
        ),
      ),
      toast ? h('div', { className: `wh-toast ${toast.kind}` }, toast.key === 'toastError' ? t('toastError', { detail: toast.detail }) : t(toast.key)) : null,
    )
  }
}
