import { create } from 'zustand'
import type { BasemapStyle, CStatus, FacilityMode, OptimizationCandidate, TaskMode, TurnEnvelope } from '../api/types'

export type { FacilityMode }

export type WorkspaceMessage = {
  id: string
  role: 'assistant' | 'user'
  text: string
  createdAt: string
  turn?: TurnEnvelope
}

export type AppPage = 'plan' | 'results'
export type PlanTab = 'assess' | 'damage' | 'recover' | 'greenfield'
export type BudgetId = 'low' | 'mid' | 'high' | 'max'
export type WalkMin = 10 | 15 | 20 | 30

export const WALK_MIN_OPTIONS: readonly WalkMin[] = [10, 15, 20, 30] as const
export const DEFAULT_WALK_MIN: WalkMin = 15
export const DEFAULT_DEMAND_RATIO = 0.2
export const DEFAULT_TARGET_COVERAGE = 0.90
export const DEFAULT_FACILITY_MODE: FacilityMode = 'hybrid'

export type CandidatePolicy = 'standalone' | 'stackable' | 'exclusive_group'

export type RecoveryCandidate = {
  optionId?: string
  shelterId: string
  capacity: number
  cost: number
  tier?: 1 | 2
  tierLabel?: string
  policy?: CandidatePolicy
  exclusiveGroup?: string
}

export type RecoveryPlan = {
  budget: number
  damagedIds: string[]
  candidates: RecoveryCandidate[]
  walkMin?: number
  demandRatio?: number
}

export type FlyToTarget = {
  lon: number
  lat: number
  zoom?: number
  shelterId?: string
  pitch?: number
  bearing?: number
  duration?: number
  overview?: boolean
  seq: number
}

export type MapCameraTarget = {
  center?: [number, number]
  zoom?: number
  pitch?: number
  bearing?: number
  duration?: number
  bounds?: [[number, number], [number, number]]
  overview?: boolean
  seq: number
}

export type WorkspaceState = {
  regionId: string
  sessionId: string | null
  sessionBusy: boolean
  sessionError: string | null
  messages: WorkspaceMessage[]
  activeTurnId: string | null
  activeStatus: CStatus | null
  activeResultId: string | null
  // Analysis parameters (shared with MapView & ResultsPage)
  walkMin: number
  demandRatio: number
  budgetId: BudgetId
  targetCoverage: number
  facilityMode: FacilityMode
  planTab: PlanTab
  // Round 3 3D camera & floating Agent Dock state
  is3D: boolean
  mapCamera: MapCameraTarget | null
  agentOpen: boolean
  candidatesExpanded: boolean
  // Map-First UI state
  activeMode: TaskMode
  drawerOpen: boolean
  copilotOpen: boolean
  evidenceOpen: boolean
  introOpen: boolean
  basemapStyle: BasemapStyle
  tiandituToken: string
  selectedShelterId: string | null
  flyToTarget: FlyToTarget | null
  stressedShelterIds: string[]
  optCandidates: OptimizationCandidate[]
  page: AppPage
  recoveryPlan: RecoveryPlan | null
  // Actions
  setRegion: (regionId: string) => void
  setSession: (sessionId: string) => void
  setSessionBusy: (busy: boolean, error?: string | null) => void
  setMessages: (messages: WorkspaceMessage[]) => void
  addMessage: (message: WorkspaceMessage) => void
  updateTurn: (turn: TurnEnvelope) => void
  setActive: (turnId: string | null, status: CStatus | null) => void
  clearSessionMessages: () => void
  setWalkMin: (walkMin: number) => void
  setDemandRatio: (demandRatio: number) => void
  setBudgetId: (budgetId: BudgetId) => void
  setTargetCoverage: (targetCoverage: number) => void
  setFacilityMode: (facilityMode: FacilityMode) => void
  setPlanTab: (planTab: PlanTab) => void
  setIs3D: (is3D: boolean) => void
  toggleIs3D: () => void
  toggle3D: () => void
  setMapCamera: (target: Omit<MapCameraTarget, 'seq'>) => void
  setAgentOpen: (open: boolean) => void
  setCandidatesExpanded: (open: boolean) => void
  setActiveMode: (mode: TaskMode) => void
  setDrawerOpen: (open: boolean) => void
  setCopilotOpen: (open: boolean) => void
  setEvidenceOpen: (open: boolean) => void
  setIntroOpen: (open: boolean) => void
  setBasemapStyle: (style: BasemapStyle) => void
  setTiandituToken: (token: string) => void
  setSelectedShelterId: (shelterId: string | null) => void
  flyTo: (
    lon: number,
    lat: number,
    shelterId?: string,
    zoom?: number,
    opts?: { pitch?: number; bearing?: number; duration?: number; overview?: boolean },
  ) => void
  flyToOverview: (opts?: { pitch?: number; bearing?: number; duration?: number }) => void
  toggleStressedShelter: (shelterId: string) => void
  setStressedShelterIds: (ids: string[]) => void
  addOptCandidate: (shelterId: string, capacity?: string, cost?: string) => void
  setOptCandidates: (candidates: OptimizationCandidate[]) => void
  setPage: (page: AppPage) => void
  setRecoveryPlan: (plan: RecoveryPlan | null) => void
}

const initialRegion = typeof window !== 'undefined' ? sessionStorage.getItem('sp-region') ?? 'shiqi' : 'shiqi'
const initialIntro = typeof window !== 'undefined' ? sessionStorage.getItem('sp-intro-dismissed') !== '1' : true
const initialTianditu = typeof window !== 'undefined' ? localStorage.getItem('sp-tianditu-token') ?? '' : ''

export const useWorkspace = create<WorkspaceState>((set) => ({
  regionId: initialRegion,
  sessionId: null,
  sessionBusy: false,
  sessionError: null,
  messages: [],
  activeTurnId: null,
  activeStatus: null,
  activeResultId: null,
  walkMin: DEFAULT_WALK_MIN,
  demandRatio: DEFAULT_DEMAND_RATIO,
  budgetId: 'high',
  targetCoverage: DEFAULT_TARGET_COVERAGE,
  facilityMode: DEFAULT_FACILITY_MODE,
  planTab: 'assess',
  is3D: true,
  mapCamera: null,
  agentOpen: false,
  candidatesExpanded: false,
  activeMode: 'assess',
  drawerOpen: true,
  copilotOpen: true,
  evidenceOpen: false,
  introOpen: initialIntro,
  basemapStyle: 'amap_light',
  tiandituToken: initialTianditu,
  selectedShelterId: null,
  flyToTarget: null,
  stressedShelterIds: [],
  optCandidates: [],
  page: 'plan',
  recoveryPlan: null,

  setRegion: (regionId) => {
    if (typeof window !== 'undefined') sessionStorage.setItem('sp-region', regionId)
    set({
      regionId,
      sessionId: null,
      messages: [],
      activeTurnId: null,
      activeStatus: null,
      activeResultId: null,
      selectedShelterId: null,
      stressedShelterIds: [],
      optCandidates: [],
      recoveryPlan: null,
      candidatesExpanded: false,
      page: 'plan',
      planTab: 'assess',
    })
  },
  setSession: (sessionId) => set({ sessionId, sessionError: null }),
  setSessionBusy: (sessionBusy, sessionError = null) => set({ sessionBusy, sessionError }),
  setMessages: (messages) => {
    const isSpatialResult = (t?: TurnEnvelope) => Boolean(
      t && t.status === 'SUCCEEDED' && t.result_id && t.task_type !== 'explain_result' && t.intent !== 'explain_result',
    )
    const lastSucceeded = [...messages].reverse().find((m) => isSpatialResult(m.turn))
    const lastTurn = [...messages].reverse().find((m) => m.turn)
    set({
      messages,
      activeTurnId: lastTurn?.turn?.turn_id ?? null,
      activeStatus: lastTurn?.turn?.status ?? null,
      activeResultId: lastSucceeded?.turn?.result_id ?? null,
    })
  },
  addMessage: (message) => set((state) => ({ messages: [...state.messages, message] })),
  updateTurn: (turn) => set((state) => {
    const keepResult = turn.task_type === 'explain_result' || turn.intent === 'explain_result'
    return {
      messages: state.messages.map((message) => message.id === turn.turn_id ? { ...message, turn } : message),
      activeStatus: turn.status,
      activeResultId: !keepResult && turn.status === 'SUCCEEDED'
        ? turn.result_id ?? state.activeResultId
        : state.activeResultId,
    }
  }),
  setActive: (activeTurnId, activeStatus) => set({ activeTurnId, activeStatus }),
  clearSessionMessages: () => set({ messages: [], activeTurnId: null, activeStatus: null, activeResultId: null, recoveryPlan: null }),
  setWalkMin: (walkMin) => set({ walkMin }),
  setDemandRatio: (demandRatio) => set({
    demandRatio: Math.round(Math.min(0.4, Math.max(0.1, demandRatio)) * 100) / 100,
  }),
  setBudgetId: (budgetId) => set({ budgetId }),
  setTargetCoverage: (targetCoverage) => set({
    targetCoverage: Math.round(Math.min(1, Math.max(0.5, targetCoverage)) * 100) / 100,
  }),
  setFacilityMode: (facilityMode) => set({ facilityMode }),
  setPlanTab: (planTab) => set({ planTab }),
  setIs3D: (is3D) => set({ is3D }),
  toggleIs3D: () => set((state) => ({ is3D: !state.is3D })),
  toggle3D: () => set((state) => ({ is3D: !state.is3D })),
  setMapCamera: (target) => set((state) => ({
    mapCamera: { ...target, seq: (state.mapCamera?.seq ?? 0) + 1 },
  })),
  setAgentOpen: (agentOpen) => set({ agentOpen }),
  setCandidatesExpanded: (candidatesExpanded) => set({ candidatesExpanded }),
  setActiveMode: (activeMode) => set({ activeMode, drawerOpen: true }),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setCopilotOpen: (copilotOpen) => set({ copilotOpen }),
  setEvidenceOpen: (evidenceOpen) => set({ evidenceOpen }),
  setIntroOpen: (introOpen) => {
    if (typeof window !== 'undefined' && !introOpen) sessionStorage.setItem('sp-intro-dismissed', '1')
    set({ introOpen })
  },
  setBasemapStyle: (basemapStyle) => set({ basemapStyle }),
  setTiandituToken: (tiandituToken) => {
    if (typeof window !== 'undefined') localStorage.setItem('sp-tianditu-token', tiandituToken)
    set({ tiandituToken })
  },
  setSelectedShelterId: (selectedShelterId) => set({ selectedShelterId }),
  flyTo: (lon, lat, shelterId, zoom = 14.3, opts) => set((state) => ({
    page: 'plan',
    selectedShelterId: shelterId !== undefined ? shelterId : state.selectedShelterId,
    flyToTarget: {
      lon,
      lat,
      zoom,
      shelterId,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration,
      overview: opts?.overview,
      seq: (state.flyToTarget?.seq ?? 0) + 1,
    },
    mapCamera: {
      center: [lon, lat],
      zoom,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration ?? 850,
      overview: opts?.overview,
      seq: (state.mapCamera?.seq ?? 0) + 1,
    },
  })),
  flyToOverview: (opts) => set((state) => ({
    flyToTarget: {
      lon: 0,
      lat: 0,
      overview: true,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration ?? 900,
      seq: (state.flyToTarget?.seq ?? 0) + 1,
    },
    mapCamera: {
      overview: true,
      pitch: opts?.pitch,
      bearing: opts?.bearing,
      duration: opts?.duration ?? 900,
      seq: (state.mapCamera?.seq ?? 0) + 1,
    },
  })),
  toggleStressedShelter: (shelterId) => set((state) => ({
    stressedShelterIds: state.stressedShelterIds.includes(shelterId)
      ? state.stressedShelterIds.filter((id) => id !== shelterId)
      : [...state.stressedShelterIds, shelterId],
  })),
  setStressedShelterIds: (stressedShelterIds) => set({ stressedShelterIds }),
  addOptCandidate: (shelterId, capacity = '400', cost = '1') => set((state) => {
    if (state.optCandidates.length >= 12) return state
    if (state.optCandidates.some((c) => c.shelterId === shelterId)) return state
    return {
      optCandidates: [
        ...state.optCandidates,
        { id: `cand-${crypto.randomUUID()}`, shelterId, capacity, cost },
      ],
    }
  }),
  setOptCandidates: (optCandidates) => set({ optCandidates }),
  setPage: (page) => set({ page }),
  setRecoveryPlan: (recoveryPlan) => set({ recoveryPlan }),
}))
