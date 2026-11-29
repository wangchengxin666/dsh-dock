import assert from 'node:assert/strict'
import test from 'node:test'
import * as gatewayAuth from '../rootfs/opt/dsh-gateway-auth/index.js'

test('dsh-gateway-auth admits valid HMAC header + user and rejects spoofed/missing headers', () => {
  const prevSecret = process.env.DSH_GATEWAY_AUTH_SECRET
  const secret = 'a'.repeat(64)
  process.env.DSH_GATEWAY_AUTH_SECRET = secret

  try {
    let registeredProvider = null
    const ownerPeer = { id: 'peer-owner', principal: { kind: 'owner' } }
    const ctx = {
      connection: {
        createPeer(opts) {
          assert.deepEqual(opts, { principal: { kind: 'owner' } })
          return ownerPeer
        },
        authentication: {
          register(provider) {
            registeredProvider = provider
            return async () => {}
          },
        },
      },
      logger: { info() {}, warn() {} },
    }

    gatewayAuth.apply(ctx)
    assert.ok(registeredProvider, 'provider must register on ctx.connection.authentication')

    // Missing header -> rejected
    assert.equal(registeredProvider.authenticate({ headers: {} }), undefined)

    // Wrong secret -> rejected
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': 'b'.repeat(64),
          'x-forwarded-user': 'alice@example.com',
        },
      }),
      undefined,
    )

    // Different length secret -> rejected safely without timingSafeEqual RangeError
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': 'short',
          'x-forwarded-user': 'alice@example.com',
        },
      }),
      undefined,
    )

    // Valid secret but missing user -> rejected
    assert.equal(
      registeredProvider.authenticate({
        headers: { 'x-dsh-gateway-auth': secret },
      }),
      undefined,
    )

    // Valid Node IncomingHttpHeaders -> admitted
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': secret,
          'x-forwarded-user': 'alice@example.com',
        },
      }),
      ownerPeer,
    )

    // Valid Fetch Headers (case-insensitive) -> admitted
    const fetchHeaders = new Headers({
      'X-DSH-Gateway-Auth': secret,
      'X-Auth-Request-Email': 'admin@example.com',
    })
    assert.equal(
      registeredProvider.authenticate({ headers: fetchHeaders }),
      ownerPeer,
    )

    // Valid oauth2-proxy X-Auth-Request-User header -> admitted
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': secret,
          'x-auth-request-user': 'alice',
        },
      }),
      ownerPeer,
    )
  } finally {
    if (prevSecret === undefined) delete process.env.DSH_GATEWAY_AUTH_SECRET
    else process.env.DSH_GATEWAY_AUTH_SECRET = prevSecret
  }
})

test('dsh-gateway-auth stays inactive when DSH_GATEWAY_AUTH_SECRET is empty and allow-none is unset', () => {
  const prevSecret = process.env.DSH_GATEWAY_AUTH_SECRET
  const prevAllowNone = process.env.DSH_GATEWAY_ALLOW_NONE
  delete process.env.DSH_GATEWAY_AUTH_SECRET
  delete process.env.DSH_GATEWAY_ALLOW_NONE
  try {
    let registered = false
    gatewayAuth.apply({
      connection: {
        createPeer() { throw new Error('should not create peer') },
        authentication: {
          register() { registered = true },
        },
      },
      logger: { info() {}, warn() {} },
    })
    assert.equal(registered, false)
  } finally {
    if (prevSecret !== undefined) process.env.DSH_GATEWAY_AUTH_SECRET = prevSecret
    if (prevAllowNone !== undefined) process.env.DSH_GATEWAY_ALLOW_NONE = prevAllowNone
  }
})

test('dsh-gateway-auth admits local owner directly when DSH_GATEWAY_ALLOW_NONE=true and secret is empty', () => {
  const prevSecret = process.env.DSH_GATEWAY_AUTH_SECRET
  const prevAllowNone = process.env.DSH_GATEWAY_ALLOW_NONE
  delete process.env.DSH_GATEWAY_AUTH_SECRET
  process.env.DSH_GATEWAY_ALLOW_NONE = 'true'
  try {
    let registeredProvider = null
    const ownerPeer = { id: 'peer-owner', principal: { kind: 'owner' } }
    gatewayAuth.apply({
      connection: {
        createPeer(opts) {
          assert.deepEqual(opts, { principal: { kind: 'owner' } })
          return ownerPeer
        },
        authentication: {
          register(provider) {
            registeredProvider = provider
            return async () => {}
          },
        },
      },
      logger: { info() {}, warn() {} },
    })
    assert.ok(registeredProvider)
    assert.equal(registeredProvider.authenticate({ headers: {} }), ownerPeer)
  } finally {
    if (prevSecret !== undefined) process.env.DSH_GATEWAY_AUTH_SECRET = prevSecret
    if (prevAllowNone !== undefined) process.env.DSH_GATEWAY_ALLOW_NONE = prevAllowNone
    else delete process.env.DSH_GATEWAY_ALLOW_NONE
  }
})

test('dsh-gateway-auth still enforces secret even if DSH_GATEWAY_ALLOW_NONE=true when secret is set', () => {
  const prevSecret = process.env.DSH_GATEWAY_AUTH_SECRET
  const prevAllowNone = process.env.DSH_GATEWAY_ALLOW_NONE
  process.env.DSH_GATEWAY_AUTH_SECRET = 'c'.repeat(64)
  process.env.DSH_GATEWAY_ALLOW_NONE = 'true'
  try {
    let registeredProvider = null
    const ownerPeer = { id: 'peer-owner', principal: { kind: 'owner' } }
    gatewayAuth.apply({
      connection: {
        createPeer: () => ownerPeer,
        authentication: {
          register(provider) { registeredProvider = provider },
        },
      },
      logger: { info() {}, warn() {} },
    })
    assert.ok(registeredProvider)
    assert.equal(registeredProvider.authenticate({ headers: {} }), undefined)
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': 'c'.repeat(64),
          'x-forwarded-user': 'admin',
        },
      }),
      ownerPeer,
    )
  } finally {
    if (prevSecret !== undefined) process.env.DSH_GATEWAY_AUTH_SECRET = prevSecret
    else delete process.env.DSH_GATEWAY_AUTH_SECRET
    if (prevAllowNone !== undefined) process.env.DSH_GATEWAY_ALLOW_NONE = prevAllowNone
    else delete process.env.DSH_GATEWAY_ALLOW_NONE
  }
})

test('dsh-gateway-auth enforces DSH_ALLOWED_EMAILS case-insensitively when configured', () => {
  const prevSecret = process.env.DSH_GATEWAY_AUTH_SECRET
  const prevAllowed = process.env.DSH_ALLOWED_EMAILS
  const secret = 'd'.repeat(64)
  process.env.DSH_GATEWAY_AUTH_SECRET = secret
  process.env.DSH_ALLOWED_EMAILS = 'Alice@Example.com, bob+work@corp.org'
  try {
    let registeredProvider = null
    const ownerPeer = { id: 'peer-owner', principal: { kind: 'owner' } }
    gatewayAuth.apply({
      connection: {
        createPeer: () => ownerPeer,
        authentication: {
          register(provider) { registeredProvider = provider },
        },
      },
      logger: { info() {}, warn() {} },
    })
    assert.ok(registeredProvider)

    // Allowed email (case-insensitive) -> admitted
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': secret,
          'x-auth-request-user': 'alice',
          'x-auth-request-email': 'alice@example.com',
        },
      }),
      ownerPeer,
    )
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': secret,
          'x-auth-request-user': 'bob',
          'x-auth-request-email': 'BOB+WORK@CORP.ORG',
        },
      }),
      ownerPeer,
    )

    // Missing email or unapproved email -> rejected even with valid gateway secret
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': secret,
          'x-forwarded-user': 'alice',
        },
      }),
      undefined,
    )
    assert.equal(
      registeredProvider.authenticate({
        headers: {
          'x-dsh-gateway-auth': secret,
          'x-auth-request-user': 'mallory',
          'x-auth-request-email': 'mallory@example.com',
        },
      }),
      undefined,
    )
  } finally {
    if (prevSecret !== undefined) process.env.DSH_GATEWAY_AUTH_SECRET = prevSecret
    else delete process.env.DSH_GATEWAY_AUTH_SECRET
    if (prevAllowed !== undefined) process.env.DSH_ALLOWED_EMAILS = prevAllowed
    else delete process.env.DSH_ALLOWED_EMAILS
  }
})
