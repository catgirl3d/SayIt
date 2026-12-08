function parseIpv4(value: string): number[] | null {
  const parts = value.split('.')
  if (parts.length !== 4) return null

  const octets = parts.map((part) => Number(part))
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
  return octets
}

function parseIpv6(value: string): number[] | null {
  let input = value
  const embeddedIpv4 = input.includes('.')
  if (embeddedIpv4) {
    const lastColon = input.lastIndexOf(':')
    if (lastColon < 0) return null
    const octets = parseIpv4(input.slice(lastColon + 1))
    if (!octets) return null
    const first = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0)
    const second = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)
    input = `${input.slice(0, lastColon)}:${first.toString(16)}:${second.toString(16)}`
  }

  const doubleColon = input.indexOf('::')
  if (doubleColon !== input.lastIndexOf('::')) return null

  const hasCompression = doubleColon >= 0
  let groups: string[]
  if (hasCompression) {
    const left = input.slice(0, doubleColon)
    const right = input.slice(doubleColon + 2)
    const leftGroups = left ? left.split(':') : []
    const rightGroups = right ? right.split(':') : []
    const compressedCount = 8 - leftGroups.length - rightGroups.length
    if (compressedCount < 1) return null
    groups = [...leftGroups, ...Array.from({ length: compressedCount }, () => '0'), ...rightGroups]
  } else {
    groups = input.split(':')
  }

  if (groups.length !== 8) return null
  const parsed = groups.map((group) => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return Number.NaN
    return Number.parseInt(group, 16)
  })
  return parsed.some((group) => Number.isNaN(group)) ? null : parsed
}

export function normalizeQuotaIp(raw: string | null | undefined): string {
  const input = (raw ?? '').trim().replace(/^\[|\]$/g, '').split('%')[0] ?? ''
  if (!input) return 'unknown'

  const ipv4 = parseIpv4(input)
  if (ipv4) return `ipv4:${ipv4.join('.')}`

  if (!input.includes(':')) return input.toLowerCase()
  const ipv6 = parseIpv6(input)
  if (!ipv6) return input.toLowerCase()

  const isMappedIpv4 = ipv6.slice(0, 5).every((group) => group === 0) && ipv6[5] === 0xffff
  if (isMappedIpv4) {
    const first = ipv6[6] ?? 0
    const second = ipv6[7] ?? 0
    return `ipv4:${first >> 8}.${first & 0xff}.${second >> 8}.${second & 0xff}`
  }

  const prefix = ipv6.slice(0, 4).map((group) => group.toString(16)).join(':')
  return `ipv6:${prefix}/64`
}

export async function hashQuotaValue(
  salt: string,
  kind: 'ip' | 'device',
  value: string,
): Promise<string> {
  if (!salt) throw new Error('Quota hash salt is not configured')

  const input = new TextEncoder().encode(`${salt}\u0000${kind}\u0000${value}`)
  const digest = await crypto.subtle.digest('SHA-256', input)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
