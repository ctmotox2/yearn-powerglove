import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assetKey,
  availableTreasury,
  type ExposurePosition,
  type ExposureSnapshot,
  exposureTotal,
  readExposureSnapshot,
  readySnapshotDay,
  scopedExposure
} from '@/lib/exposure-snapshot'
import { proxyYearnData } from '../../api/yearn-data'

const product: ExposurePosition = {
  id: '1',
  scope: 'products',
  protocol: 'Morpho',
  market: 'USDC',
  chainId: 1,
  asset: 'USDC',
  root: 'USDC Vault',
  rootAddress: '0x1111111111111111111111111111111111111111',
  usd: 1000,
  quality: 'market'
}
const treasury: ExposurePosition = {
  ...product,
  id: '2',
  scope: 'treasury',
  side: 'asset',
  source: 'yearn',
  purpose: 'operating',
  withdrawal: 'available',
  positionType: 'wallet',
  usd: 100
}
const snapshot: ExposureSnapshot = {
  day: '2026-11-27',
  publishedAt: '2026-11-27T09:04:00Z',
  productTotal: 1000,
  positions: [product, treasury],
  treasuryReconciliation: { ok: true, source: 'yearn' }
}

describe('exposure snapshot', () => {
  it('deducts debt, avoids duplicate internal treasury shares, and reports unknown valuation', () => {
    const debt = { ...treasury, usd: 10, side: 'debt' as const }
    const internal = { ...treasury, usd: 500, internal: true }
    const rows = [product, treasury, debt, internal]
    expect(exposureTotal(scopedExposure(rows, 'products'))).toBe(1000)
    expect(exposureTotal(scopedExposure(rows, 'combined'))).toBe(1090)
    expect(exposureTotal([{ ...product, usd: null }])).toBeNull()
  })

  it('requires the official inventory and its operating, available wallet labels', () => {
    const rows = [
      treasury,
      { ...treasury, source: 'Zerion' },
      { ...treasury, withdrawal: 'unknown' },
      { ...treasury, positionType: 'deposit' },
      { ...treasury, purpose: 'reserve' }
    ]
    expect(availableTreasury({ ...snapshot, positions: rows })).toEqual([treasury])
    expect(availableTreasury({ ...snapshot, treasuryReconciliation: undefined })).toEqual([])
  })

  it('keeps assets on separate chains and applies the 09:00 UTC publication boundary', () => {
    expect(assetKey(product)).not.toBe(assetKey({ ...product, assetChainId: 8453 }))
    expect(readySnapshotDay(new Date('2026-11-27T08:59:59Z'))).toBe('2026-11-26')
    expect(readySnapshotDay(new Date('2026-11-27T09:00:00Z'))).toBe('2026-11-27')
  })

  it('validates the publication and rejects nonnumeric valuations', () => {
    expect(readExposureSnapshot({ snapshot })).toEqual(snapshot)
    expect(readExposureSnapshot({ snapshot: { ...snapshot, publishedAt: '' } })).toBeNull()
    expect(readExposureSnapshot({ snapshot: { ...snapshot, positions: [{ ...product, usd: '100' }] } })).toBeNull()
  })
})

describe('exposure data proxy', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('uses a fixed upstream without forwarding credentials or account flags', async () => {
    const fetch = vi.fn(async (_url: URL, _options: RequestInit) => Response.json({ snapshot, canManage: false }))
    vi.stubGlobal('fetch', fetch)
    const json = vi.fn()
    const response = { setHeader: vi.fn(), status: vi.fn(() => ({ json })) }
    await proxyYearnData({ method: 'GET', url: '/api/exposure?target=https://other.example' }, response, {
      target: 'https://stats.example.vercel.app',
      token: 'other-stats-credential',
      exposureSnapshotUrl: 'https://exposure.example/api/exposure'
    })
    expect(fetch).toHaveBeenCalledWith(
      new URL('https://exposure.example/api/exposure'),
      expect.objectContaining({ headers: { Accept: 'application/json' }, redirect: 'error' })
    )
    expect(response.status).toHaveBeenCalledWith(200)
    expect(json).toHaveBeenCalledWith({ snapshot })
  })

  it('returns unavailable when the feed is unconfigured', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const response = { setHeader: vi.fn(), status: vi.fn(() => ({ json: vi.fn() })) }
    await proxyYearnData({ method: 'GET', url: '/api/exposure' }, response, {})
    expect(response.status).toHaveBeenCalledWith(503)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects writes before calling upstream', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const response = { setHeader: vi.fn(), status: vi.fn(() => ({ json: vi.fn() })) }
    await proxyYearnData({ method: 'POST', url: '/api/exposure' }, response, {})
    expect(response.status).toHaveBeenCalledWith(405)
    expect(fetch).not.toHaveBeenCalled()
  })
})
