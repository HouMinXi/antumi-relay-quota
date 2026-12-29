import type { AddressInfo } from 'node:net'
import { createServer, type Server } from 'node:http'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { createHandlers } from './handlers.js'

type MockState = {
  newApiStatus: number
  newApiBody: unknown
  rawBody?: string
  redirectTo?: string
  providersStatus: number
  providersBody: unknown
  limitsBody: unknown
  beforeLimitsResponse?: () => void
  hits: { method: string; path: string; auth: string | undefined }[]
  evilHits: number
}

let server: Server
let endpoint: string
let state: MockState

beforeEach(async () => {
  state = {
    newApiStatus: 200,
    newApiBody: { code: true, data: { name: 'team-key', total_granted: 50_000_000, total_used: 12_500_000, total_available: 37_500_000 } },
    providersStatus: 200,
    providersBody: {},
    limitsBody: { caches: {} },
    hits: [],
    evilHits: 0,
  }
  server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost')
    state.hits.push({ method: req.method ?? '', path: u.pathname, auth: req.headers.authorization })
    if (u.pathname === '/evil') {
      state.evilHits += 1
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return
    }
    if (u.pathname === '/api/usage/token') {
      if (state.redirectTo) {
        res.writeHead(302, { location: state.redirectTo }).end()
        return
      }
      if (state.rawBody !== undefined) {
        res.writeHead(state.newApiStatus, { 'content-type': 'text/plain' }).end(state.rawBody)
        return
      }
      res.writeHead(state.newApiStatus, { 'content-type': 'application/json' }).end(JSON.stringify(state.newApiBody))
      return
    }
    if (u.pathname === '/api/usage/provider-limits') {
      state.beforeLimitsResponse?.()
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.limitsBody))
      return
    }
    if (u.pathname === '/api/providers') {
      if (state.providersStatus !== 200) {
        res.writeHead(state.providersStatus, { 'content-type': 'application/json' }).end('{"error":"boom"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.providersBody ?? {}))
      return
    }
    res.writeHead(404).end('{}')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
})

const plugin = (settings: Record<string, unknown>, secrets: Record<string, string> = { token: 'tok-secret-123' }, locale = 'en') =>
  testPlugin({
    manifest,
    ...createHandlers(),
    locale,
    settings: {
      mode: 'newapi',
      endpoint,
      unit: 'points',
      quotaPerUnit: '500000',
      maxAgeHours: '24',
      every: '30',
      ...settings,
    },
    secrets,
  })

describe('New API mode (testPlugin host & manifest enforcement)', () => {
  it('reads /api/usage/token even when endpoint ends in /api/v1, sends Bearer header and never puts token in URL', async () => {
    const p = plugin({ endpoint: `${endpoint}/api/v1/`, unit: 'points' })
    const r = await p.quota('relay')
    expect(r.windows).toBeUndefined()
    expect(r.wallet?.balance).toBe('37.5M / 50M pts')
    expect(r.plan).toBe('New API · team-key')
    expect(r.nextReadMinutes).toBe(30)
    expect(state.hits).toHaveLength(1)
    expect(state.hits[0]?.path).toBe('/api/usage/token')
    expect(state.hits[0]?.auth).toBe('Bearer tok-secret-123')
  })

  it('converts to USD/CNY using configured divisor', async () => {
    const r = await plugin({ unit: 'usd', quotaPerUnit: '500000', every: '60' }).quota('relay')
    expect(r.wallet?.balance).toBe('$75.00 / $100.00')
    expect(r.nextReadMinutes).toBe(60)
  })

  it('shows unlimited quota clearly', async () => {
    state.newApiBody = { code: true, data: { name: 'infra', total_used: 2_500_000, unlimited_quota: true } }
    const r = await plugin({ unit: 'usd' }).quota('relay')
    expect(r.wallet?.balance).toContain('Unlimited')
    expect(r.plan).toBe('New API · infra')
  })

  it('rejects 401, non-JSON, missing data and oversized body without leaking token into errors', async () => {
    state.newApiStatus = 401
    state.newApiBody = { error: 'bad token tok-secret-123' }
    await expect(plugin({}).quota('relay')).rejects.toThrow(/401\/403/)
    await expect(plugin({}).quota('relay')).rejects.not.toThrow(/tok-secret-123/)

    state.newApiStatus = 200
    state.rawBody = '<html>not json</html>'
    await expect(plugin({}).quota('relay')).rejects.toThrow(/JSON/)

    state.rawBody = 'x'.repeat(4 * 1024 * 1024 + 1024)
    await expect(plugin({}).quota('relay')).rejects.toThrow(/large|unreadable/)

    state.rawBody = undefined
    state.newApiBody = { hello: 'world' }
    await expect(plugin({}).quota('relay')).rejects.toThrow(/data/)
  })

  it('refuses cross-host redirects so Authorization header cannot leak elsewhere', async () => {
    state.redirectTo = `${endpoint}/evil`
    await expect(plugin({}).quota('relay')).rejects.toThrow()
    expect(state.evilHits).toBe(0)
    expect(state.hits.every((h) => h.path !== '/evil')).toBe(true)
  })

  it('rejects URL containing embedded credentials', async () => {
    await expect(plugin({ endpoint: `http://u:p@127.0.0.1:${(server.address() as AddressInfo).port}` }).quota('relay')).rejects.toThrow(
      /token setting/,
    )
  })
})

describe('OmniRoute cached windows mode', () => {
  const seedOmni = () => {
    const fresh = new Date(Date.now() - 10 * 60_000).toISOString()
    const old = new Date(Date.now() - 90 * 24 * 3_600_000).toISOString()
    state.limitsBody = {
      caches: {
        'conn-1': {
          fetchedAt: fresh,
          plan: 'pro',
          quotas: {
            'session (5h)': { used: 40, total: 100, remainingPercentage: 60, resetAt: new Date(Date.now() + 2 * 3600_000).toISOString() },
            weekly: { used: 20, total: 100, remainingPercentage: 80 },
            cash: { used: 0, total: 0, remaining: 5, remainingPercentage: 100, currency: 'CNY' },
          },
        },
        'conn-2': { fetchedAt: fresh, quotas: { weekly: { used: 50, total: 100, remainingPercentage: 50 } } },
        'conn-old': { fetchedAt: old, quotas: { weekly: { used: 99, total: 100, remainingPercentage: 1 } } },
        'conn-gem': { fetchedAt: fresh, quotas: { monthly: { used: 5, total: 100, remainingPercentage: 95 } } },
        'conn-noprov': { fetchedAt: fresh, quotas: { monthly: { used: 15, total: 100, remainingPercentage: 85 } } },
      },
    }
    return {
      connections: [
        { id: 'conn-1', provider: 'codex', name: 'alice@example.com' },
        { id: 'conn-2', provider: 'codex', name: 'bob@example.com' },
        { id: 'conn-old', provider: 'codex' },
        { id: 'conn-gem', provider: 'gemini-cli' },
        { id: 'conn-noprov', name: 'noprov-fallback@example.com' },
      ],
    }
  }

  it('aggregates fresh windows, filters 90-day stale cache, keeps labels unique and never emits account emails', async () => {
    state.providersBody = seedOmni()

    const r = await plugin({ mode: 'omniroute', providerFilter: 'codex' }).quota('relay')
    // Filtered by codex and fresh: conn-1 (300 & 10080) and conn-2 (10080); conn-old stale skipped; conn-gem filtered.
    expect(r.windows?.length).toBe(3)
    const weekly = (r.windows ?? []).filter((w) => w.windowMinutes === 10_080)
    expect(weekly.length).toBe(2)
    const wLabels = weekly.map((w) => w.label)
    expect(wLabels.every((l) => typeof l === 'string' && l.length <= 24)).toBe(true)
    expect(new Set(wLabels).size).toBe(2)
    const s5 = (r.windows ?? []).find((w) => w.windowMinutes === 300)
    expect(s5?.label).toBeUndefined()
    expect(s5?.usedPercent).toBe(40)

    const serialized = JSON.stringify(r)
    expect(serialized).not.toContain('alice@example.com')
    expect(serialized).not.toContain('bob@example.com')
    expect(serialized).not.toContain('noprov-fallback@example.com')
    expect(serialized).not.toContain('@')
    // Compare exact window percentages rather than substring '99', which could appear inside resetsAt ms timestamps.
    expect((r.windows ?? []).map((w) => w.usedPercent).sort((a, b) => a - b)).toEqual([20, 40, 50])

    // Only read-only GET endpoints were called, never any refresh POST.
    expect(state.hits.every((h) => h.method === 'GET')).toBe(true)
    expect(state.hits.every((h) => h.auth === 'Bearer tok-secret-123')).toBe(true)
  })

  it('honors exact connectionId and keeps native window naming when there is no collision', async () => {
    state.providersBody = seedOmni()
    const r = await plugin({ mode: 'omniroute', connectionId: 'conn-1' }).quota('relay')
    expect(r.plan).toBe('OmniRoute · codex pro')
    expect(r.windows?.map((w) => w.windowMinutes).sort((a, b) => a - b)).toEqual([300, 10_080])
    expect(r.windows?.every((w) => w.label === undefined)).toBe(true)

    const noProv = await plugin({ mode: 'omniroute', connectionId: 'conn-noprov' }).quota('relay')
    expect(JSON.stringify(noProv)).not.toContain('noprov-fallback@example.com')
  })

  it('still works when /api/providers label lookup fails', async () => {
    seedOmni()
    state.providersStatus = 500
    const r = await plugin({ mode: 'omniroute' }).quota('relay')
    expect(r.windows?.length).toBe(5)
    const serialized = JSON.stringify(r)
    expect(serialized).not.toContain('@')
  })

  it('throws cleanly when all cached windows are stale instead of showing fake fresh numbers', async () => {
    const old = new Date(Date.now() - 10 * 24 * 3600_000).toISOString()
    state.limitsBody = { caches: { a: { fetchedAt: old, quotas: { weekly: { used: 10, total: 100 } } } } }
    state.providersBody = { connections: [] }
    await expect(plugin({ mode: 'omniroute', maxAgeHours: '1' }).quota('relay')).rejects.toThrow(/No matching|没有符合/)
  })

  it('aborts the whole read if signal is cancelled while provider-limits is in flight even if providers endpoint fails', async () => {
    seedOmni()
    const ac = new AbortController()
    state.providersStatus = 500
    state.beforeLimitsResponse = () => { ac.abort() }
    const p = testPlugin({
      manifest,
      ...createHandlers(),
      locale: 'en',
      signal: ac.signal,
      settings: { mode: 'omniroute', endpoint, unit: 'points', quotaPerUnit: '500000', maxAgeHours: '24', every: '15' },
      secrets: { token: 'tok-secret-123' },
    })
    await expect(p.quota('relay')).rejects.toThrow(/cancelled|取消|超时/)
  })

  it('filters on full provider names longer than ten characters end-to-end', async () => {
    seedOmni()
    state.providersBody = {
      connections: [
        { id: 'conn-1', provider: 'openai-compatible-codex' },
        { id: 'conn-2', provider: 'gemini-cli' },
      ],
    }
    const r = await plugin({ mode: 'omniroute', providerFilter: 'openai-compatible' }).quota('relay')
    expect(r.windows?.map((w) => w.windowMinutes).sort((a, b) => a - b)).toEqual([300, 10_080])
  })

  it('requires a token before making any network request', async () => {
    state.hits = []
    await expect(plugin({ mode: 'newapi' }, { token: '   ' }).quota('relay')).rejects.toThrow(/token|令牌/)
    expect(state.hits.length).toBe(0)
  })

  it('passes through valid refresh options, rejects out-of-list select values in host, and never divides by zero on sub-one quotaPerUnit', async () => {
    expect((await plugin({ every: '5' }).quota('relay')).nextReadMinutes).toBe(5)
    expect((await plugin({ every: '240' }).quota('relay')).nextReadMinutes).toBe(240)
    expect(() => plugin({ every: '1' })).toThrow(/every/)
    const r = await plugin({ unit: 'usd', quotaPerUnit: '0.5', every: '15' }).quota('relay')
    expect(r.wallet?.balance).toBe('$75.00 / $100.00')
    expect(JSON.stringify(r)).not.toMatch(/Infinity|NaN/)
  })

  it('refuses cleanly on empty endpoint and on already-aborted signal without hitting the network', async () => {
    await expect(plugin({ endpoint: '' }).quota('relay')).rejects.toThrow(/服务地址|endpoint URL/)
    state.hits = []
    const ac = new AbortController()
    ac.abort()
    const aborted = testPlugin({
      manifest,
      ...createHandlers(),
      locale: 'en',
      signal: ac.signal,
      settings: { mode: 'newapi', endpoint, unit: 'points', quotaPerUnit: '500000', maxAgeHours: '24', every: '15' },
      secrets: { token: 'tok-secret-123' },
    })
    await expect(aborted.quota('relay')).rejects.toThrow(/cancelled|取消|超时/)
    expect(state.hits.length).toBe(0)
  })
})
