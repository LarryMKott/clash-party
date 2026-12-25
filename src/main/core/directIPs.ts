import { isIP } from 'net'

export interface DirectIPsApplyResult {
  cidrs: string[]
  addedRouteExcludes: string[]
  addedRules: string[]
}

/** 兼容 [2001:db8::1] 这类带方括号的 IPv6 字面量 */
function stripBrackets(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

/**
 * 把用户输入的纯 IP 或 CIDR 归一化为 CIDR 列表。
 * 纯 IPv4 补 /32，纯 IPv6 补 /128；非法项直接丢弃。
 */
export function normalizeDirectIPs(inputs?: string[]): string[] {
  if (!Array.isArray(inputs)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of inputs) {
    if (typeof raw !== 'string') continue
    const value = raw.trim().toLowerCase()
    if (!value) continue
    let cidr: string | undefined
    if (value.includes('/')) {
      const [rawIp, prefixText, ...rest] = value.split('/')
      const ip = stripBrackets(rawIp)
      if (rest.length > 0 || !/^\d+$/.test(prefixText)) continue
      const version = isIP(ip)
      const prefix = Number(prefixText)
      if (
        !version ||
        !Number.isInteger(prefix) ||
        prefix < 0 ||
        prefix > (version === 4 ? 32 : 128)
      ) {
        continue
      }
      cidr = `${ip}/${prefix}`
    } else {
      const ip = stripBrackets(value)
      const version = isIP(ip)
      if (!version) continue
      cidr = `${ip}/${version === 4 ? 32 : 128}`
    }
    if (seen.has(cidr)) continue
    seen.add(cidr)
    result.push(cidr)
  }
  return result
}

/**
 * 系统代理 bypass 使用场景：Windows 等平台只接受主机/IP，不接受 CIDR。
 * 仅对精确主机 IP（/32、/128）生成 bypass 项，其余网段由 TUN 与内核规则兜底。
 * Windows 的 IPv6 绕过项使用 [ip] 形式。
 */
export function directIPsToBypassEntries(
  inputs?: string[],
  targetPlatform: NodeJS.Platform = process.platform
): string[] {
  return normalizeDirectIPs(inputs)
    .filter((cidr) => (cidr.includes(':') ? cidr.endsWith('/128') : cidr.endsWith('/32')))
    .map((cidr) => {
      const ip = cidr.slice(0, cidr.lastIndexOf('/'))
      return targetPlatform === 'win32' && ip.includes(':') ? `[${ip}]` : ip
    })
}

function mergeUnique(list: string[], additions: string[]): { merged: string[]; added: string[] } {
  const merged = [...list]
  const seen = new Set(list.map((entry) => entry.trim().toLowerCase()))
  const added: string[] = []
  for (const entry of additions) {
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
    added.push(entry)
  }
  return { merged, added }
}

/**
 * 在最终内核配置中注入「直连 IP」：
 * 1. TUN 路由排除，避免 TCP 流量被 TUN 接管后进入代理；
 * 2. rules 最前面插入 IP-CIDR / IP-CIDR6 DIRECT，覆盖内核入站与未开 TUN 的场景。
 */
export function applyDirectIPs(profile: IMihomoConfig, inputs?: string[]): DirectIPsApplyResult {
  const cidrs = normalizeDirectIPs(inputs)
  if (cidrs.length === 0) return { cidrs: [], addedRouteExcludes: [], addedRules: [] }

  let addedRouteExcludes: string[] = []
  if (profile.tun) {
    const existing = Array.isArray(profile.tun['route-exclude-address'])
      ? profile.tun['route-exclude-address']
      : []
    const { merged, added } = mergeUnique(existing, cidrs)
    profile.tun['route-exclude-address'] = merged
    addedRouteExcludes = added
  }

  const directRules = cidrs.map((cidr) => {
    const ruleType = cidr.includes(':') ? 'IP-CIDR6' : 'IP-CIDR'
    return `${ruleType},${cidr},DIRECT,no-resolve`
  })
  const existingRules = Array.isArray(profile.rules) ? (profile.rules as unknown as string[]) : []
  const ruleStrings = existingRules.map((rule) =>
    Array.isArray(rule) ? rule.join(',') : String(rule)
  )
  const existingRuleSet = new Set(ruleStrings.map((rule) => rule.trim().toLowerCase()))
  const addedRules = directRules.filter((rule) => !existingRuleSet.has(rule.toLowerCase()))
  if (addedRules.length > 0) {
    profile.rules = [...addedRules, ...existingRules] as unknown as []
  }

  return { cidrs, addedRouteExcludes, addedRules }
}

function ipv4CidrToPacMatch(cidr: string): string | undefined {
  const [ip, prefixText] = cidr.split('/')
  const prefix = Number(prefixText)
  if (isIP(ip) !== 4 || prefix === 32) return undefined
  const parts = ip.split('.').map(Number)
  const maskParts = Array.from({ length: 4 }, (_, index) => {
    const bits = Math.max(0, Math.min(8, prefix - index * 8))
    return bits === 0 ? 0 : (0xff << (8 - bits)) & 0xff
  })
  const network = parts.map((part, index) => part & maskParts[index]).join('.')
  const mask = maskParts.join('.')
  return `isInNet(host, "${network}", "${mask}")`
}

/**
 * 为默认 PAC 脚本生成直连判断片段；用户自定义 PAC 时不注入，避免改动用户脚本。
 */
export function buildDirectIPsPacGuard(inputs?: string[]): string {
  const checks: string[] = []
  for (const cidr of normalizeDirectIPs(inputs)) {
    const [ip, prefixText] = cidr.split('/')
    const isExactHost = ip.includes(':') ? prefixText === '128' : prefixText === '32'
    if (isExactHost) {
      checks.push(`host === "${ip}"`)
      // Windows PAC 传入的 IPv6 主机可能带方括号
      if (ip.includes(':')) checks.push(`host === "[${ip}]"`)
    } else {
      const match = ipv4CidrToPacMatch(cidr)
      if (match) checks.push(match)
    }
  }
  if (checks.length === 0) return ''
  return `if (${checks.join(' || ')}) return "DIRECT;";`
}
