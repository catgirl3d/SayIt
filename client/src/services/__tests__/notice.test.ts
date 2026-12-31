import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getBackendBaseUrl = vi.hoisted(() => vi.fn())
const getSetting = vi.hoisted(() => vi.fn())
const setSetting = vi.hoisted(() => vi.fn())
vi.mock('../runtimeConfig', () => ({ getBackendBaseUrl }))
vi.mock('../store', () => ({ getSetting, setSetting }))

import { dismissNotice, fetchActiveNotice, isNoticeDismissed, normalizeRemoteNotice } from '../notice'

const base = { id: 'notice-1', level: 'info' as const }

const legacyUrls = [
  'https://sayitapp.site',
  'https://www.sayitapp.site',
  'https://SayItApp.Site',
  'https://sayitapp.site.',
  '//sayitapp.site',
  'https:sayitapp.site',
]

describe('notice loading', () => {
  beforeEach(() => {
    globalThis.localStorage?.removeItem('__devNotice')
    getSetting.mockReset().mockResolvedValue([])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('returns null without fetching when no server address is configured', async () => {
    getBackendBaseUrl.mockReturnValue('')
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    await expect(fetchActiveNotice('0.0.0')).resolves.toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(legacyUrls)('does not contact the former trial server at %s', async (url) => {
    getBackendBaseUrl.mockReturnValue(url)
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    await expect(fetchActiveNotice('0.0.0')).resolves.toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(['not a url', 'ftp://server.example', '//server.example'])(
    'does not fetch for an invalid, relative, or non-HTTP address %s',
    async (url) => {
      getBackendBaseUrl.mockReturnValue(url)
      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)

      await expect(fetchActiveNotice('0.0.0')).resolves.toBeNull()
      expect(fetchSpy).not.toHaveBeenCalled()
    },
  )

  it.each(['https://server.example', 'http://server.example'])(
    'fetches a notice from %s without following redirects',
    async (baseUrl) => {
      getBackendBaseUrl.mockReturnValue(baseUrl)
      const payload = {
        ...base,
        title: 'Legacy title',
        body: 'Maintenance tonight',
        translations: { en: { title: 'Maintenance notice' } },
      }
      const fetchSpy = vi.fn(async (_input: string, _init?: RequestInit) => ({
        ok: true,
        json: async () => payload,
      }))
      vi.stubGlobal('fetch', fetchSpy)

      const notice = await fetchActiveNotice('0.0.0', 'en')

      expect(notice).toMatchObject({
        id: 'notice-1',
        level: 'info',
        title: 'Maintenance notice',
        body: 'Maintenance tonight',
      })
      expect(fetchSpy).toHaveBeenCalledOnce()
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${baseUrl}/api/notice`)
      expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe('error')
    },
  )

  it('does not treat a non-array dismissed value as a list of notice ids', async () => {
    getBackendBaseUrl.mockReturnValue('https://server.example')
    getSetting.mockResolvedValueOnce('notice-1')
    const fetchSpy = vi.fn(async (_input: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ ...base, title: 'Maintenance notice' }),
    }))
    vi.stubGlobal('fetch', fetchSpy)

    await expect(fetchActiveNotice('0.0.0', 'en')).resolves.toMatchObject({ id: 'notice-1' })
  })

  it('starts a new dismissed list when the saved value is not an array', async () => {
    getSetting.mockResolvedValueOnce('notice-1')

    await dismissNotice('notice-1')

    expect(setSetting).toHaveBeenCalledWith('dismissedNoticeIds', ['notice-1'])
  })
})

describe('notice dismissal state', () => {
  it('reports a saved notice id as dismissed', async () => {
    getSetting.mockResolvedValue(['notice-1', 'notice-2'])

    await expect(isNoticeDismissed('notice-1')).resolves.toBe(true)
  })

  it('reports an id that was never saved as not dismissed', async () => {
    getSetting.mockResolvedValue(['notice-2'])

    await expect(isNoticeDismissed('notice-1')).resolves.toBe(false)
  })

  it('reports a missing dismissed list as not dismissed', async () => {
    getSetting.mockResolvedValue(undefined)

    await expect(isNoticeDismissed('notice-1')).resolves.toBe(false)
  })

  it('propagates a failed settings read', async () => {
    getSetting.mockRejectedValue(new Error('settings unavailable'))

    await expect(isNoticeDismissed('notice-1')).rejects.toThrow('settings unavailable')
  })

  it('keeps hiding a dismissed active notice', async () => {
    getBackendBaseUrl.mockReturnValue('https://server.example')
    getSetting.mockResolvedValue(['notice-1'])
    const fetchSpy = vi.fn(async (_input: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ ...base, title: 'Maintenance notice' }),
    }))
    vi.stubGlobal('fetch', fetchSpy)

    await expect(fetchActiveNotice('0.0.0', 'en')).resolves.toBeNull()
  })
})

describe('normalizeRemoteNotice', () => {
  it('keeps legacy single-language notices compatible', () => {
    const result = normalizeRemoteNotice({ ...base, title: '旧公告', body: '旧正文' }, 'en')
    expect(result?.title).toBe('旧公告')
    expect(result?.body).toBe('旧正文')
  })

  it('selects title, body, and link label for the active locale', () => {
    const payload = {
      ...base,
      title: '维护通知',
      body: '今晚维护',
      linkLabel: '查看详情',
      translations: {
        en: {
          title: 'Maintenance notice',
          body: 'Maintenance tonight',
          linkLabel: 'Learn more',
        },
        uk: {
          title: 'Повідомлення про технічні роботи',
          body: 'Технічні роботи сьогодні ввечері',
          linkLabel: 'Докладніше',
        },
      },
    }
    expect(normalizeRemoteNotice(payload, 'en')).toMatchObject({
      title: 'Maintenance notice',
      body: 'Maintenance tonight',
      linkLabel: 'Learn more',
    })
    expect(normalizeRemoteNotice(payload, 'uk')).toMatchObject({
      title: 'Повідомлення про технічні роботи',
      body: 'Технічні роботи сьогодні ввечері',
      linkLabel: 'Докладніше',
    })
  })

  it('accepts and selects French translations', () => {
    const payload = {
      ...base,
      title: 'Legacy notice',
      translations: {
        fr: {
          title: 'Avis de maintenance',
          body: 'Maintenance ce soir',
          linkLabel: 'En savoir plus',
        },
      },
    }

    expect(normalizeRemoteNotice(payload, 'fr')).toMatchObject({
      title: 'Avis de maintenance',
      body: 'Maintenance ce soir',
      linkLabel: 'En savoir plus',
    })
  })

  it('falls back field by field to legacy strings', () => {
    const result = normalizeRemoteNotice({
      ...base,
      title: 'Fallback title',
      body: 'Fallback body',
      translations: { en: { title: 'English title' } },
    }, 'en')
    expect(result?.title).toBe('English title')
    expect(result?.body).toBe('Fallback body')
  })

  it('rejects payloads without any usable title', () => {
    expect(normalizeRemoteNotice({ ...base, title: '', translations: { en: { title: 'English' } } }, 'en')).toBeNull()
  })
})
