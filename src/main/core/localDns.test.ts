import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  lookup: vi.fn()
}))

vi.mock('dns/promises', () => ({ lookup: h.lookup }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

function profile(overrides: Partial<IMihomoConfig> = {}): IMihomoConfig {
  return {
    tun: { enable: true, 'route-exclude-address': [] },
    dns: { enable: false, 'direct-nameserver': [] },
    ...overrides
  } as IMihomoConfig
}

function config(overrides: Partial<ILocalDnsConfig> = {}): ILocalDnsConfig {
  return {
    enabled: true,
    servers: ['192.168.1.1'],
    domains: [],
    addToFakeIpFilter: true,
    ...overrides
  }
}

beforeEach(() => {
  h.lookup.mockReset()
  h.lookup.mockResolvedValue([{ address: '10.0.0.53', family: 4 }])
})

describe('applyLocalDnsConfig', () => {
  it('accepts a plain IP and excludes it from TUN routes', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile()

    const result = await applyLocalDnsConfig(current, config())

    expect(result?.servers).toEqual(['192.168.1.1'])
    expect(current.dns.enable).toBe(true)
    expect(current.dns['direct-nameserver']).toEqual(['192.168.1.1'])
    expect(current.tun['route-exclude-address']).toEqual(['192.168.1.1/32'])
    expect(h.lookup).not.toHaveBeenCalled()
  })

  it('accepts IP:port and bracketed IPv6:port', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile()

    const result = await applyLocalDnsConfig(
      current,
      config({ servers: ['192.168.1.1:5353', '[::1]:5353'] })
    )

    expect(result?.servers).toEqual(['192.168.1.1:5353', '[::1]:5353'])
    expect(current.tun['route-exclude-address']).toEqual(['192.168.1.1/32', '::1/128'])
  })

  it('resolves a hostname to an IP at generation time', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile()

    const result = await applyLocalDnsConfig(current, config({ servers: ['dns.lan:5353'] }))

    expect(h.lookup).toHaveBeenCalledWith('dns.lan', expect.objectContaining({ all: true }))
    expect(result?.servers).toEqual(['10.0.0.53:5353'])
    expect(current.dns['direct-nameserver']).toEqual(['10.0.0.53:5353'])
    expect(current.tun['route-exclude-address']).toEqual(['10.0.0.53/32'])
  })

  it('keeps an unresolvable hostname but skips its TUN exclusion', async () => {
    h.lookup.mockResolvedValue([])
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile()

    const result = await applyLocalDnsConfig(current, config({ servers: ['dns.lan'] }))

    expect(result?.unresolved).toEqual(['dns.lan'])
    expect(result?.servers).toEqual(['dns.lan'])
    expect(current.tun['route-exclude-address']).toEqual([])
  })

  it('skips invalid ports and deduplicates servers', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile()

    const result = await applyLocalDnsConfig(
      current,
      config({ servers: ['192.168.1.1', '192.168.1.1', '192.168.1.1:70000', '::1'] })
    )

    expect(result?.skipped).toEqual(['192.168.1.1:70000'])
    expect(result?.servers).toEqual(['192.168.1.1', '::1'])
  })

  it('adds domain policies and fake-ip filters while merging existing entries', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile({
      dns: {
        enable: false,
        'direct-nameserver': ['tls://dns.pub'],
        'fake-ip-filter': ['+.local'],
        'nameserver-policy': { '+.old.com': 'tls://dns.pub' }
      }
    })

    await applyLocalDnsConfig(
      current,
      config({ servers: ['192.168.1.1'], domains: ['+.lan', 'router.local'] })
    )

    expect(current.dns['direct-nameserver']).toEqual(['192.168.1.1', 'tls://dns.pub'])
    expect(current.dns['nameserver-policy']).toEqual({
      '+.old.com': 'tls://dns.pub',
      '+.lan': ['192.168.1.1'],
      'router.local': ['192.168.1.1']
    })
    expect(current.dns['fake-ip-filter']).toEqual(['+.lan', 'router.local', '+.local'])
  })

  it('leaves fake-ip-filter alone when the option is off', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile({ dns: { enable: false, 'fake-ip-filter': ['+.local'] } })

    await applyLocalDnsConfig(current, config({ domains: ['+.lan'], addToFakeIpFilter: false }))

    expect(current.dns['fake-ip-filter']).toEqual(['+.local'])
    expect(current.dns['nameserver-policy']).toEqual({ '+.lan': ['192.168.1.1'] })
  })

  it('does not add route exclusions when TUN is disabled', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile({ tun: { enable: false } })

    await applyLocalDnsConfig(current, config())

    expect(current.tun['route-exclude-address']).toBeUndefined()
  })

  it('merges with existing route exclusions without duplicates', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')
    const current = profile({
      tun: { enable: true, 'route-exclude-address': ['192.168.0.0/16', '192.168.1.1/32'] }
    })

    await applyLocalDnsConfig(current, config())

    expect(current.tun['route-exclude-address']).toEqual(['192.168.1.1/32', '192.168.0.0/16'])
  })

  it('is a no-op when disabled or when no valid server is configured', async () => {
    const { applyLocalDnsConfig } = await import('./localDns')

    expect(await applyLocalDnsConfig(profile(), config({ enabled: false }))).toBeNull()
    expect(await applyLocalDnsConfig(profile(), config({ servers: [] }))).toBeNull()
  })
})
