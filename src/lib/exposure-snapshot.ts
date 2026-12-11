export interface ExposurePosition {
  id: string
  scope: 'products' | 'treasury'
  protocol: string
  market: string
  marketId?: string
  chainId: number
  asset: string
  assetAddress?: string | null
  assetChainId?: number
  root: string
  rootAddress: string
  rootChainId?: number
  usd: number | null
  amount?: number | null
  quality: string
  side?: 'asset' | 'debt'
  internal?: boolean
  positionType?: string
  source?: string
  purpose?: string
  withdrawal?: string
  valuationAt?: string | null
  balanceAt?: string | null
  priceSource?: string | null
  amountBasis?: string | null
  path?: string[]
  dependencies?: string[]
  collateral?: string
  oracle?: string
  reason?: string
  verification?: { status?: string; note?: string; sources?: string[]; targetAddress?: string | null }
  operationalReference?: { label?: string; url?: string }
}

interface MarketRisk {
  type?: string
  note?: string
  collateral?: { symbol?: string; address?: string }
  loanAsset?: { symbol?: string; address?: string }
  oracle?: string
  lltv?: number
  utilization?: number
  supplyAssetsUsd?: number
  borrowAssetsUsd?: number
  liquidityAssetsUsd?: number
}

export interface UnderlyingAllocation {
  name: string
  address?: string
  chainId?: number
  usd: number
  kind?: string
  underlyingAsset?: string | null
  risk?: MarketRisk
  children?: UnderlyingAllocation[]
}

export interface UnderlyingMarket {
  id: string
  protocol: string
  market: string
  address: string
  chainId: number
  usd: number
  paths: number
  status: 'allocated' | 'route' | 'unresolved'
  allocations?: UnderlyingAllocation[]
  route?: { name: string; address?: string; chainId?: number }[]
  risk?: MarketRisk
  sources?: string[]
  checkedAt?: string
  valuationDates?: string[]
  error?: string
  note?: string
}

export interface ExposureSnapshot {
  day: string
  publishedAt: string
  productTotal: number
  positions: ExposurePosition[]
  vaultLinks?: Record<string, 'yearn' | 'morpho'>
  reportedTvl?: { ok: boolean; usd: number | null; asOf?: string; url?: string; scope?: string }
  treasuryReconciliation?: { ok: boolean; source: string; asOf?: string }
  treasuryWallets?: { chainId: number; address: string; name: string; ok: boolean }[]
  treasuryGrossAssets?: number | null
  treasuryDebt?: number | null
  treasuryTotal?: number | null
  lookthrough?: {
    thresholdUsd: number
    eligibleUsd: number
    allocatedUsd: number
    routeUsd: number
    unresolvedUsd: number
    parents: UnderlyingMarket[]
  }
  dailyChanges?: {
    compared: number
    threshold: number
    changes: { id: string; protocol: string; market: string; previousUsd: number; usd: number; change: number }[]
  }
  sources?: { label: string; url: string }[]
  coverage?: { name: string; status: string; detail: string }[]
  issues?: string[]
  methodology?: string
  bookProductUsd?: number
  staleProductUsd?: number
  withheldOverlapUsd?: number
  unpricedProducts?: unknown[]
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function isPosition(row: unknown): row is ExposurePosition {
  return (
    record(row) &&
    (row.scope === 'products' || row.scope === 'treasury') &&
    Number.isSafeInteger(row.chainId) &&
    (row.usd === null || (typeof row.usd === 'number' && Number.isFinite(row.usd))) &&
    [row.id, row.root, row.rootAddress, row.asset, row.market, row.protocol, row.quality].every(
      (field) => typeof field === 'string'
    )
  )
}

export function readExposureSnapshot(data: unknown): ExposureSnapshot | null {
  if (!record(data) || !record(data.snapshot)) return null
  const { snapshot } = data
  if (
    typeof snapshot.day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.day) ||
    typeof snapshot.publishedAt !== 'string' ||
    !Number.isFinite(Date.parse(snapshot.publishedAt)) ||
    !Number.isFinite(snapshot.productTotal) ||
    !Array.isArray(snapshot.positions) ||
    !snapshot.positions.length ||
    !snapshot.positions.every(isPosition)
  )
    return null
  return snapshot as unknown as ExposureSnapshot
}

export function availableTreasury(snapshot: ExposureSnapshot): ExposurePosition[] {
  const inventory = snapshot.treasuryReconciliation
  if (!inventory?.ok) return []
  return snapshot.positions.filter(
    (row) =>
      row.scope === 'treasury' &&
      row.source === inventory.source &&
      row.side === 'asset' &&
      row.positionType === 'wallet' &&
      row.purpose === 'operating' &&
      row.withdrawal === 'available'
  )
}

export function scopedExposure(rows: ExposurePosition[], scope: 'products' | 'combined'): ExposurePosition[] {
  return rows.filter((row) => row.scope === 'products' || (scope === 'combined' && !row.internal))
}

export function exposureTotal(rows: ExposurePosition[]): number | null {
  let total: number | null = null
  for (const row of rows) {
    if (row.usd !== null) total = (total ?? 0) + (row.side === 'debt' ? -row.usd : row.usd)
  }
  return total
}

export function assetKey(row: ExposurePosition): string {
  return `${row.assetChainId ?? row.chainId}:${row.assetAddress?.toLowerCase() || row.asset}`
}

export function marketKey(row: ExposurePosition): string {
  return JSON.stringify([row.chainId, row.marketId?.toLowerCase() || row.market, assetKey(row)])
}

export function groupBy<K, V>(items: V[], key: (item: V) => K): Map<K, V[]> {
  const groups = new Map<K, V[]>()
  for (const item of items) {
    const id = key(item)
    const group = groups.get(id)
    if (group) group.push(item)
    else groups.set(id, [item])
  }
  return groups
}

export function readySnapshotDay(now: Date): string {
  const day = new Date(now.getTime())
  if (day.getUTCHours() < 9) day.setUTCDate(day.getUTCDate() - 1)
  return day.toISOString().slice(0, 10)
}

export function safeSourceLink(value?: string): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch {
    return undefined
  }
}
