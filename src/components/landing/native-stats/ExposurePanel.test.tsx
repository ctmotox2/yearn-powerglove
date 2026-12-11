import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ExposurePosition, ExposureSnapshot } from '@/lib/exposure-snapshot'
import { ExposurePanel } from './ExposurePanel'

const state = vi.hoisted(() => ({ snapshot: undefined as ExposureSnapshot | undefined }))

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: state.snapshot, isPending: false, isError: false })
}))

vi.mock('./hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hooks')>()),
  useFetch: () => ({ data: null, loading: false })
}))

const inventory = 'https://treasury.yearn.fi/api/treasury-data'
const address = (id: string) => `0x${id.padStart(40, '0')}`
const walletAddress = address('01')
const marketAddress = address('02')
const position: ExposurePosition = {
  id: '1',
  scope: 'treasury',
  protocol: 'Wallet assets',
  market: 'Operating USDC',
  chainId: 1,
  asset: 'USDC',
  root: 'Operations',
  rootAddress: walletAddress,
  usd: 120,
  amount: 120,
  quality: 'provider',
  source: inventory,
  positionType: 'wallet',
  purpose: 'operating',
  withdrawal: 'available',
  side: 'asset'
}

function treasurySnapshot(): ExposureSnapshot {
  return {
    day: '2020-01-01',
    publishedAt: '2020-01-01T12:00:00Z',
    productTotal: 1000,
    treasuryReconciliation: { ok: true, source: inventory },
    treasuryGrossAssets: 660,
    treasuryDebt: 0.36,
    treasuryTotal: 659.64,
    treasuryWallets: [{ address: walletAddress, name: 'Operations Safe', chainId: 1, ok: true }],
    positions: [
      position,
      { ...position, id: '2', market: 'Reserve USDC', purpose: 'reserve', usd: 40 },
      {
        ...position,
        id: '3',
        protocol: 'Curve',
        market: 'Treasury LP',
        marketId: marketAddress,
        usd: 500,
        positionType: 'deposit',
        internal: true,
        dependencies: ['Reward gauge']
      },
      {
        ...position,
        id: '4',
        protocol: 'Lending',
        market: 'Borrowed USDC',
        usd: 0.36,
        side: 'debt',
        positionType: 'loan'
      },
      { ...position, id: '5', asset: 'Unpriced token', market: 'Unpriced deposit', usd: null, positionType: 'deposit' },
      { ...position, id: '6', scope: 'products', market: 'Product-only market' }
    ],
    lookthrough: {
      thresholdUsd: 1_000_000,
      eligibleUsd: 1_000_000,
      allocatedUsd: 1_000_000,
      routeUsd: 0,
      unresolvedUsd: 0,
      parents: [
        {
          id: 'other-chain',
          protocol: 'Curve',
          market: 'Other chain pool',
          address: marketAddress,
          chainId: 8453,
          usd: 1_000_000,
          paths: 1,
          status: 'allocated',
          allocations: [{ name: 'Wrong-chain token', usd: 1_000_000 }]
        },
        {
          id: 'ethereum',
          protocol: 'Curve',
          market: 'Treasury LP',
          address: marketAddress,
          chainId: 1,
          usd: 1_000_000,
          paths: 1,
          status: 'allocated',
          allocations: [
            {
              name: 'Underlying LP',
              usd: 1_000_000,
              children: [{ name: 'Underlying USDS', address: address('03'), usd: 1_000_000 }]
            }
          ],
          risk: { collateral: { symbol: 'wstETH' }, oracle: address('04') }
        }
      ]
    }
  }
}

describe('Treasury exposure', () => {
  it('shows all collected Treasury positions and keeps available cash scoped to operating wallets', async () => {
    state.snapshot = treasurySnapshot()
    render(<ExposurePanel />)

    const treasury = within(screen.getByRole('region', { name: 'Treasury exposure' }))
    expect(treasury.getByText('Available cash').parentElement).toHaveTextContent('$120')
    expect(treasury.getByText('Priced liabilities').parentElement).toHaveTextContent('$0.36')
    expect(screen.getByText('Awaiting a newer snapshot')).toBeInTheDocument()

    fireEvent.click(treasury.getByText(/Operations Safe/))
    const reserve = await treasury.findByRole('row', { name: /Reserve USDC/ })
    expect(reserve).toHaveTextContent('$40.00')
    expect(treasury.getByRole('row', { name: /Borrowed USDC/ })).toHaveTextContent('-$0.36')
    expect(treasury.getByRole('row', { name: /Unpriced deposit/ })).toHaveTextContent('Unpriced')
    expect(treasury.queryByText('Product-only market')).toBeNull()

    const deposit = within(treasury.getByRole('row', { name: /Treasury LP/ }))
    expect(deposit.getByText(/Inside a Yearn product/)).toBeVisible()
    fireEvent.click(deposit.getByText('Underlying allocations identified'))
    expect(deposit.getByText('Underlying USDS')).toBeVisible()
    expect(deposit.getByText(/Reward gauge/)).toBeVisible()
    expect(deposit.getByText('wstETH')).toBeVisible()
    expect(deposit.queryByText('Wrong-chain token')).toBeNull()
    expect(deposit.queryByText('$1.00M')).toBeNull()
  })

  it('retains the collected positions when available cash or dependency evidence is unavailable', async () => {
    const snapshot = treasurySnapshot()
    state.snapshot = {
      ...snapshot,
      treasuryReconciliation: { ok: false, source: inventory },
      positions: [
        ...snapshot.positions,
        { ...position, id: '7', market: 'Wallet provider', usd: null, quality: 'unavailable', reason: 'HTTP 429' }
      ]
    }
    render(<ExposurePanel />)

    const treasury = within(screen.getByRole('region', { name: 'Treasury exposure' }))
    expect(treasury.getByText('Available cash').parentElement).toHaveTextContent('—')
    expect(treasury.getByText('Partial treasury coverage.').parentElement).toHaveTextContent(
      '5 treasury positions · 1 unpriced · 1 wallet-chain source unavailable'
    )
    fireEvent.click(treasury.getByText(/Operations Safe/))
    const unresolved = within(await treasury.findByRole('row', { name: /Unpriced deposit/ }))
    expect(unresolved.getByText('Unpriced', { exact: true })).toBeVisible()
    expect(unresolved.getByText('Underlying dependencies not traced')).toBeVisible()
    const failure = within(treasury.getByRole('row', { name: /Wallet provider/ }))
    expect(failure.getByText('Source unavailable', { exact: true })).toBeVisible()
    fireEvent.click(failure.getByText('Source failure details'))
    expect(failure.getByText('HTTP 429')).toBeVisible()
  })
})
