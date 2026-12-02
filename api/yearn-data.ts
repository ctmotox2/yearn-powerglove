import { readExposureSnapshot } from '../src/lib/exposure-snapshot.js'
import {
  assertCanonicalFeeResponse,
  CanonicalFeeResponseError,
  requiresCanonicalFeeResponse
} from '../src/lib/fee-api-contract.js'
import { assertHarvestSummary } from '../src/lib/harvest-api-contract.js'

const DATA_ROUTES = new Set([
  '/api/publication',
  '/api/harvests',
  '/api/tvl',
  '/api/tvl/graph',
  '/api/tvl/history/runs/latest',
  '/api/tvl/history/runs/latest/constant-price',
  '/api/audit/tree',
  '/api/fees',
  '/api/fees/history',
  '/api/fees/vaults',
  '/api/fees/vaults/history',
  '/api/fees/stack',
  '/api/profitability',
  '/api/analytics/publication',
  '/api/comparison',
  '/api/comparison/defillama-comparable'
])

type Response = {
  status: (code: number) => { json: (body: unknown) => unknown }
  setHeader: (name: string, value: string) => void
}

async function proxyExposureSnapshot(res: Response, snapshotUrl?: string) {
  if (!snapshotUrl) return res.status(503).json({ error: 'Exposure snapshot API is not configured' })
  try {
    const upstream = new URL(snapshotUrl)
    if (upstream.protocol !== 'https:' || upstream.username || upstream.password) {
      return res.status(503).json({ error: 'Exposure snapshot API is not configured' })
    }
    const response = await fetch(upstream, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000)
    })
    const snapshot = response.ok ? readExposureSnapshot(await response.json()) : null
    if (snapshot) {
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120')
      return res.status(200).json({ snapshot })
    }
  } catch {
    // Transport failures and malformed payloads have the same unavailable state.
  }
  return res.status(502).json({ error: 'Exposure snapshot is unavailable' })
}

export async function proxyYearnData(
  req: { method?: string; url?: string },
  res: Response,
  {
    target,
    token,
    exposureSnapshotUrl,
    rewritten = false
  }: { target?: string; token?: string; exposureSnapshotUrl?: string; rewritten?: boolean }
) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json({ error: 'Method not allowed' })
  }
  const request = new URL(req.url ?? '/', 'https://powerglove.invalid')
  const path = ((rewritten && request.searchParams.get('__statsPath')) || request.pathname).replace(/\/$/, '')
  request.searchParams.delete('__statsPath')
  if (path === '/api/exposure') return proxyExposureSnapshot(res, exposureSnapshotUrl)
  if (!DATA_ROUTES.has(path)) return res.status(404).json({ error: 'Not found' })

  if (!target) return res.status(503).json({ error: 'Stats API is not configured' })

  try {
    const upstream = new URL(target)
    if (upstream.protocol !== 'https:' || upstream.username || upstream.password) {
      return res.status(503).json({ error: 'Stats API is not configured' })
    }
    upstream.pathname = path
    upstream.search = request.search
    upstream.hash = ''
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (token && upstream.hostname.endsWith('.vercel.app')) headers['x-vercel-protection-bypass'] = token
    const response = await fetch(upstream, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(55_000)
    })
    // An authentication redirect is not API data; never forward credentials to it.
    if (response.status >= 300 && response.status < 400) {
      return res.status(502).json({ error: 'Stats API is unavailable' })
    }
    const body = await response.json()
    if (response.ok && path === '/api/harvests') assertHarvestSummary(body)
    if (response.ok && requiresCanonicalFeeResponse(path)) {
      assertCanonicalFeeResponse(body, request.searchParams.get('scope') ?? 'contract')
    }
    if (response.ok) {
      res.setHeader('Cache-Control', response.headers.get('Cache-Control') ?? 'no-store')
      const cdnCache = response.headers.get('Vercel-CDN-Cache-Control')
      if (cdnCache) res.setHeader('Vercel-CDN-Cache-Control', cdnCache)
    }
    return res.status(response.status).json(body)
  } catch (error) {
    if (error instanceof CanonicalFeeResponseError) return res.status(502).json({ error: error.message })
    return res.status(502).json({ error: 'Stats API is unavailable' })
  }
}

export default function handler(req: { method?: string; url?: string }, res: Response) {
  return proxyYearnData(req, res, {
    target: process.env.YEARN_DATA_API_URL,
    token: process.env.YEARN_DATA_API_PROTECTION_BYPASS,
    exposureSnapshotUrl: process.env.YEARN_EXPOSURE_SNAPSHOT_URL,
    rewritten: true
  })
}
