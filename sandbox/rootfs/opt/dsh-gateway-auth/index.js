/**
 * Gateway Authentication Provider for DSH (>= 0.2.3).
 *
 * Replaces DSH's desktop token/device-pairing screen across all gateway modes:
 *   - CADDY_AUTH_MODE=basic|forward_auth: admits requests carrying the local
 *     X-DSH-Gateway-Auth secret plus an authenticated user identity header.
 *   - CADDY_AUTH_MODE=none (DSH_GATEWAY_ALLOW_NONE=true, no secret set): directly
 *     admits requests already trusted by DSH Connection's Host/Origin fence.
 */
import crypto from 'node:crypto'

export const name = 'dsh-gateway-auth'
export const inject = ['connection', 'connection.authentication']

function readHeader(headers, key) {
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    return (headers.get(key) || '').trim()
  }
  const value = headers[key.toLowerCase()]
  if (Array.isArray(value)) return String(value[0] || '').trim()
  return typeof value === 'string' ? value.trim() : ''
}

export function apply(ctx) {
  const expected = (process.env.DSH_GATEWAY_AUTH_SECRET || '').trim()
  const allowNone = (process.env.DSH_GATEWAY_ALLOW_NONE || '').trim() === 'true'

  if (!expected && !allowNone) {
    ctx.logger?.warn?.(
      'dsh-gateway-auth: neither DSH_GATEWAY_AUTH_SECRET nor DSH_GATEWAY_ALLOW_NONE=true is set; provider inactive',
    )
    return
  }

  const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })

  if (!expected && allowNone) {
    ctx.connection.authentication.register({
      authenticate() {
        return peer
      },
    })
    ctx.logger?.info?.('dsh-gateway-auth: registered direct-access owner provider (auth=none)')
    return
  }

  const expectedBuf = Buffer.from(expected, 'utf8')
  const allowedEmails = new Set(
    (process.env.DSH_ALLOWED_EMAILS || '')
      .split(/[\s,]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  )

  ctx.connection.authentication.register({
    authenticate(request) {
      const provided = readHeader(request?.headers, 'x-dsh-gateway-auth')
      if (!provided) return undefined

      const providedBuf = Buffer.from(provided, 'utf8')
      if (providedBuf.length !== expectedBuf.length) return undefined
      if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return undefined

      const user =
        readHeader(request?.headers, 'x-forwarded-user') ||
        readHeader(request?.headers, 'x-auth-request-user') ||
        readHeader(request?.headers, 'x-auth-request-email')
      if (!user) return undefined

      if (allowedEmails.size > 0) {
        const email = (
          readHeader(request?.headers, 'x-auth-request-email') ||
          readHeader(request?.headers, 'x-forwarded-email')
        ).toLowerCase()
        if (!email || !allowedEmails.has(email)) return undefined
      }

      return peer
    },
  })

  ctx.logger?.info?.('dsh-gateway-auth: registered gateway authentication provider')
}
