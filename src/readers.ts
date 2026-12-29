import { PluginError } from '@antumi/plugin-sdk'

export type UnitMode = 'points' | 'usd' | 'cny'

export interface NewApiOptions {
  unit: UnitMode
  quotaPerUnit: number
  everyMinutes: number
  zh: boolean
}

export interface OmniRouteOptions {
  connectionId?: string
  providerFilter?: string
  maxAgeHours: number
  nowMs: number
  everyMinutes: number
  zh: boolean
}

export interface WindowItem {
  windowMinutes: number
  usedPercent: number
  resetsAt?: number
  model?: string
  label?: string
}

export interface QuotaOutput {
  plan?: string
  windows?: WindowItem[]
  wallet?: { balance: string }
  nextReadMinutes: number
}

const MAX_BALANCE_LEN = 60
const MAX_PLAN_LEN = 120
const MAX_LABEL_LEN = 24
const MAX_WINDOWS = 20
const EARLIEST_RESET_MS = 946_684_800_000
const CLOCK_SKEW_MS = 5 * 60_000

// Numeric strings are accepted only when they are plain decimal numbers.
function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Strip the trailing /v1 (or /api/v1 normalized to /api) that users copy from OpenAI-compatible
// clients, and refuse URLs that carry credentials, query strings or fragments.
export function normalizeBaseUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new PluginError('Endpoint is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PluginError('Endpoint must use http or https')
  }
  if (url.username || url.password) {
    throw new PluginError('Put credentials in the token setting, not in the URL')
  }
  if (url.search || url.hash) {
    throw new PluginError('Endpoint URL must not contain a query string or fragment')
  }
  let path = url.pathname.replace(/\/+$/, '')
  for (const suffix of ['/api/v1', '/v1', '/api']) {
    if (path.toLowerCase().endsWith(suffix)) {
      path = path.slice(0, -suffix.length)
      break
    }
  }
  path = path.replace(/\/+$/, '')
  return `${url.origin}${path}`
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 100) / 100))
}

// Compact enough that balance text stays well under 60 characters for huge counters.
function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s
}

function compactPoints(n: number): string {
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  if (abs >= 1e12) return `${sign}${trimZeros((abs / 1e12).toFixed(2))}T`
  if (abs >= 1e9) return `${sign}${trimZeros((abs / 1e9).toFixed(2))}B`
  if (abs >= 1e6) return `${sign}${trimZeros((abs / 1e6).toFixed(2))}M`
  if (abs >= 1e4) return `${sign}${trimZeros((abs / 1e3).toFixed(1))}k`
  return `${sign}${Math.round(abs)}`
}

function formatMoneyAbs(abs: number): string {
  if (abs >= 1e9) return `${trimZeros((abs / 1e9).toFixed(2))}B`
  if (abs >= 1e6) return `${trimZeros((abs / 1e6).toFixed(2))}M`
  if (abs < 0.01) return trimZeros(abs.toFixed(4))
  return abs.toFixed(2)
}

function cleanPlanText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return undefined
  return cleaned.slice(0, 80)
}

export function parseNewApiTokenUsage(body: unknown, opts: NewApiOptions): QuotaOutput {
  if (!isRecord(body)) {
    throw new PluginError(opts.zh ? '网关返回的内容不是 JSON 对象' : 'Gateway response is not a JSON object')
  }
  if (body.code === false) {
    throw new PluginError(opts.zh ? '网关拒绝了这次额度查询，请检查令牌权限' : 'Gateway refused the quota query; check token permissions')
  }
  const data = isRecord(body.data) ? body.data : undefined
  if (!data) {
    throw new PluginError(opts.zh ? '网关响应里缺少 data 字段，不是兼容的 /api/usage/token 格式' : 'Response is missing data; not a compatible /api/usage/token response')
  }
  const totalGranted = finiteNumber(data.total_granted)
  const totalUsed = finiteNumber(data.total_used)
  const totalAvailable = finiteNumber(data.total_available)
  // New API marks unlimited tokens explicitly (total_granted 0 with negative total_available); an
  // overdrawn token (positive total_granted, negative total_available) is not unlimited.
  const unlimited =
    data.unlimited_quota === true ||
    (totalAvailable !== undefined && totalAvailable < 0 && (totalGranted === undefined || totalGranted === 0))

  const scale = (n: number): number => (opts.unit === 'points' ? n : n / opts.quotaPerUnit)
  const renderAmount = (n: number): string => {
    const v = scale(n)
    if (opts.unit === 'usd' || opts.unit === 'cny') {
      const mag = formatMoneyAbs(Math.abs(v))
      const sign = mag === '0' || v === 0 ? '' : v < 0 ? '-' : ''
      return `${sign}${opts.unit === 'usd' ? '$' : '¥'}${mag}`
    }
    return compactPoints(n)
  }

  let balance: string
  if (unlimited) {
    const usedText = totalUsed !== undefined ? renderAmount(totalUsed) : ''
    balance = opts.zh
      ? usedText ? `无限额度 · 已用 ${usedText}` : '无限额度'
      : usedText ? `Unlimited · used ${usedText}` : 'Unlimited'
  } else if (totalAvailable !== undefined) {
    if (totalGranted !== undefined && totalGranted > 0) {
      balance = opts.unit === 'points'
        ? `${compactPoints(totalAvailable)} / ${compactPoints(totalGranted)} ${opts.zh ? '点' : 'pts'}`
        : `${renderAmount(totalAvailable)} / ${renderAmount(totalGranted)}`
    } else {
      balance = opts.unit === 'points'
        ? `${compactPoints(totalAvailable)} ${opts.zh ? '点可用' : 'pts left'}`
        : renderAmount(totalAvailable)
    }
  } else if (totalUsed !== undefined) {
    balance = opts.zh ? `已用 ${renderAmount(totalUsed)}` : `Used ${renderAmount(totalUsed)}`
  } else {
    throw new PluginError(opts.zh ? '网关没有返回可用的额度数字' : 'Response has no usable quota numbers')
  }

  const name = cleanPlanText(data.name)
  const plan = (name ? `New API · ${name}` : 'New API').slice(0, MAX_PLAN_LEN)
  if (balance.length > MAX_BALANCE_LEN) balance = balance.slice(0, MAX_BALANCE_LEN)
  return { plan, wallet: { balance }, nextReadMinutes: opts.everyMinutes }
}

// Only keys that name a duration window map to minutes. Wallet-like counters (cash, credit, voucher)
// and opaque model buckets without a duration are skipped rather than given invented windows.
export function windowMinutesOfKey(rawKey: string): number | undefined {
  const k = rawKey.trim().toLowerCase()
  if (!k) return undefined
  if (/^(available|voucher|cash|balance|wallet|credits?|tokens)$/i.test(k)) return undefined
  if (k === '5h' || k === 'session' || k === 'session (5h)' || k === 'code_5h' || /^window_?5h$/.test(k)) return 300
  if (k === 'weekly' || k === 'weekly (7d)' || k === '7d' || k === 'code_7d' || /^window_?7d$/.test(k) || k === 'window_weekly') return 10_080
  if (k === 'daily' || k === '1d' || k === 'dailyops' || /^window_?daily$/.test(k)) return 1_440
  if (k === 'monthly' || k === '30d' || k === 'code_monthly' || /^window_?monthly$/.test(k)) return 43_200
  return undefined
}

export type ProviderInfo = { tag: string; provider: string }

function cleanTag(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 10) || 'conn'
}

// Connection labels come only from the provider field, never from connection names or emails.
// `provider` keeps the full name for filtering; `tag` is only the short label prefix.
export function extractProviderMap(providersBody: unknown): Map<string, ProviderInfo> {
  const map = new Map<string, ProviderInfo>()
  if (!isRecord(providersBody)) return map
  const list = Array.isArray(providersBody.connections) ? providersBody.connections : []
  for (const item of list) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const p = typeof item.provider === 'string' ? item.provider : typeof item.providerId === 'string' ? item.providerId : undefined
    if (p && p.trim()) {
      map.set(item.id, { tag: cleanTag(p), provider: p.trim() })
    }
  }
  return map
}

function resetMsOf(value: unknown): number | undefined {
  if (typeof value === 'number') {
    // Only accept values already in milliseconds; a seconds-scale number is rejected rather than guessed.
    return Number.isFinite(value) && value >= EARLIEST_RESET_MS ? Math.round(value) : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      return Number.isFinite(n) && n >= EARLIEST_RESET_MS ? Math.round(n) : undefined
    }
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) && ms >= EARLIEST_RESET_MS ? ms : undefined
  }
  return undefined
}

export function buildOmniRouteReading(
  limitsBody: unknown,
  providersBody: unknown,
  opts: OmniRouteOptions
): QuotaOutput {
  if (!isRecord(limitsBody) || !isRecord(limitsBody.caches)) {
    throw new PluginError(opts.zh ? 'OmniRoute 返回里缺少 caches 缓存' : 'OmniRoute response is missing caches')
  }
  const providerMap = extractProviderMap(providersBody)
  const wantedId = opts.connectionId?.trim() || ''
  const filter = opts.providerFilter?.trim().toLowerCase() || ''
  const maxAgeMs = (opts.maxAgeHours > 0 ? opts.maxAgeHours : 24) * 3_600_000

  type Candidate = { windowMinutes: number; usedPercent: number; resetsAt?: number; group: string; planTier?: string }
  const candidates: Candidate[] = []
  const connectionIds = Object.keys(limitsBody.caches).sort()

  for (const id of connectionIds) {
    if (wantedId && id !== wantedId) continue
    const info = providerMap.get(id) ?? { tag: 'conn', provider: 'conn' }
    const providerTag = info.tag
    if (!wantedId && filter && !info.provider.toLowerCase().includes(filter)) continue
    const entry = limitsBody.caches[id]
    if (!isRecord(entry)) continue
    const fetchedMs = typeof entry.fetchedAt === 'string' ? Date.parse(entry.fetchedAt) : NaN
    if (!Number.isFinite(fetchedMs)) continue
    const age = opts.nowMs - fetchedMs
    if (age < -CLOCK_SKEW_MS || age > maxAgeMs) continue

    const quotas = isRecord(entry.quotas) ? entry.quotas : undefined
    if (!quotas) continue
    const planTier = cleanPlanText(entry.plan)?.slice(0, 24)
    for (const [qkey, qval] of Object.entries(quotas)) {
      const windowMinutes = windowMinutesOfKey(qkey)
      if (windowMinutes === undefined || !isRecord(qval)) continue
      if (qval.unlimited === true) continue

      let usedPercent: number | undefined
      const used = finiteNumber(qval.used)
      const total = finiteNumber(qval.total)
      const remainingPct = finiteNumber(qval.remainingPercentage)
      if (used !== undefined && total !== undefined && total > 0 && used >= 0) {
        usedPercent = used / total * 100
      } else if (remainingPct !== undefined) {
        usedPercent = 100 - remainingPct
      }
      if (usedPercent === undefined) continue

      const resetsAt = resetMsOf(qval.resetAt)
      const group = providerTag
      candidates.push({
        windowMinutes,
        usedPercent: clampPercent(usedPercent),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        group,
        ...(planTier !== undefined ? { planTier } : {}),
      })
    }
  }

  // Highest-used windows first so when there are more than 20 the near-limit ones survive.
  candidates.sort((a, b) => b.usedPercent - a.usedPercent || a.windowMinutes - b.windowMinutes || a.group.localeCompare(b.group))
  const totalCount = candidates.length
  const shown = candidates.slice(0, MAX_WINDOWS)

  // Disambiguate equal windowMinutes only when they collide, so a single connection shows native window names.
  const baseCounts = new Map<string, number>()
  for (const w of shown) {
    const k = String(w.windowMinutes)
    baseCounts.set(k, (baseCounts.get(k) ?? 0) + 1)
  }
  const usedLabels = new Map<string, number>()
  const windows: WindowItem[] = shown.map((w) => {
    const baseKey = String(w.windowMinutes)
    const out: WindowItem = { windowMinutes: w.windowMinutes, usedPercent: w.usedPercent }
    if (w.resetsAt !== undefined) out.resetsAt = w.resetsAt
    if ((baseCounts.get(baseKey) ?? 0) > 1) {
      const prefix = w.group.slice(0, MAX_LABEL_LEN - 4) || 'c'
      const nthKey = `${baseKey}:${prefix}`
      const nth = (usedLabels.get(nthKey) ?? 0) + 1
      usedLabels.set(nthKey, nth)
      out.label = `${prefix}#${nth}`.slice(0, MAX_LABEL_LEN)
    }
    return out
  })

  if (windows.length === 0) {
    throw new PluginError(
      opts.zh
        ? '没有符合条件的窗口缓存：缓存可能过旧或已被筛选条件排除'
        : 'No matching quota windows in cache (cache too old or filtered out)',
    )
  }

  let plan: string
  if (wantedId) {
    const tag = providerMap.get(wantedId)?.tag ?? cleanTag(wantedId)
    const tier = candidates.find((c) => c.planTier)?.planTier
    plan = `OmniRoute · ${tag}${tier ? ` ${tier}` : ''}`
  } else {
    plan = totalCount > shown.length
      ? `OmniRoute · ${shown.length}/${totalCount} windows`
      : `OmniRoute · ${shown.length} ${opts.zh ? '个窗口' : shown.length === 1 ? 'window' : 'windows'}`
  }

  return { plan: plan.slice(0, MAX_PLAN_LEN), windows, nextReadMinutes: opts.everyMinutes }
}

export function parsePositiveInt(raw: string, fallback: number): number {
  const n = Number(String(raw).trim())
  if (!Number.isFinite(n)) return fallback
  const floored = Math.floor(n)
  return floored >= 1 ? floored : fallback
}
