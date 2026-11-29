# `@dsh-dock/webhook-triggers`

Extensible Inbound HTTP Webhook Receiver, Payload Correlator & Coalescing Queue for DeepSeek Harness (`dsh`).

- **Endpoint Ingress**: Listens on `127.0.0.1:${WEBHOOK_PORT:-4095}`, routed through Caddy `/hooks/<slug>` (and optional `/hooks/<slug>/<subpath>`) bypassing browser login.
- **Extensible Platform Providers (`src/host/providers.js`)**: Built-in support for **GitHub** (`hmac_sha256`), **Azure DevOps** (`basic` HTTP Basic Auth + `System.*` dotted field & diff extraction), and **Generic** webhooks, extensible via `registerWebhookProvider()`.
- **Pre-Wakeup Noise Filtering**: Filters by `event_types` allowlist and `filter_rules` (e.g. `payload.sender.type != Bot`) before waking any session (`200 filtered: true`).
- **Compact Field Extraction**: Extracts only configured/preset key fields and ADO change diffs into the prompt (`{{extracted_summary}}`) while archiving the full raw JSON at `{{payload_path}}`.
- **Payload Session Correlation (`by_key`) & Coalescing Queue**: Persistently maps each Issue/WorkItem key (`sessions.json`) to a dedicated DSH session, serializes concurrent deliveries per key, and coalesces burst updates while an agent turn is running.
