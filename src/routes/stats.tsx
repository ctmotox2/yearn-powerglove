import { createFileRoute, Navigate } from '@tanstack/react-router'
import { ErrorBoundary } from '@/components/landing/native-stats/ErrorBoundary'
import { ExposurePanel } from '@/components/landing/native-stats/ExposurePanel'
import { NativeStatsDashboard } from '@/components/landing/native-stats/NativeStatsDashboard'
import { parseStatsSearch } from '@/components/landing/native-stats/stats-navigation'

function StatsPage() {
  const { tab, preview } = Route.useSearch()
  if (tab === 'analysis') return <Navigate to="/stats/analysis" search={{ preview }} replace />
  return (
    <div className="w-full min-w-0 flex-1">
      {tab === 'exposure' ? (
        <ErrorBoundary>
          <ExposurePanel />
        </ErrorBoundary>
      ) : (
        <NativeStatsDashboard />
      )}
    </div>
  )
}

export const Route = createFileRoute('/stats')({
  validateSearch: parseStatsSearch,
  component: StatsPage
})
