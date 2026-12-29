import { describe, expect, it } from 'vitest'
import {
  buildOmniRouteReading,
  extractProviderMap,
  normalizeBaseUrl,
  parseNewApiTokenUsage,
  parsePositiveInt,
  windowMinutesOfKey,
} from './readers.js'

describe('normalizeBaseUrl', () => {
  it('strips trailing slashes, /v1, /api/v1 and bare /api case-insensitively', () => {
    expect(normalizeBaseUrl('https://gw.example.com/')).toBe('https://gw.example.com')
    expect(normalizeBaseUrl('https://gw.example.com/v1')).toBe('https://gw.example.com')
    expect(normalizeBaseUrl('https://gw.example.com/V1/')).toBe('https://gw.example.com')
    expect(normalizeBaseUrl('https://gw.example.com/api/v1')).toBe('https://gw.example.com')
    expect(normalizeBaseUrl('https://gw.example.com/api/v1/')).toBe('https://gw.example.com')
    expect(normalizeBaseUrl('https://gw.example.com/API/V1/')).toBe('https://gw.example.com')
    expect(normalizeBaseUrl('https://gw.example.com/api')).toBe('https://gw.example.com')
    expect(normalizeBaseUrl('https://gw.example.com/custom/')).toBe('https://gw.example.com/custom')
  })

  it('rejects credentials in URL, non-http schemes, query and fragment', () => {
    expect(() => normalizeBaseUrl('https://user:pw@gw.example.com')).toThrow(/token setting/)
    expect(() => normalizeBaseUrl('ftp://gw.example.com')).toThrow(/http/)
    expect(() => normalizeBaseUrl('https://gw.example.com?token=abc')).toThrow(/query/)
    expect(() => normalizeBaseUrl('https://gw.example.com/#frag')).toThrow(/fragment/)
    expect(() => normalizeBaseUrl('not a url')).toThrow(/valid URL/)
  })
})

describe('windowMinutesOfKey', () => {
  it('maps duration keys and refuses wallet or durationless keys', () => {
    expect(windowMinutesOfKey('session (5h)')).toBe(300)
    expect(windowMinutesOfKey('code_5h')).toBe(300)
    expect(windowMinutesOfKey('window_5h')).toBe(300)
    expect(windowMinutesOfKey('weekly (7d)')).toBe(10_080)
    expect(windowMinutesOfKey('code_7d')).toBe(10_080)
    expect(windowMinutesOfKey('monthly')).toBe(43_200)
    expect(windowMinutesOfKey('cash')).toBeUndefined()
    expect(windowMinutesOfKey('available')).toBeUndefined()
    expect(windowMinutesOfKey('voucher')).toBeUndefined()
    expect(windowMinutesOfKey('claude-opus-4-6-thinking')).toBeUndefined()
  })
})

describe('parseNewApiTokenUsage', () => {
  it('never turns lifetime token quota into an invented time window', () => {
    const out = parseNewApiTokenUsage(
      { code: true, data: { name: 'my key', total_granted: 1_000_000, total_used: 250_000, total_available: 750_000 } },
      { unit: 'points', quotaPerUnit: 500_000, everyMinutes: 15, zh: false },
    )
    expect(out.windows).toBeUndefined()
    expect(out.wallet?.balance).toBe('750k / 1M pts')
    expect(out.nextReadMinutes).toBe(15)
  })

  it('distinguishes overdrawn tokens from unlimited tokens and places minus before currency symbol', () => {
    const overdraft = parseNewApiTokenUsage(
      { data: { total_granted: 50_000_000, total_used: 50_100_000, total_available: -100_000 } },
      { unit: 'usd', quotaPerUnit: 500_000, everyMinutes: 30, zh: false },
    )
    expect(overdraft.wallet?.balance).toBe('-$0.20 / $100.00')

    const unlimPoolZero = parseNewApiTokenUsage(
      { data: { total_granted: 0, total_used: 500_000, total_available: -1 } },
      { unit: 'points', quotaPerUnit: 500_000, everyMinutes: 30, zh: false },
    )
    expect(unlimPoolZero.wallet?.balance).toBe('Unlimited · used 500k')

    const normal = parseNewApiTokenUsage(
      { data: { total_granted: 10_000_000, total_used: 1_000_000, total_available: 2_500_000 } },
      { unit: 'usd', quotaPerUnit: 500_000, everyMinutes: 60, zh: false },
    )
    expect(normal.wallet?.balance).toBe('$5.00 / $20.00')
  })

  it('normalizes tiny negative money to zero without minus sign and strips control characters from plan name', () => {
    const tiny = parseNewApiTokenUsage(
      { data: { name: 'Team\u202e\u200b\u0085Key', total_granted: 50_000_000, total_used: 50_000_010, total_available: -10 } },
      { unit: 'usd', quotaPerUnit: 500_000, everyMinutes: 15, zh: false },
    )
    expect(tiny.wallet?.balance).toBe('$0 / $100.00')
    expect(tiny.wallet?.balance).not.toContain('-$0.0')
    expect(tiny.plan).toBe('New API · Team Key')
    expect(tiny.plan).not.toMatch(/[\u200b\u202e\u0085]/)
  })

  it('handles unlimited and missing numbers honestly', () => {
    const unlim = parseNewApiTokenUsage(
      { data: { total_used: 1_000_000, total_available: -1, unlimited_quota: true } },
      { unit: 'points', quotaPerUnit: 500_000, everyMinutes: 15, zh: false },
    )
    expect(unlim.wallet?.balance).toBe('Unlimited · used 1M')

    expect(() =>
      parseNewApiTokenUsage({ code: false }, { unit: 'points', quotaPerUnit: 1, everyMinutes: 15, zh: false }),
    ).toThrow(/refused/)
    expect(() =>
      parseNewApiTokenUsage({ data: {} }, { unit: 'points', quotaPerUnit: 1, everyMinutes: 15, zh: false }),
    ).toThrow(/no usable quota numbers/)
  })
})

describe('buildOmniRouteReading', () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0)
  const fresh = new Date(now - 5 * 60_000).toISOString()

  it('rejects caches older than maxAgeHours even if huge quota numbers sit there', () => {
    const stale = new Date(now - 90 * 24 * 3_600_000).toISOString()
    const limits = { caches: { old: { fetchedAt: stale, quotas: { weekly: { used: 99, total: 100 } } } } }
    expect(() => buildOmniRouteReading(limits, { connections: [] }, { maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false })).toThrow(
      /No matching/,
    )
  })

  it('deduplicates colliding windowMinutes labels within 24 chars and caps at 20 windows', () => {
    const caches: Record<string, unknown> = {}
    for (let i = 0; i < 6; i++) {
      caches[`id-${i}`] = { fetchedAt: fresh, quotas: { weekly: { used: 50 - i, total: 100 } } }
    }
    const providers = { connections: Object.keys(caches).map((id) => ({ id, provider: 'openai-compatible-long-provider' })) }
    const out = buildOmniRouteReading(
      { caches },
      providers,
      { maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false },
    )
    const labels = (out.windows ?? []).map((w) => w.label)
    expect(labels.every((l) => typeof l === 'string' && l.length > 0 && l.length <= 24)).toBe(true)
    expect(new Set(labels).size).toBe(labels.length)

    const many: Record<string, unknown> = {}
    for (let i = 0; i < 12; i++) {
      many[`m-${i}`] = { fetchedAt: fresh, quotas: { '5h': { used: i * 10, total: 100 }, weekly: { used: 10, total: 100 } } }
    }
    const capped = buildOmniRouteReading({ caches: many }, { connections: [] }, { maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false })
    expect(capped.windows?.length).toBe(20)
  })

  it('rejects second-scale resetsAt instead of emitting an invalid schema value', () => {
    const seconds = 1_790_000_000
    const limits = { caches: { a: { fetchedAt: fresh, quotas: { '5h': { used: 10, total: 100, resetAt: seconds } } } } }
    const out = buildOmniRouteReading({ caches: limits.caches }, { connections: [] }, { maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false })
    expect(out.windows?.[0]?.resetsAt).toBeUndefined()
  })

  it('accepts millisecond strings and ISO reset strings and rejects second-scale strings', () => {
    const iso = '2027-01-05T01:00:36.000Z'
    const limits = {
      caches: {
        a: { fetchedAt: fresh, quotas: { '5h': { used: 10, total: 100, resetAt: '1790000000000' } } },
        b: { fetchedAt: fresh, quotas: { '5h': { used: 20, total: 100, resetAt: iso } } },
        c: { fetchedAt: fresh, quotas: { '5h': { used: 30, total: 100, resetAt: '1790000000' } } },
      },
    }
    const out = buildOmniRouteReading(limits, { connections: [] }, { maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false })
    const resets = (out.windows ?? []).map((w) => w.resetsAt)
    expect(resets).toContain(1_790_000_000_000)
    expect(resets).toContain(Date.parse(iso))
    expect(resets.filter((r) => r === undefined)).toHaveLength(1)
  })

  it('matches providerFilter against full provider name even when it is longer than the label tag', () => {
    const limits = {
      caches: {
        a: { fetchedAt: fresh, quotas: { weekly: { used: 10, total: 100 } } },
        b: { fetchedAt: fresh, quotas: { weekly: { used: 20, total: 100 } } },
      },
    }
    const providers = {
      connections: [
        { id: 'a', provider: 'openai-compatible-codex' },
        { id: 'b', provider: 'gemini-cli' },
      ],
    }
    const out = buildOmniRouteReading(limits, providers, { providerFilter: 'openai-compatible', maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false })
    expect(out.windows?.length).toBe(1)
    expect(out.windows?.[0]?.usedPercent).toBe(10)
    const label = out.windows?.[0]?.label
    // Only one window left after filtering, so no collision label is needed.
    expect(label).toBeUndefined()
  })

  it('matches providerFilter on raw provider strings with spaces or long names', () => {
    const longProvider = `openai compatible ${'x'.repeat(80)}`
    const limits = {
      caches: {
        a: { fetchedAt: fresh, quotas: { weekly: { used: 15, total: 100 } } },
        b: { fetchedAt: fresh, quotas: { weekly: { used: 25, total: 100 } } },
      },
    }
    const providers = {
      connections: [
        { id: 'a', provider: 'openai compatible' },
        { id: 'b', provider: longProvider },
      ],
    }
    const spaceHit = buildOmniRouteReading(limits, providers, { providerFilter: 'openai compatible', maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false })
    expect(spaceHit.windows).toHaveLength(2)

    const exactLongHit = buildOmniRouteReading(limits, providers, { providerFilter: `openai compatible ${'x'.repeat(80)}`, maxAgeHours: 24, nowMs: now, everyMinutes: 15, zh: false })
    expect(exactLongHit.windows).toHaveLength(1)
    expect(exactLongHit.windows?.[0]?.usedPercent).toBe(25)
    expect(JSON.stringify(exactLongHit)).not.toContain('x'.repeat(20))
  })
})

describe('extractProviderMap & parsePositiveInt', () => {
  it('never reads email-like name or label fields from connections', () => {
    const map = extractProviderMap({
      connections: [
        { id: 'c1', name: 'person@example.com', label: 'person@example.com', provider: 'codex' },
        { id: 'c2', email: 'other@example.com' },
        { id: 'c3', name: 'fallback-only@example.com' },
      ],
    })
    expect(map.get('c1')).toEqual({ tag: 'codex', provider: 'codex' })
    expect(map.get('c2')).toBeUndefined()
    expect(map.get('c3')).toBeUndefined()
    expect(JSON.stringify([...map.entries()])).not.toContain('@')
  })

  it('falls back safely on bad or sub-one positive int text', () => {
    expect(parsePositiveInt('abc', 24)).toBe(24)
    expect(parsePositiveInt('-5', 24)).toBe(24)
    expect(parsePositiveInt('0', 24)).toBe(24)
    expect(parsePositiveInt('0.5', 500_000)).toBe(500_000)
    expect(parsePositiveInt('0.9', 24)).toBe(24)
    expect(parsePositiveInt('1.5', 1)).toBe(1)
    expect(parsePositiveInt('6', 24)).toBe(6)
  })
})
