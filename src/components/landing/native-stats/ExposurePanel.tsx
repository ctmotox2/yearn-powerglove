import { useQuery } from '@tanstack/react-query'
import { Search, SlidersHorizontal } from 'lucide-react'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { VaultReportNavigation } from '@/components/vault-page/VaultReportNavigation'
import { CHAIN_ID_TO_BLOCK_EXPLORER, CHAIN_ID_TO_NAME, type ChainId } from '@/constants/chains'
import {
  assetKey,
  availableTreasury,
  type ExposurePosition,
  type ExposureSnapshot,
  exposureTotal,
  groupBy,
  marketKey,
  readExposureSnapshot,
  safeSourceLink,
  scopedExposure,
  type UnderlyingAllocation
} from '@/lib/exposure-snapshot'
import { CHAIN_NAMES, CHAIN_SHORT, CHART_COLORS, fmt, pct, powergloveVaultPath, shortAddr, useFetch } from './hooks'
import { StatsFilterDrawer } from './StatsFilterDrawer'
import { buildAdjustedChainTvl, type LegacyTvlSummary, normalizeTvlSummary } from './tvl-summary'
import type { TvlSummary } from './types'
import { useStatsHeaderOffset } from './useStatsHeaderOffset'
import './styles.css'
import './exposure.css'

const MIN_VISIBLE_EXPOSURE_USD = 100
const chainName = (id: number) => CHAIN_ID_TO_NAME[id as ChainId] ?? CHAIN_NAMES[id] ?? `Chain ${id}`
const MORPHO_MARKET_CHAINS: Record<number, string> = {
  1: 'ethereum',
  137: 'polygon',
  999: 'hyperevm',
  8453: 'base',
  42161: 'arbitrum',
  747474: 'katana'
}
const evidence: Record<string, string> = {
  contract: 'Contract verified',
  market: 'Market allocation',
  metadata: 'Metadata match',
  unresolved: 'Unresolved',
  reserve: 'Reserve',
  wallet: 'Wallet balance',
  unpriced: 'Unpriced',
  unavailable: 'Unavailable',
  provider: 'Treasury source'
}
const dateFormat = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC'
})
const quantity = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 })

function asOf(value?: string | number | null) {
  if (value == null) return 'Date unavailable'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? `${dateFormat.format(date)} UTC` : 'Date unavailable'
}

type Destination = { href: string; title: string }
type VaultLinks = ExposureSnapshot['vaultLinks']

function targetLink(
  chainId: number,
  id: string | undefined,
  vaults: VaultLinks,
  protocol?: string
): Destination | undefined {
  if (!id || /^0x0+$/i.test(id)) return undefined
  const address = id.toLowerCase()
  const network = MORPHO_MARKET_CHAINS[chainId]
  if (protocol === 'Morpho' && network && /^0x[0-9a-f]{64}$/.test(address)) {
    return { href: `https://app.morpho.org/${network}/variable/${address}`, title: 'Open Morpho market' }
  }
  if (!/^0x[0-9a-f]{40}$/.test(address)) return undefined
  const venue = vaults?.[`${chainId}:${address}`]
  if (venue === 'yearn') {
    return { href: powergloveVaultPath(chainId, address), title: 'Open Powerglove vault' }
  }
  if (venue === 'morpho' && network) {
    return { href: `https://app.morpho.org/${network}/vault/${address}`, title: 'Open Morpho vault' }
  }
  const explorer = CHAIN_ID_TO_BLOCK_EXPLORER[chainId as ChainId]
  return explorer ? { href: `${explorer}/address/${address}`, title: 'Open address on explorer' } : undefined
}

function LabelLink({ link, label }: { link?: Destination; label: string }) {
  if (!link) return <span>{label}</span>
  const external = link.href.startsWith('https://')
  return (
    <a
      href={link.href}
      title={link.title}
      target={external ? '_blank' : undefined}
      rel={external ? 'noreferrer' : undefined}
    >
      {label}
    </a>
  )
}

function SourceLinks({ sources }: { sources: { label: string; url: string }[] }) {
  return (
    <ul className="exposure-sources">
      {sources.map(({ label, url }) => {
        const href = safeSourceLink(url)
        return href ? (
          <li key={href}>
            <LabelLink label={label} link={{ href, title: label }} />
          </li>
        ) : null
      })}
    </ul>
  )
}

function exportPositions(rows: ExposurePosition[], day: string) {
  const csvCell = (value: string | number | null | undefined) => {
    if (typeof value === 'number') return String(value)
    const text = value ?? ''
    const safe = /^\s*[=+@-]|^[\t\r\n]/.test(text) ? `'${text}` : text
    return `"${safe.replace(/"/g, '""')}"`
  }
  const columns = [
    'scope',
    'protocol',
    'chainId',
    'market',
    'marketId',
    'asset',
    'assetAddress',
    'amount',
    'usd',
    'side',
    'root',
    'rootChainId',
    'rootAddress',
    'quality',
    'valuationAt',
    'balanceAt',
    'priceSource'
  ] as const
  const text = [columns.join(','), ...rows.map((row) => columns.map((key) => csvCell(row[key])).join(','))].join('\r\n')
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `yearn-exposure-${day}.csv`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function rankedExposureGroups(groups: Map<string, ExposurePosition[]>) {
  return Array.from(groups, ([id, positions]) => {
    const usd = exposureTotal(positions)
    const unpriced = positions.filter((position) => position.usd === null).length
    return {
      id,
      positions,
      usd,
      unpriced,
      small: usd !== null && unpriced === 0 && Math.abs(usd) < MIN_VISIBLE_EXPOSURE_USD
    }
  }).sort((a, b) => Math.abs(b.usd ?? 0) - Math.abs(a.usd ?? 0))
}

function SourceVaults({ positions, vaults }: { positions: ExposurePosition[]; vaults: VaultLinks }) {
  const sources = rankedExposureGroups(
    groupBy(
      positions,
      (position) => `${position.rootChainId ?? position.chainId}:${position.rootAddress.toLowerCase()}`
    )
  )
  const smallSources = sources.filter((source) => source.small)
  const renderSource = ({ id, positions: [source], usd }: (typeof sources)[number]) => (
    <small key={id}>
      <LabelLink
        label={source.root}
        link={targetLink(source.rootChainId ?? source.chainId, source.rootAddress, vaults)}
      />{' '}
      · {fmt(usd, 2)}
    </small>
  )
  return (
    <>
      {sources.filter((source) => !source.small).map(renderSource)}
      {smallSources.length > 0 && (
        <details className="exposure-more-vaults">
          <summary>Low Value Vaults ({smallSources.length})</summary>
          {smallSources.map(renderSource)}
        </details>
      )}
    </>
  )
}

function useExposureCutoff<T>(groups: T[], positionsOf: (group: T) => ExposurePosition[]) {
  const [expanded, setExpanded] = useState(false)
  const aboveCutoff = groups.filter((group) => {
    const positions = positionsOf(group)
    const total = exposureTotal(positions)
    return (
      total === null ||
      Math.abs(total) >= MIN_VISIBLE_EXPOSURE_USD ||
      positions.some((position) => position.usd === null)
    )
  })
  const hiddenCount = groups.length - aboveCutoff.length
  return {
    visible: expanded ? groups : aboveCutoff,
    toggle: hiddenCount > 0 && (
      <button
        type="button"
        className="page-btn exposure-cutoff-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? 'Show less' : `Show more (${hiddenCount} under $100)`}
      </button>
    )
  }
}

function Markets({ rows, vaults }: { rows: ExposurePosition[]; vaults: VaultLinks }) {
  const [showSmallMarkets, setShowSmallMarkets] = useState(false)
  const marketRowsId = useId()
  const markets = useMemo(() => rankedExposureGroups(groupBy(rows, marketKey)), [rows])
  const smallMarketCount = markets.filter((market) => market.small).length
  const visibleMarkets = showSmallMarkets ? markets : markets.filter((market) => !market.small)
  return (
    <>
      <div id={marketRowsId} className="exposure-market-table-wrap">
        {visibleMarkets.length > 0 ? (
          <table className="exposure-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Asset</th>
                <th>Net USD</th>
                <th>Source vaults / wallets</th>
                <th>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {visibleMarkets.map(({ id, positions, usd, unpriced }) => {
                const row = positions[0]
                return (
                  <tr key={id}>
                    <td className="market-name">
                      <LabelLink
                        label={row.market}
                        link={targetLink(row.chainId, row.marketId, vaults, row.protocol)}
                      />
                      <small>{chainName(row.chainId)}</small>
                    </td>
                    <td className="market-asset">
                      <span className="md:hidden">Asset · </span>
                      {row.asset}
                    </td>
                    <td className="market-value">
                      <span className="md:hidden">Net USD</span>
                      {fmt(usd, 2)}
                      {unpriced > 0 && <small>{unpriced} unpriced</small>}
                    </td>
                    <td className="market-sources">
                      <details className="exposure-more-vaults">
                        <summary>Source vaults / wallets</summary>
                        <SourceVaults positions={positions} vaults={vaults} />
                      </details>
                    </td>
                    <td className="market-evidence">
                      <span className="md:hidden">Evidence · </span>
                      {[...new Set(positions.map((position) => evidence[position.quality] ?? position.quality))].join(
                        ', '
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        ) : (
          <p className="exposure-muted">All markets in this group are below {fmt(MIN_VISIBLE_EXPOSURE_USD)}.</p>
        )}
      </div>
      {smallMarketCount > 0 && (
        <button
          type="button"
          className="page-btn exposure-cutoff-toggle"
          aria-controls={marketRowsId}
          aria-expanded={showSmallMarkets}
          onClick={() => setShowSmallMarkets((shown) => !shown)}
        >
          {showSmallMarkets ? 'Show less' : `Show more (${smallMarketCount} under $100)`}
        </button>
      )}
    </>
  )
}

function ProtocolExposure({ snapshot }: { snapshot: ExposureSnapshot }) {
  const [scope, setScope] = useState<'products' | 'combined'>('products')
  const [search, setSearch] = useState('')
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false)
  const mobileSearchRef = useRef<HTMLInputElement>(null)
  const [chain, setChain] = useState('')
  const [asset, setAsset] = useState('')
  const scoped = useMemo(() => scopedExposure(snapshot.positions, scope), [snapshot.positions, scope])
  const chains = [...new Set(scoped.map((row) => row.chainId))].sort((a, b) => chainName(a).localeCompare(chainName(b)))
  const assets = [
    ...new Map(scoped.map((row) => [assetKey(row), `${row.asset} · ${chainName(row.assetChainId ?? row.chainId)}`]))
  ].sort(([, a], [, b]) => a.localeCompare(b))
  const term = search.toLowerCase().trim()
  const rows = scoped.filter(
    (row) =>
      (!chain || Number(chain) === row.chainId) &&
      (!asset || assetKey(row) === asset) &&
      [row.protocol, row.market, row.root, row.marketId, row.rootAddress, row.asset]
        .join(' ')
        .toLowerCase()
        .includes(term)
  )
  const protocols = [...groupBy(rows, (row) => row.protocol)].sort(
    ([, a], [, b]) => Math.abs(exposureTotal(b) ?? 0) - Math.abs(exposureTotal(a) ?? 0)
  )
  const { visible, toggle } = useExposureCutoff(protocols, ([, positions]) => positions)
  const filters = (
    <>
      <label>
        Scope
        <select
          className="filter-select"
          aria-label="Scope"
          value={scope}
          onChange={(event) => {
            setScope(event.target.value === 'combined' ? 'combined' : 'products')
            setChain('')
            setAsset('')
          }}
        >
          <option value="products">Products</option>
          <option value="combined">Products + treasury</option>
        </select>
      </label>
      <label>
        Chain
        <select
          className="filter-select"
          aria-label="Chain"
          value={chain}
          onChange={(event) => setChain(event.target.value)}
        >
          <option value="">All chains</option>
          {chains.map((id) => (
            <option value={id} key={id}>
              {chainName(id)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Asset
        <select
          className="filter-select"
          aria-label="Asset"
          value={asset}
          onChange={(event) => setAsset(event.target.value)}
        >
          <option value="">All assets</option>
          {assets.map(([id, label]) => (
            <option value={id} key={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
    </>
  )
  const searchField = (
    <label>
      Search
      <input
        className="search-input"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Protocol, vault or address"
      />
    </label>
  )
  const exportButton = (
    <button
      type="button"
      className="page-btn"
      disabled={!rows.length}
      onClick={() => exportPositions(rows, snapshot.day)}
    >
      Export CSV
    </button>
  )
  return (
    <section id="exposure-protocol" className="card" aria-labelledby="exposure-protocol-heading">
      <h2 id="exposure-protocol-heading">Protocol Exposure</h2>
      <div className="exposure-controls">
        {filters}
        <div className="exposure-search-actions">
          {searchField}
          {exportButton}
        </div>
      </div>
      <div className="exposure-mobile-controls">
        <StatsFilterDrawer
          title="Filters"
          trigger={
            <button type="button" className="page-btn">
              <SlidersHorizontal size={14} aria-hidden /> Filters
            </button>
          }
        >
          <div className="exposure-drawer-fields">{filters}</div>
        </StatsFilterDrawer>
        <button
          type="button"
          className="page-btn"
          aria-expanded={mobileSearchOpen}
          aria-controls="exposure-mobile-search"
          onClick={() => {
            setMobileSearchOpen(!mobileSearchOpen)
            if (!mobileSearchOpen) requestAnimationFrame(() => mobileSearchRef.current?.focus())
          }}
        >
          <Search size={14} aria-hidden /> Search
        </button>
        {exportButton}
        <input
          hidden={!mobileSearchOpen}
          id="exposure-mobile-search"
          ref={mobileSearchRef}
          className="search-input col-span-full w-full"
          type="search"
          aria-label="Search protocol exposure"
          placeholder="Protocol, vault or address"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>
      <p className="exposure-muted hidden md:block">
        {protocols.length} protocol groups · {rows.length} positions · {fmt(exposureTotal(rows), 2)} priced net exposure
      </p>
      {scope === 'combined' && (
        <p className="exposure-muted">
          Treasury shares already represented in product vaults are excluded from the combined totals.
        </p>
      )}
      {protocols.length ? (
        visible.map(([protocol, positions]) => (
          <ProtocolGroup key={protocol} protocol={protocol} rows={positions} vaults={snapshot.vaultLinks} />
        ))
      ) : (
        <p>No matching positions.</p>
      )}
      {toggle}
    </section>
  )
}

function ProtocolGroup({ protocol, rows, vaults }: { protocol: string; rows: ExposurePosition[]; vaults: VaultLinks }) {
  const [expanded, setExpanded] = useState(false)
  const summaryRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const summary = summaryRef.current
    if (!expanded || !summary) return
    const updateHeight = () => {
      summary.parentElement?.style.setProperty('--protocol-title-height', `${summary.offsetHeight}px`)
    }
    updateHeight()
    const observer = new ResizeObserver(updateHeight)
    observer.observe(summary)
    return () => observer.disconnect()
  }, [expanded])
  const unpriced = rows.filter((row) => row.usd === null).length
  return (
    <details
      className="exposure-disclosure exposure-protocol"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary ref={summaryRef}>
        <strong>{protocol}</strong>
        <span>
          {rows.length} positions{unpriced > 0 ? ` · ${unpriced} unpriced` : ''}
        </span>
        <strong>{fmt(exposureTotal(rows), 2)}</strong>
      </summary>
      {expanded && <Markets rows={rows} vaults={vaults} />}
    </details>
  )
}

type BreakdownRow = { id: string; label: string; usd: number }

function ExposureBar({ label, rows, decimals }: { label: string; rows: BreakdownRow[]; decimals: number }) {
  const [activeId, setActiveId] = useState<string | null>(null)
  const positive = rows.filter((row) => row.usd > 0)
  const describe = (row: BreakdownRow) => `${row.label} · ${fmt(row.usd, decimals)}`
  return (
    <div>
      <h3>
        <strong>{label}</strong>
      </h3>
      {positive.length > 0 && (
        <fieldset className="chain-distribution-bar" aria-label={label}>
          {positive.map((row, index) => (
            <button
              key={row.id}
              type="button"
              className="chain-distribution-segment"
              style={{ flexGrow: row.usd, background: CHART_COLORS[index % CHART_COLORS.length] }}
              aria-label={describe(row)}
              onPointerEnter={() => setActiveId(row.id)}
              onPointerLeave={() => setActiveId(null)}
              onFocus={() => setActiveId(row.id)}
              onBlur={() => setActiveId(null)}
              onClick={() => setActiveId(row.id)}
            />
          ))}
        </fieldset>
      )}
      {positive.length > 0 && (
        <dl className="exposure-legend">
          {positive.map((row, index) => (
            <div key={row.id} className={row.id === activeId ? 'is-active' : undefined}>
              <dt>
                <span aria-hidden="true" style={{ background: CHART_COLORS[index % CHART_COLORS.length] }} />
                {row.label}
              </dt>
              <dd>{fmt(row.usd, decimals)}</dd>
            </div>
          ))}
        </dl>
      )}
      {rows
        .filter((row) => row.usd <= 0)
        .map((row) => (
          <p key={row.id}>{describe(row)}</p>
        ))}
    </div>
  )
}

function ExposureBreakdowns({ positions, tvl }: { positions: ExposurePosition[]; tvl: TvlSummary | null }) {
  const valued = scopedExposure(positions, 'products').filter((row) => row.usd !== null)
  const chains = tvl?.tvlByChain
    ? buildAdjustedChainTvl(tvl, 'all').map(({ chain, tvl: usd }) => ({
        id: chain,
        label: CHAIN_NAMES[Number(chain)] || CHAIN_SHORT[Number(chain)] || chain,
        usd
      }))
    : []
  const assets = [...groupBy(valued, assetKey)]
    .map(([id, rows]) => ({
      id,
      label: `${rows[0].asset} · ${chainName(rows[0].assetChainId ?? rows[0].chainId)}`,
      usd: exposureTotal(rows) ?? 0
    }))
    .sort((a, b) => b.usd - a.usd)
  const topAssets = assets.slice(0, 10)
  if (assets.length > 10) {
    topAssets.push({ id: 'other', label: 'Other assets', usd: assets.slice(10).reduce((sum, row) => sum + row.usd, 0) })
  }
  const groups = [
    { label: 'Exposure by Chain', rows: chains, decimals: 1 },
    { label: 'Exposure by Asset', rows: topAssets, decimals: 2 }
  ].filter(({ rows }) => rows.length)
  return (
    <section id="exposure-charts" className="card exposure-breakdown" aria-labelledby="exposure-charts-heading">
      <h2 id="exposure-charts-heading">Chain and Asset Exposure</h2>
      {!groups.length && <p>Exposure charts unavailable.</p>}
      {groups.map((group) => (
        <ExposureBar key={group.label} {...group} />
      ))}
    </section>
  )
}

function TreasuryHoldings({ snapshot, rows }: { snapshot: ExposureSnapshot; rows: ExposurePosition[] }) {
  const inventory = snapshot.treasuryReconciliation
  const grouped = [...groupBy(rows, assetKey)].sort(([, a], [, b]) => (exposureTotal(b) ?? 0) - (exposureTotal(a) ?? 0))
  return (
    <section id="exposure-treasury" className="card" aria-labelledby="exposure-treasury-heading">
      <h2 id="exposure-treasury-heading">Treasury</h2>
      <p className="exposure-treasury-summary">
        <span>Available operating balances</span>
        <strong>{fmt(exposureTotal(rows), 2)}</strong>
      </p>
      <p className="exposure-muted">
        USD estimate for priced operating wallet balances marked available in Yearn’s treasury inventory.
        {inventory?.asOf && ` Observed ${asOf(inventory.asOf)}.`}
      </p>
      {grouped.length ? (
        <div className="exposure-table-wrap">
          <table className="exposure-table">
            <thead>
              <tr>
                <th>Asset</th>
                <th>Chain</th>
                <th>Units</th>
                <th>USD estimate</th>
                <th>Wallets</th>
              </tr>
            </thead>
            <tbody>
              {grouped.map(([key, holdings]) => {
                const holding = holdings[0]
                const amounts = holdings.map((row) => row.amount)
                const units = amounts.every((amount): amount is number => typeof amount === 'number')
                  ? quantity.format(amounts.reduce((sum, amount) => sum + amount, 0))
                  : '—'
                const sources = groupBy(holdings, (row) => row.rootAddress.toLowerCase())
                return (
                  <tr key={key}>
                    <td>{holding.asset}</td>
                    <td>{chainName(holding.chainId)}</td>
                    <td>
                      <span className="md:hidden">Units · </span>
                      {units}
                    </td>
                    <td>
                      <small className="treasury-mobile-label">USD estimate</small>
                      {fmt(exposureTotal(holdings), 2)}
                      {holdings.some((row) => row.usd === null) && <small>Partial pricing</small>}
                    </td>
                    <td>
                      <strong className="md:hidden">Wallets</strong>
                      {[...sources].map(([address]) => (
                        <small key={address}>
                          <LabelLink
                            label={shortAddr(address)}
                            link={targetLink(holding.chainId, address, undefined)}
                          />
                        </small>
                      ))}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p>
          {inventory?.ok
            ? 'No available operating balances in this snapshot.'
            : 'Treasury inventory unavailable in this snapshot.'}
        </p>
      )}
    </section>
  )
}

function AllocationList({
  allocations,
  chainId,
  protocol,
  threshold,
  vaults,
  depth = 0
}: {
  allocations: UnderlyingAllocation[]
  chainId: number
  protocol: string
  threshold: number
  vaults: VaultLinks
  depth?: number
}) {
  const material = allocations.filter((allocation) => allocation.usd >= threshold)
  const smaller = allocations.filter((allocation) => allocation.usd < threshold)
  return (
    <ul className="exposure-allocations">
      {material.map((allocation) => (
        <li key={`${allocation.chainId ?? chainId}:${allocation.address ?? allocation.name}:${allocation.kind ?? ''}`}>
          <LabelLink
            label={allocation.name}
            link={targetLink(allocation.chainId ?? chainId, allocation.address, vaults, protocol)}
          />
          {' · '}
          {fmt(allocation.usd, 2)}
          {allocation.kind && ` · ${allocation.kind}`}
          {allocation.risk?.collateral && (
            <small>Collateral {allocation.risk.collateral.symbol ?? allocation.risk.collateral.address}</small>
          )}
          {allocation.children?.length && depth < 5 ? (
            <AllocationList
              allocations={allocation.children}
              chainId={allocation.chainId ?? chainId}
              protocol={protocol}
              threshold={threshold}
              vaults={vaults}
              depth={depth + 1}
            />
          ) : null}
        </li>
      ))}
      {smaller.length > 0 && (
        <li>
          {smaller.length} smaller allocations ·{' '}
          {fmt(
            smaller.reduce((sum, row) => sum + row.usd, 0),
            2
          )}
        </li>
      )}
    </ul>
  )
}

function UnderlyingMarkets({ snapshot }: { snapshot: ExposureSnapshot }) {
  const data = snapshot.lookthrough
  return (
    <section id="exposure-underlying" className="card" aria-labelledby="exposure-underlying-heading">
      <h2 id="exposure-underlying-heading">Underlying Markets</h2>
      {!data ? (
        <p>Look-through data unavailable for this snapshot.</p>
      ) : (
        <>
          <p className="exposure-underlying-summary">
            <span>{fmt(data.thresholdUsd, 0)} threshold per market</span>
            <span>{fmt(data.eligibleUsd, 2)} eligible Yearn principal</span>
          </p>
          <p className="exposure-muted exposure-underlying-summary">
            <span>{fmt(data.allocatedUsd, 2)} allocated</span>
            <span>{fmt(data.routeUsd, 2)} route or risk identified</span>
            <span>{fmt(data.unresolvedUsd, 2)} unresolved</span>
          </p>
          {data.parents.map((parent) => (
            <details className="exposure-disclosure" key={parent.id}>
              <summary>
                <strong>
                  {parent.protocol} · {parent.market}
                </strong>
                <span>
                  {chainName(parent.chainId)} ·{' '}
                  {parent.status === 'route'
                    ? 'Route or risk identified'
                    : parent.status === 'allocated'
                      ? 'Allocation breakdown'
                      : 'Unresolved'}
                </span>
                <strong>{fmt(parent.usd, 2)}</strong>
              </summary>
              <div className="exposure-detail">
                <p>
                  <LabelLink
                    label={parent.market}
                    link={targetLink(parent.chainId, parent.address, snapshot.vaultLinks, parent.protocol)}
                  />
                  {' · '}
                  {parent.paths} source paths · checked {asOf(parent.checkedAt)}
                </p>
                {parent.valuationDates?.length ? (
                  <p>Capital valued {parent.valuationDates.map(asOf).join(' / ')}.</p>
                ) : null}
                {parent.route?.length ? (
                  <ol className="exposure-allocations">
                    {parent.route.map((route) => (
                      <li key={`${route.chainId ?? parent.chainId}:${route.address ?? route.name}`}>
                        <LabelLink
                          label={route.name}
                          link={targetLink(route.chainId ?? parent.chainId, route.address, snapshot.vaultLinks)}
                        />
                      </li>
                    ))}
                  </ol>
                ) : null}
                {parent.allocations?.length ? (
                  <AllocationList
                    allocations={parent.allocations}
                    chainId={parent.chainId}
                    protocol={parent.protocol}
                    threshold={data.thresholdUsd}
                    vaults={snapshot.vaultLinks}
                  />
                ) : null}
                {parent.risk && (
                  <div className="exposure-muted">
                    <strong>{parent.risk.type}</strong>
                    {parent.risk.collateral && (
                      <p>Borrower collateral {parent.risk.collateral.symbol ?? parent.risk.collateral.address}</p>
                    )}
                    {parent.risk.lltv != null && <p>LLTV {(parent.risk.lltv * 100).toFixed(1)}%</p>}
                    {parent.risk.utilization != null && (
                      <p>Utilization {(parent.risk.utilization * 100).toFixed(1)}%</p>
                    )}
                    {parent.risk.supplyAssetsUsd != null && (
                      <p>
                        Entire market · {fmt(parent.risk.supplyAssetsUsd)} supplied · {fmt(parent.risk.borrowAssetsUsd)}{' '}
                        borrowed · {fmt(parent.risk.liquidityAssetsUsd)} liquid
                      </p>
                    )}
                    {parent.risk.note && <p>{parent.risk.note}</p>}
                  </div>
                )}
                {parent.error && <p>{parent.error}</p>}
                {parent.note && <p>{parent.note}</p>}
                <SourceLinks sources={(parent.sources ?? []).map((url, i) => ({ url, label: `Source ${i + 1}` }))} />
              </div>
            </details>
          ))}
          {!data.parents.length && <p>No markets reached the threshold in this snapshot.</p>}
        </>
      )}
    </section>
  )
}

function DailyChanges({ snapshot }: { snapshot: ExposureSnapshot }) {
  const data = snapshot.dailyChanges
  const changes = data?.changes ?? []
  const threshold = Math.round((data?.threshold ?? 0.05) * 100)
  return (
    <section id="exposure-changes" className="card" aria-labelledby="exposure-changes-heading">
      <h2 id="exposure-changes-heading">Daily market changes over {threshold}%</h2>
      {data?.compared ? (
        <p>{data.compared} comparable markets with fresh valuations.</p>
      ) : (
        <p>Waiting for consecutive snapshots with comparable markets and fresh valuations.</p>
      )}
      {data?.compared && !changes.length ? <p>No comparable market moved by more than {threshold}%.</p> : null}
      {changes.length > 0 && (
        <div className="exposure-table-wrap">
          <table className="exposure-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Previous</th>
                <th>Latest</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {changes.map((change) => (
                <tr key={change.id}>
                  <td>
                    {change.protocol} · {change.market}
                  </td>
                  <td>
                    <span className="md:hidden">Previous</span>
                    {fmt(change.previousUsd, 2)}
                  </td>
                  <td>
                    <span className="md:hidden">Latest</span>
                    {fmt(change.usd, 2)}
                  </td>
                  <td className={change.change > 0 ? 'text-green' : change.change < 0 ? 'text-red' : undefined}>
                    {pct(change.change * 100)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

async function fetchExposure(signal: AbortSignal) {
  const response = await fetch('/api/exposure', { signal, credentials: 'omit' })
  if (!response.ok) throw new Error('Exposure snapshot could not be loaded.')
  const snapshot = readExposureSnapshot(await response.json())
  if (!snapshot) throw new Error('Exposure snapshot could not be loaded.')
  return snapshot
}

const exposureSections = [
  { id: 'charts', label: 'Chain and Asset Exposure' },
  { id: 'protocol', label: 'Protocol Exposure' },
  { id: 'underlying', label: 'Underlying Markets' },
  { id: 'treasury', label: 'Treasury exposure' },
  { id: 'changes', label: 'Daily market changes over 5%' },
  { id: 'sources', label: 'Coverage and sources' }
]

export function ExposurePanel() {
  const sectionRef = useStatsHeaderOffset()
  const powergloveTvl = useFetch<LegacyTvlSummary>('/api/tvl')
  const tvl = powergloveTvl.data ? normalizeTvlSummary(powergloveTvl.data) : null
  const query = useQuery({
    queryKey: ['yearn-exposure-snapshot'],
    queryFn: ({ signal }) => fetchExposure(signal),
    staleTime: 5 * 60_000,
    retry: 1
  })
  const snapshot = query.data
  const hasSnapshot = Boolean(snapshot)
  useLayoutEffect(() => {
    const panel = sectionRef.current
    const heading = panel?.querySelector('.exposure-heading')
    const nav = hasSnapshot ? panel?.querySelector('nav') : null
    if (!panel || !heading) return
    const measure = () => {
      panel.style.setProperty('--exposure-heading-height', `${heading.getBoundingClientRect().height}px`)
      panel.style.setProperty('--exposure-nav-height', `${nav?.getBoundingClientRect().height ?? 0}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(heading)
    if (nav) observer.observe(nav)
    return () => observer.disconnect()
  }, [sectionRef, hasSnapshot])
  const holdings = snapshot ? availableTreasury(snapshot) : []
  const reported = snapshot?.reportedTvl
  const reportedUrl = safeSourceLink(reported?.url)
  return (
    <section ref={sectionRef} className="pg-stats">
      <div className="stats-page-panel exposure-panel">
        <header className="card exposure-heading">
          <h1>Exposure Dashboard</h1>
          <article className="metric" aria-label="Last snapshot">
            <span>Last snapshot</span>
            <strong>{snapshot ? <time dateTime={snapshot.day}>{snapshot.day}</time> : '—'}</strong>
          </article>
          <article className="metric" aria-label="Total TVL" aria-busy={powergloveTvl.loading}>
            <span>Total TVL</span>
            <strong>{fmt(tvl?.totalTvl)}</strong>
            {powergloveTvl.loading && <small>Loading TVL…</small>}
            {powergloveTvl.error && (
              <small>
                TVL unavailable.{' '}
                <button type="button" className="underline" onClick={powergloveTvl.retry}>
                  Retry TVL
                </button>
              </small>
            )}
          </article>
          <article className="metric" aria-label="Treasury">
            <span>Treasury</span>
            <strong>{fmt(exposureTotal(holdings), 2)}</strong>
          </article>
        </header>
        {snapshot && (
          <VaultReportNavigation
            ariaLabel="Exposure sections"
            prefix="exposure"
            mobileDropdown
            sections={exposureSections}
            scrollPastSection={false}
            stickyTop="calc(var(--stats-header-height) + var(--exposure-heading-height))"
          />
        )}
        <ExposureBreakdowns positions={snapshot?.positions ?? []} tvl={tvl} />
        {query.isPending && (
          <p role="status" className="card">
            Loading exposure snapshot…
          </p>
        )}
        {query.isError && (
          <div role="alert" className="card">
            Exposure snapshot could not be loaded.{' '}
            <button type="button" className="page-btn" onClick={() => void query.refetch()}>
              Retry
            </button>
          </div>
        )}
        {snapshot && (
          <>
            <ProtocolExposure snapshot={snapshot} />
            <UnderlyingMarkets snapshot={snapshot} />
            <TreasuryHoldings snapshot={snapshot} rows={holdings} />
            <DailyChanges snapshot={snapshot} />
            <section id="exposure-sources" className="card" aria-labelledby="exposure-sources-heading">
              <h2 id="exposure-sources-heading">Coverage and sources</h2>
              {snapshot.methodology && <p>{snapshot.methodology}</p>}
              {reported?.ok && (
                <p className="exposure-muted">
                  <LabelLink
                    label="DefiLlama Yearn Finance reference"
                    link={reportedUrl ? { href: reportedUrl, title: 'Open DefiLlama' } : undefined}
                  />
                  {' · '}
                  {fmt(reported.usd, 2)} · as of {asOf(reported.asOf)}.
                </p>
              )}
              <p className="exposure-muted">
                {snapshot.unpricedProducts?.length ?? 0} unpriced product vaults · {fmt(snapshot.staleProductUsd, 2)} in
                stale or undated product valuations · {fmt(snapshot.withheldOverlapUsd, 2)} in possible overlapping
                claims withheld.
              </p>
              <details className="exposure-disclosure">
                <summary>
                  <strong>Source coverage by product</strong>
                </summary>
                <dl className="exposure-detail">
                  {snapshot.coverage?.map((row) => (
                    <div key={row.name}>
                      <dt>
                        {row.name} · {row.status}
                      </dt>
                      <dd>{row.detail}</dd>
                    </div>
                  ))}
                </dl>
              </details>
              {snapshot.issues?.length ? (
                <details className="exposure-disclosure">
                  <summary>
                    <strong>Scan notes</strong>
                  </summary>
                  <ul className="exposure-allocations">
                    {Array.from(new Set(snapshot.issues), (issue) => (
                      <li key={issue}>{issue}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
              <SourceLinks
                sources={[
                  ...(snapshot.sources ?? []),
                  { label: 'Yearn Pulse', url: 'https://pulse.yearn.fi/' },
                  ...(reportedUrl ? [{ label: 'DefiLlama', url: reportedUrl }] : [])
                ]}
              />
            </section>
          </>
        )}
      </div>
    </section>
  )
}
