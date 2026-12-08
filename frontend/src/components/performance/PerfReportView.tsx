import { useMemo, useRef, useState } from 'react'
import type { PerfDiagnostic, PerfOnlineHistory, PerfRunDetail } from '../../api'
import PerfRawDrawer from './PerfRawDrawer'
import PerfStepEvidence from './PerfStepEvidence'
import PerfSummaryHeader from './PerfSummaryHeader'
import PerfWaterfall from './PerfWaterfall'

interface Props {
  run: PerfRunDetail
  onlineOverride?: PerfOnlineHistory | null
  refreshingOnline?: boolean
  probing?: boolean
  onRefreshOnline?: () => void
  onRunProbes?: (probeIds: string[], forceRefresh: boolean) => Promise<void>
}

export default function PerfReportView({
  run,
  onlineOverride,
  refreshingOnline,
  probing,
  onRefreshOnline,
  onRunProbes,
}: Props) {
  const online = onlineOverride ?? run.onlineStats

  const computeSteps = useMemo(
    () => (run.steps || []).filter((s) => s.type !== 'INPUT_DATASET'),
    [run.steps],
  )

  const { diagsByStep, globalDiags } = useMemo(() => {
    const byStep = new Map<string, PerfDiagnostic[]>()
    const globals: PerfDiagnostic[] = []
    for (const d of run.diagnostics || []) {
      if (d.stepId) {
        const list = byStep.get(d.stepId)
        if (list) list.push(d)
        else byStep.set(d.stepId, [d])
      } else {
        globals.push(d)
      }
    }
    return { diagsByStep: byStep, globalDiags: globals }
  }, [run.diagnostics])

  // Auto-select the #1 hotspot step when no step explicitly chosen
  const defaultStepId = useMemo(() => {
    if (computeSteps.length === 0) return null
    const hottest = [...computeSteps].sort(
      (a, b) => (b.sharePct || 0) - (a.sharePct || 0) || (b.durationMs || 0) - (a.durationMs || 0),
    )[0]
    return hottest?.id ?? computeSteps[0].id
  }, [computeSteps])

  const [pickedStepId, setPickedStepId] = useState<string | null>(null)
  const [showAllProbes, setShowAllProbes] = useState(false)
  const evidenceRef = useRef<HTMLDivElement | null>(null)

  const activeStep = useMemo(() => {
    if (pickedStepId) {
      const hit = computeSteps.find((s) => s.id === pickedStepId)
      if (hit) return hit
    }
    return computeSteps.find((s) => s.id === defaultStepId) ?? computeSteps[0] ?? null
  }, [computeSteps, pickedStepId, defaultStepId])

  const handleJumpProbe = () => {
    setShowAllProbes(true)
    evidenceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <div className="perf-funnel-wrap">
      {/* Level 2a: One-sentence conclusion + core metrics + error fingerprint banner */}
      <PerfSummaryHeader
        run={run}
        online={online}
        computeStepCount={computeSteps.length}
        globalDiags={globalDiags}
        refreshingOnline={refreshingOnline}
        onRefreshOnline={onRefreshOnline}
        onJumpProbe={(run.probePlan || []).length > 0 ? handleJumpProbe : undefined}
      />

      {/* Level 2b: Step cost / duration waterfall with inline diff overlays */}
      <PerfWaterfall
        mode={run.mode}
        steps={computeSteps}
        diagsByStep={diagsByStep}
        stepDeltas={run.diff?.stepDeltas || []}
        selectedStepId={activeStep?.id ?? null}
        onSelectStep={setPickedStepId}
      />

      {/* Level 3: Focused evidence panel for the selected step (metrics + diagnostics + merged probes) */}
      <div ref={evidenceRef}>
        <PerfStepEvidence
          run={run}
          step={activeStep}
          stepDiags={activeStep ? (diagsByStep.get(activeStep.id) || []) : []}
          allProbeCandidates={run.probePlan || []}
          allProbeResults={run.probeResults || []}
          probing={Boolean(probing)}
          showAllProbes={showAllProbes}
          onToggleShowAllProbes={() => setShowAllProbes((v) => !v)}
          onRunProbes={async (ids, force) => {
            if (onRunProbes) await onRunProbes(ids, force)
          }}
        />
      </div>

      {/* Collapsed-by-default power-user drawer: full chain plan & raw Spark UI */}
      <PerfRawDrawer run={run} />
    </div>
  )
}
