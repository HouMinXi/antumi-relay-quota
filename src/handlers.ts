import { PluginError, type PluginCallFields, type PluginQuotas } from '@antumi/plugin-sdk'
import {
  buildOmniRouteReading,
  normalizeBaseUrl,
  parseNewApiTokenUsage,
  parsePositiveInt,
  type QuotaOutput,
  type UnitMode,
} from './readers.js'

const MAX_BODY_BYTES = 4 * 1024 * 1024

const text = (context: PluginCallFields, zh: string, en: string): string => (context.locale === 'en' ? en : zh)

// Bounded reader so an unexpected large body cannot exhaust memory before parsing.
async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        await reader.cancel()
        throw new Error('body too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

async function getJson(url: string, token: string, context: PluginCallFields): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: context.signal,
      redirect: 'error',
    })
  } catch (error) {
    if (context.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new PluginError(text(context, '请求已取消或已超时', 'Request cancelled or timed out'))
    }
    throw new PluginError(text(context, '连不上网关地址', 'Cannot reach gateway'))
  }
  if (response.status === 401 || response.status === 403) {
    throw new PluginError(text(context, '访问令牌无效或没有权限（401/403），请检查令牌类型是否选对', 'Token rejected or missing permission (401/403); check the token type for this mode'))
  }
  if (!response.ok) {
    throw new PluginError(text(context, `网关返回 HTTP ${response.status}`, `Gateway returned HTTP ${response.status}`))
  }
  let raw: string
  try {
    raw = await readBoundedText(response)
  } catch {
    throw new PluginError(text(context, '网关返回体过大或读取失败', 'Gateway body too large or unreadable'))
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new PluginError(text(context, '网关返回的不是有效 JSON', 'Gateway did not return valid JSON'))
  }
}

function baseUrlOf(context: PluginCallFields): string {
  const raw = String(context.settings.endpoint ?? '').trim()
  if (!raw) throw new PluginError(text(context, '请在插件设置里填写服务地址', 'Enter the endpoint URL in plugin settings'))
  return normalizeBaseUrl(raw)
}

function everyMinutesOf(context: PluginCallFields): number {
  // Host select options already bound this to 5..240; keep bounds as a defensive clamp.
  return Math.min(1440, Math.max(5, parsePositiveInt(String(context.settings.every ?? '15'), 15)))
}

function unitOf(context: PluginCallFields): UnitMode {
  const u = String(context.settings.unit ?? 'points')
  return u === 'usd' || u === 'cny' ? u : 'points'
}

export function createHandlers(): { quotas: PluginQuotas } {
  return {
    quotas: {
      async relay(context): Promise<QuotaOutput> {
        const token = String(context.secrets.token ?? '').trim()
        if (!token) {
          throw new PluginError(text(context, '请在插件设置里填写访问令牌', 'Enter the access token in plugin settings'))
        }
        const base = baseUrlOf(context)
        const every = everyMinutesOf(context)
        const mode = String(context.settings.mode ?? 'newapi')

        if (context.signal.aborted) {
          throw new PluginError(text(context, '请求已取消或已超时', 'Request cancelled or timed out'))
        }

        if (mode === 'omniroute') {
          const [limits, providers] = await Promise.all([
            getJson(`${base}/api/usage/provider-limits`, token, context),
            getJson(`${base}/api/providers`, token, context).catch((error: unknown) => {
              if (context.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
              return undefined
            }),
          ])
          if (context.signal.aborted) {
            throw new PluginError(text(context, '请求已取消或已超时', 'Request cancelled or timed out'))
          }
          const maxAgeHours = parsePositiveInt(String(context.settings.maxAgeHours ?? '24'), 24)
          const connectionId = String(context.settings.connectionId ?? '').trim()
          const providerFilter = String(context.settings.providerFilter ?? '').trim()
          return buildOmniRouteReading(limits, providers, {
            ...(connectionId ? { connectionId } : {}),
            ...(providerFilter ? { providerFilter } : {}),
            maxAgeHours,
            nowMs: Date.now(),
            everyMinutes: every,
            zh: context.locale !== 'en',
          })
        }

        const body = await getJson(`${base}/api/usage/token`, token, context)
        return parseNewApiTokenUsage(body, {
          unit: unitOf(context),
          quotaPerUnit: parsePositiveInt(String(context.settings.quotaPerUnit ?? '500000'), 500_000),
          everyMinutes: every,
          zh: context.locale !== 'en',
        })
      },
    },
  }
}
