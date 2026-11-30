import type { DirectDepositFeeRow } from './direct-deposit-fees'
import { directDepositTvl, feeStackLayers, treasuryAdjustedTvl } from './direct-deposit-fees'
import { downstreamCapital } from './downstream-capital'
import { combineProductAllocations, internalProductEdges, isCombinedProduct } from './product-capital'
import type { FeeStackNode } from './types'
import type { OriginAudit, OriginGraph, OriginVault } from './vault-origin'
import { originVaultId } from './vault-origin'

export function feeCapitalVaults(audit: OriginAudit | null, datasetId: string | undefined) {
  return new Map(
    audit && datasetId && audit.datasetId === datasetId
      ? audit.vaults.map((vault) => [originVaultId(vault.chainId, vault.address), vault])
      : []
  )
}
const rootId = (root: FeeStackNode) => originVaultId(root.vault.chainId, root.vault.address)
const distinctRoots = (row: DirectDepositFeeRow) => [...new Map(row.roots.map((root) => [rootId(root), root])).values()]
const sumKnown = (values: (number | null | undefined)[]) =>
  values.every((value) => typeof value === 'number' && Number.isFinite(value))
    ? values.reduce<number>((sum, value) => sum + (value as number), 0)
    : null
export function reportedDepositTvl(
  row: DirectDepositFeeRow,
  vaults: Map<string, OriginVault>,
  graph?: OriginGraph | null,
  datasetId?: string
) {
  const gross = sumKnown(distinctRoots(row).map((root) => vaults.get(rootId(root))?.tvlUsd))
  if (!isCombinedProduct(row)) return gross
  if (gross === null || !datasetId || graph?.datasetId !== datasetId) return null
  const internal = sumKnown(internalProductEdges(row, graph).map((edge) => edge.deductedTvlUsd))
  return internal !== null && internal <= gross + 0.01 ? Math.max(0, gross - internal) : null
}

export interface UpstreamFeeCapital {
  sources: FeeStackNode['vault'][]
  via: string | null
  amount: number
}

export function effectiveFeeCapital(
  row: DirectDepositFeeRow,
  vaults: Map<string, OriginVault>,
  graph: OriginGraph | null,
  datasetId: string | undefined,
  feeNodes: Map<string, FeeStackNode> = new Map(),
  treasuryByVault: ReadonlyMap<string, number | null> = new Map()
) {
  const roots = distinctRoots(row)
  const members = new Set(roots.map(rootId))
  const combinedProduct = isCombinedProduct(row)
  const reported = reportedDepositTvl(row, vaults, graph, datasetId)
  const adjustedByVault = new Map(
    [...vaults].flatMap(([id, vault]) =>
      typeof vault.countedTvlUsd === 'number' ? [[id, vault.countedTvlUsd] as const] : []
    )
  )
  const publishedAdjusted = directDepositTvl(row, adjustedByVault)
  const adjusted = treasuryAdjustedTvl(row, adjustedByVault, treasuryByVault)
  const treasuryExcluded = sumKnown(
    roots.map((root) => treasuryByVault.get(rootId(root)) ?? (treasuryByVault.has(rootId(root)) ? null : 0))
  )
  const matched = !!datasetId && graph?.datasetId === datasetId
  // Internal member deposits are already followed through the depositing member's branch.
  const internalEdges = matched ? internalProductEdges(row, graph) : []
  const allocations = roots.map((root) => {
    const id = rootId(root)
    const gross = vaults.get(id)?.tvlUsd
    const internal = sumKnown(
      internalEdges.filter((edge) => edge.targetNodeId === id).map((edge) => edge.deductedTvlUsd)
    )
    if (
      typeof gross !== 'number' ||
      !Number.isFinite(gross) ||
      gross < 0 ||
      internal === null ||
      internal < 0 ||
      internal > gross + 0.01
    )
      return null
    return { vault: root.vault, capitalUsd: Math.max(0, gross - internal) }
  })
  const memberRoots =
    matched && allocations.every((allocation) => allocation !== null)
      ? downstreamCapital(
          allocations,
          vaults,
          graph,
          new Map([
            ...roots.flatMap((root) => feeStackLayers(root).map(({ node }) => [rootId(node), node] as const)),
            ...feeNodes
          ])
        )
      : null
  const downstreamRoots =
    combinedProduct && memberRoots && reported !== null
      ? combineProductAllocations(row, memberRoots, reported)
      : memberRoots
  const excludedBridges = matched
    ? sumKnown(
        (graph.bridgeExclusions ?? [])
          .filter((bridge) => members.has(bridge.sourceNodeId))
          .map((bridge) => bridge.tvlUsd)
      )
    : null
  const difference =
    reported !== null && publishedAdjusted !== null && excludedBridges !== null
      ? reported - publishedAdjusted - excludedBridges
      : null
  const upstream = difference !== null && difference >= -0.01 ? Math.max(0, difference) : null
  const positions: UpstreamFeeCapital[] = []
  const internalIds = new Set(internalEdges.map((edge) => edge.id))
  if (matched) {
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
    for (const edge of graph.edges) {
      if (internalIds.has(edge.id)) continue
      if (!members.has(edge.targetNodeId) || typeof edge.deductedTvlUsd !== 'number' || edge.deductedTvlUsd <= 0)
        continue
      const source = nodes.get(edge.sourceNodeId)
      const parents =
        source?.nodeType === 'strategy'
          ? graph.edges
              .filter((parent) => parent.targetNodeId === source.id)
              .flatMap((parent) => (nodes.get(parent.sourceNodeId) ? [nodes.get(parent.sourceNodeId)!] : []))
          : source
            ? [source]
            : []
      positions.push({
        sources: parents.map(({ address, chainId, name }) => ({ address, chainId, name })),
        via: source?.nodeType === 'strategy' ? source.address : null,
        amount: edge.deductedTvlUsd
      })
    }
  }
  const knownPositions = positions.reduce((sum, position) => sum + position.amount, 0)
  return {
    reported,
    adjusted,
    direct:
      adjusted !== null && reported !== null && upstream !== null && treasuryExcluded !== null
        ? reported - upstream - treasuryExcluded
        : null,
    treasuryExcluded,
    upstream,
    excludedBridges,
    positions,
    downstreamRoots,
    combinedProduct,
    unattributedUpstream: upstream !== null ? Math.max(0, upstream - knownPositions) : null
  }
}
