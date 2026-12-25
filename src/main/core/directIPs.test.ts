import { describe, expect, it } from 'vitest'
import {
  applyDirectIPs,
  buildDirectIPsPacGuard,
  directIPsToBypassEntries,
  normalizeDirectIPs
} from './directIPs'

describe('normalizeDirectIPs', () => {
  it('adds /32 and /128 to plain IPs and normalizes case', () => {
    expect(normalizeDirectIPs(['163.47.43.235', ' 2001:DB8::1 ', '2001:db8::1'])).toEqual([
      '163.47.43.235/32',
      '2001:db8::1/128'
    ])
  })

  it('keeps valid CIDR ranges and drops invalid entries', () => {
    expect(
      normalizeDirectIPs([
        '192.168.1.0/24',
        '2001:db8::/32',
        '163.47.43.235/33',
        '2001:db8::/129',
        'example.com/24',
        '10.0.0.1/',
        '10.0.0.1/abc',
        ''
      ])
    ).toEqual(['192.168.1.0/24', '2001:db8::/32'])
  })

  it('deduplicates equivalent entries and tolerates undefined', () => {
    expect(normalizeDirectIPs(['163.47.43.235', '163.47.43.235/32', '163.47.43.235'])).toEqual([
      '163.47.43.235/32'
    ])
    expect(normalizeDirectIPs(undefined)).toEqual([])
  })

  it('accepts bracketed IPv6 literals with or without prefix', () => {
    expect(normalizeDirectIPs(['[2001:DB8::1]', '[2001:db8::1]/128', '[2001:db8::]/48'])).toEqual([
      '2001:db8::1/128',
      '2001:db8::/48'
    ])
  })
})

describe('directIPsToBypassEntries', () => {
  it('exports only exact host IPs for system proxy bypass', () => {
    expect(
      directIPsToBypassEntries(['163.47.43.235', '192.168.1.0/24', '2001:db8::1'], 'linux')
    ).toEqual(['163.47.43.235', '2001:db8::1'])
  })

  it('brackets IPv6 bypass entries on Windows', () => {
    expect(
      directIPsToBypassEntries(['163.47.43.235', '2001:db8::1', '2001:db8::/32'], 'win32')
    ).toEqual(['163.47.43.235', '[2001:db8::1]'])
  })
})

describe('applyDirectIPs', () => {
  it('prepends DIRECT rules and appends TUN route exclusions', () => {
    const profile = {
      tun: { enable: true, 'route-exclude-address': ['192.168.0.0/16'] },
      rules: ['DOMAIN,example.com,Proxy']
    } as unknown as IMihomoConfig

    const result = applyDirectIPs(profile, ['163.47.43.235', '192.168.0.0/16'])

    expect(result.cidrs).toEqual(['163.47.43.235/32', '192.168.0.0/16'])
    expect(result.addedRouteExcludes).toEqual(['163.47.43.235/32'])
    expect(profile.tun?.['route-exclude-address']).toEqual(['192.168.0.0/16', '163.47.43.235/32'])
    expect(profile.rules).toEqual([
      'IP-CIDR,163.47.43.235/32,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'DOMAIN,example.com,Proxy'
    ])
  })

  it('uses IP-CIDR6 for IPv6 addresses and /128 for TUN exclusion', () => {
    const profile = {
      tun: { enable: true, 'route-exclude-address': [] },
      rules: ['MATCH,Proxy']
    } as unknown as IMihomoConfig

    const result = applyDirectIPs(profile, ['[2001:db8::1]', '2001:db8::/32'])

    expect(result.cidrs).toEqual(['2001:db8::1/128', '2001:db8::/32'])
    expect(profile.tun?.['route-exclude-address']).toEqual(['2001:db8::1/128', '2001:db8::/32'])
    expect(profile.rules).toEqual([
      'IP-CIDR6,2001:db8::1/128,DIRECT,no-resolve',
      'IP-CIDR6,2001:db8::/32,DIRECT,no-resolve',
      'MATCH,Proxy'
    ])
  })

  it('does not duplicate existing DIRECT rules', () => {
    const profile = {
      tun: { enable: true, 'route-exclude-address': [] },
      rules: ['IP-CIDR,163.47.43.235/32,DIRECT,no-resolve']
    } as unknown as IMihomoConfig

    const result = applyDirectIPs(profile, ['163.47.43.235'])

    expect(result.addedRules).toEqual([])
    expect(profile.rules).toEqual(['IP-CIDR,163.47.43.235/32,DIRECT,no-resolve'])
  })

  it('does not create a TUN section when TUN is absent', () => {
    const profile = { rules: [] } as unknown as IMihomoConfig
    applyDirectIPs(profile, ['163.47.43.235'])
    expect(profile.tun).toBeUndefined()
    expect(profile.rules).toEqual(['IP-CIDR,163.47.43.235/32,DIRECT,no-resolve'])
  })

  it('is a no-op when no valid IP is provided', () => {
    const profile = { tun: { enable: true }, rules: ['MATCH,Proxy'] } as unknown as IMihomoConfig
    const result = applyDirectIPs(profile, ['not-an-ip'])
    expect(result.cidrs).toEqual([])
    expect(profile.tun?.['route-exclude-address']).toBeUndefined()
    expect(profile.rules).toEqual(['MATCH,Proxy'])
  })
})

describe('buildDirectIPsPacGuard', () => {
  it('generates exact host and IPv4 subnet PAC checks, including bracketed IPv6 host', () => {
    expect(buildDirectIPsPacGuard(['163.47.43.235', '192.168.1.0/24', '2001:db8::1'])).toBe(
      'if (host === "163.47.43.235" || isInNet(host, "192.168.1.0", "255.255.255.0") || host === "2001:db8::1" || host === "[2001:db8::1]") return "DIRECT;";'
    )
  })

  it('does not treat IPv6 /32 subnets as exact hosts', () => {
    expect(buildDirectIPsPacGuard(['2001:db8::/32'])).toBe('')
    expect(buildDirectIPsPacGuard(['2001:db8::/32', '163.47.43.235'])).toBe(
      'if (host === "163.47.43.235") return "DIRECT;";'
    )
  })

  it('returns empty string when nothing is configured', () => {
    expect(buildDirectIPsPacGuard([])).toBe('')
  })
})
