import { isIP } from 'net'
import { lookup } from 'dns/promises'
import { createLogger } from '../utils/logger'

const localDnsLogger = createLogger('LocalDns')

const LOOKUP_TIMEOUT_MS = 2000

interface ParsedServer {
  host: string
  port?: number
  scheme: boolean
}

export interface LocalDnsApplyResult {
  servers: string[]
  unresolved: string[]
  skipped: string[]
  addedRouteExcludes: string[]
  addedDomains: string[]
}

interface NormalizedServers {
  entries: string[]
  ips: string[]
  unresolved: string[]
  skipped: string[]
}

function parseServer(raw: string): ParsedServer | null {
  const value = raw.trim()
  if (!value) return null

  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
    return { host: value, scheme: true }
  }

  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close === -1) return null
    const host = value.slice(1, close)
    const rest = value.slice(close + 1)
    if (!rest) return { host, scheme: false }
    if (!rest.startsWith(':')) return null
    const port = Number(rest.slice(1))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port, scheme: false }
  }

  const colonCount = (value.match(/:/g) || []).length
  if (colonCount === 0) return { host: value, scheme: false }
  if (colonCount > 1) {
    // IPv6 字面量（不带端口）
    return isIP(value) ? { host: value, scheme: false } : null
  }

  const [host, portText] = value.split(':')
  if (!host) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port, scheme: false }
}

function formatServer(host: string, port: number | undefined): string {
  if (port === undefined) return host
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function pushUnique(list: string[], value: string, seen: Set<string>): void {
  const key = value.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  list.push(value)
}

async function resolveHost(host: string): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('lookup timeout')), LOOKUP_TIMEOUT_MS)
    timer.unref?.()
  })
  try {
    const addresses = await Promise.race([lookup(host, { all: true }), timeout])
    const ipv4 = addresses.find((address) => address.family === 4)
    const ipv6 = addresses.find((address) => address.family === 6)
    return ipv4?.address ?? ipv6?.address ?? null
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function normalizeServers(servers: string[]): Promise<NormalizedServers> {
  const entries: string[] = []
  const ips: string[] = []
  const unresolved: string[] = []
  const skipped: string[] = []
  const seenEntries = new Set<string>()
  const seenIps = new Set<string>()

  for (const raw of servers) {
    if (typeof raw !== 'string') continue
    const parsed = parseServer(raw)
    if (!parsed) {
      skipped.push(raw.trim())
      continue
    }
    if (parsed.scheme) {
      // DoH / DoT 等带协议的地址直接交给内核，无法推导 TUN 排除 IP。
      pushUnique(entries, parsed.host, seenEntries)
      continue
    }

    const version = isIP(parsed.host)
    if (version) {
      pushUnique(entries, formatServer(parsed.host, parsed.port), seenEntries)
      pushUnique(ips, parsed.host, seenIps)
      continue
    }

    if (!/^[a-z\d._-]+$/i.test(parsed.host)) {
      skipped.push(raw.trim())
      continue
    }

    const resolved = await resolveHost(parsed.host)
    if (resolved) {
      pushUnique(entries, formatServer(resolved, parsed.port), seenEntries)
      pushUnique(ips, resolved, seenIps)
    } else {
      // 域名暂不可解析时仍交给内核（其 default-nameserver 可能能解析），但不做 TUN 排除。
      unresolved.push(parsed.host)
      pushUnique(entries, formatServer(parsed.host, parsed.port), seenEntries)
    }
  }

  return { entries, ips, unresolved, skipped }
}

/**
 * 将局域网已有 DNS 注入最终内核配置。返回 null 表示本次没有可注入的服务器。
 * 配置优先级高于订阅与覆写，但 direct-nameserver / fake-ip-filter 采用合并而非替换，
 * 以免丢掉订阅里已有的兜底项。
 */
export async function applyLocalDnsConfig(
  profile: IMihomoConfig,
  config: ILocalDnsConfig | undefined
): Promise<LocalDnsApplyResult | null> {
  if (!config?.enabled) return null

  const { entries, ips, unresolved, skipped } = await normalizeServers(
    Array.isArray(config.servers) ? config.servers : []
  )
  if (entries.length === 0) return null

  for (const value of unresolved) {
    localDnsLogger.warn(`Local DNS server "${value}" could not be resolved, keeping the hostname`)
  }
  for (const value of skipped) {
    localDnsLogger.warn(`Ignoring invalid local DNS server "${value}"`)
  }

  const result: LocalDnsApplyResult = {
    servers: entries,
    unresolved,
    skipped,
    addedRouteExcludes: [],
    addedDomains: []
  }

  const dns = (profile.dns ??= {} as IMihomoDNSConfig)
  dns.enable = true
  dns['direct-nameserver'] = mergeLists(entries, dns['direct-nameserver'])

  const domains = Array.isArray(config.domains)
    ? [...new Set(config.domains.map((item) => String(item).trim()).filter(Boolean))]
    : []
  if (domains.length > 0) {
    const policy = dns['nameserver-policy'] ? { ...dns['nameserver-policy'] } : {}
    for (const domain of domains) policy[domain] = [...entries]
    dns['nameserver-policy'] = policy

    if (config.addToFakeIpFilter) {
      dns['fake-ip-filter'] = mergeLists(domains, dns['fake-ip-filter'])
      result.addedDomains = domains
    }
  }

  if (profile.tun?.enable === true && ips.length > 0) {
    const routeExcludeAddress = mergeLists(
      ips.map((ip) => (isIP(ip) === 6 ? `${ip}/128` : `${ip}/32`)),
      profile.tun['route-exclude-address']
    )
    profile.tun['route-exclude-address'] = routeExcludeAddress
    result.addedRouteExcludes = routeExcludeAddress
  }

  return result
}

function mergeLists(primary: string[], secondary: string[] | undefined): string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const value of [...primary, ...(Array.isArray(secondary) ? secondary : [])]) {
    if (typeof value !== 'string') continue
    pushUnique(merged, value.trim(), seen)
  }
  return merged
}
