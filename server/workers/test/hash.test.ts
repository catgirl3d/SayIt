import { describe, expect, it } from 'vitest'
import { hashQuotaValue, normalizeQuotaIp } from '../src/hash'

describe('quota identity hashing', () => {
  it('counts IPv6 addresses by their /64 prefix', () => {
    expect(normalizeQuotaIp('2001:0db8:0000:0001:0000:0000:0000:0001'))
      .toBe('ipv6:2001:db8:0:1/64')
    expect(normalizeQuotaIp('2001:db8:0:1:abcd::1'))
      .toBe('ipv6:2001:db8:0:1/64')
    expect(normalizeQuotaIp('2001:db8:0:2::1'))
      .not.toBe('ipv6:2001:db8:0:1/64')
  })

  it('normalizes IPv4 and hashes IP/device values with separate domains', async () => {
    expect(normalizeQuotaIp('192.168.001.001')).toBe('ipv4:192.168.1.1')
    expect(normalizeQuotaIp('192.168.1.1')).toBe('ipv4:192.168.1.1')
    expect(normalizeQuotaIp('unknown')).toBe('unknown')
    expect(await hashQuotaValue('salt', 'ip', 'same')).not.toBe(await hashQuotaValue('salt', 'device', 'same'))
    await expect(hashQuotaValue('', 'ip', 'value')).rejects.toThrow('salt')
  })
})
