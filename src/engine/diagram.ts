/**
 * Workflow diagram for Agentis: a small, generic JSON language (groups → nodes → edges) that the Agentis frontend only
 * renders. Built from `meta.phases[].agents` (planned nodes and `inputs` arrows) and the runtime agent runs.
 *
 * Contract (version 1) is shared with Agentis `frontend/app/components/workflow-diagram/types.ts` – change both together.
 * A node with status `running` also carries `started_at` (ISO start of its latest running run) and `activity` (the last
 * tool that agent called; absent until it calls one). Both are absent on nodes that are not running.
 *
 * Node status with runs: `running` if any run is running, else `failed` if any failed, else `aborted` if any was aborted,
 * else `done`. `counts` counts ALL runs of the node (`items` keeps only the last DIAGRAM_MAX_ITEMS); a "partially failed"
 * look is derived from it (failed > 0 && done > 0), there is no status for it.
 * `skipped` appears only after the run has ended: a group whose phase was never entered and a node that never had a run.
 * While the run is running nothing is `skipped`.
 * Each item carries `session_id` (the agent's claude/agentiscode session, as soon as it is known); `prompt` (prompt
 * preview) and `result` (excerpt of the final result of a successful run), both at most DIAGRAM_MAX_TEXT characters,
 * are sent only on the last DIAGRAM_MAX_DETAILED_ITEMS items of a node to bound the payload.
 */
import type { PhaseAgentMeta } from '../types.ts'

export type DiagramStatus = 'pending' | 'running' | 'done' | 'failed' | 'aborted' | 'skipped'

/** Fixed keys; the frontend formats and localizes them. */
export interface DiagramStats {
  model?: string
  effort?: string
  duration_ms?: number
  cost_usd?: number
  attempts?: number
  runs?: number
  cached?: boolean
}

/** One run of a node. */
export interface DiagramItem {
  label: string
  status: DiagramStatus
  stats?: DiagramStats
  error?: string | null
  /** The agent's claude/agentiscode session id (in Agentis: its secondary session in the task run). */
  session_id?: string
  /** Prompt preview; only on the last DIAGRAM_MAX_DETAILED_ITEMS items. */
  prompt?: string
  /** Excerpt of the final result of a successful run; only on the last DIAGRAM_MAX_DETAILED_ITEMS items. */
  result?: string
}

/** Run counts of a node over ALL its runs. */
export interface DiagramCounts {
  running: number
  done: number
  failed: number
  aborted: number
}

export interface DiagramNode {
  id: string
  group: string | null
  label: string
  detail?: string
  status: DiagramStatus
  stats?: DiagramStats
  items?: DiagramItem[]
  /** Present when the node has at least one run. */
  counts?: DiagramCounts
  /** Only while `status === 'running'`: ISO start of the latest running run. */
  started_at?: string
  /** Only while `status === 'running'`: name of the last tool the running agent called. */
  activity?: string
}

export interface DiagramGroup {
  id: string
  label: string
  detail?: string
  status: DiagramStatus
}

/** `from` / `to` are ids of nodes or groups. */
export interface DiagramEdge {
  from: string
  to: string
  kind?: 'data' | 'barrier'
}

export interface Diagram {
  version: 1
  groups: DiagramGroup[]
  nodes: DiagramNode[]
  edges: DiagramEdge[]
  truncated?: boolean
}

export interface DiagramAgentRun {
  id: number
  label: string
  phase: string | null
  model?: string
  effort?: string
  status: Exclude<DiagramStatus, 'pending' | 'skipped'>
  cached: boolean
  attempts: number
  duration_ms: number | null
  cost_usd: number
  error: string | null
  /** ISO start time; used for the node while the run is running. */
  started_at?: string
  /** Last tool the agent called; used for the node while the run is running. */
  activity?: string
  session_id?: string
  /** Prompt preview (cut to DIAGRAM_MAX_TEXT). */
  prompt?: string
  /** Result excerpt of a successful run (cut to DIAGRAM_MAX_TEXT). */
  result?: string
}

export interface DiagramInput {
  phases: Array<{
    title: string
    detail?: string
    model?: string
    effort?: string
    status: 'pending' | 'running' | 'done' | 'skipped'
    agents?: PhaseAgentMeta[]
  }>
  /** In start order. */
  runs: DiagramAgentRun[]
  /** The run has ended: groups/nodes that never started become `skipped` instead of `pending`. */
  ended?: boolean
}

export const DIAGRAM_MAX_NODES = 200
export const DIAGRAM_MAX_ITEMS = 200
/** Items (the newest ones) of a node that carry `prompt` and `result`. */
export const DIAGRAM_MAX_DETAILED_ITEMS = 30
/** Max length of `prompt` / `result` of an item. */
export const DIAGRAM_MAX_TEXT = 300

/** Cuts `text` to at most `max` characters, ending with `…` when cut. */
export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

interface NodeDraft {
  node: DiagramNode
  inputs: string[]
  /** Planned model/effort from meta (agent, else phase); shown until the first run. */
  planned: DiagramStats | null
  runs: DiagramAgentRun[]
}

export function buildDiagram(input: DiagramInput): Diagram {
  let truncated = false
  const drafts: NodeDraft[] = []
  const byLabel = new Map<string, NodeDraft>()
  const byRuntimeKey = new Map<string, NodeDraft>()
  const ids = new Set<string>()

  const uniqueId = (base: string): string => {
    let id = base
    for (let n = 2; ids.has(id); n++) id = `${base} (${n})`
    ids.add(id)
    return id
  }
  const addNode = (label: string, group: string | null, detail: string | undefined, inputs: string[], planned: DiagramStats | null = null): NodeDraft | null => {
    if (drafts.length >= DIAGRAM_MAX_NODES) {
      truncated = true
      return null
    }
    const draft: NodeDraft = {
      node: { id: uniqueId(label), group, label, ...(detail ? { detail } : {}), status: 'pending' },
      inputs,
      planned,
      runs: [],
    }
    drafts.push(draft)
    return draft
  }

  for (const phase of input.phases) {
    for (const a of phase.agents ?? []) {
      if (byLabel.has(a.label)) continue
      const model = a.model ?? phase.model
      const effort = a.effort ?? phase.effort
      const planned = model || effort ? { ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : null
      const draft = addNode(a.label, phase.title, a.detail, a.inputs ?? [], planned)
      if (draft) byLabel.set(a.label, draft)
    }
  }
  for (const run of input.runs) {
    let draft = byLabel.get(run.label) ?? byRuntimeKey.get(`${run.phase ?? ''}\u0000${run.label}`) ?? null
    if (!draft) {
      draft = addNode(run.label, run.phase, undefined, [])
      if (!draft) continue
      byRuntimeKey.set(`${run.phase ?? ''}\u0000${run.label}`, draft)
    }
    draft.runs.push(run)
  }

  const ended = input.ended === true
  for (const { node, runs, planned } of drafts) {
    if (runs.length === 0) {
      if (ended) node.status = 'skipped'
      if (planned) node.stats = planned
      continue
    }
    const counts: DiagramCounts = { running: 0, done: 0, failed: 0, aborted: 0 }
    for (const r of runs) counts[r.status]++
    const live = runs.findLast((r) => r.status === 'running')
    node.status = live ? 'running' : counts.failed > 0 ? 'failed' : counts.aborted > 0 ? 'aborted' : 'done'
    if (live?.started_at) node.started_at = live.started_at
    if (live?.activity) node.activity = live.activity
    node.stats = statsOf(runs)
    node.counts = counts
    if (runs.length > DIAGRAM_MAX_ITEMS) truncated = true
    const kept = runs.slice(-DIAGRAM_MAX_ITEMS)
    const detailedFrom = kept.length - DIAGRAM_MAX_DETAILED_ITEMS
    node.items = kept.map((r, i) => {
      const item: DiagramItem = { label: `#${r.id}`, status: r.status, stats: statsOf([r]), error: r.error }
      if (r.session_id) item.session_id = r.session_id
      if (i >= detailedFrom) {
        if (r.prompt) item.prompt = clipText(r.prompt, DIAGRAM_MAX_TEXT)
        if (r.result !== undefined && r.status === 'done') item.result = clipText(r.result, DIAGRAM_MAX_TEXT)
      }
      return item
    })
  }

  const edges: DiagramEdge[] = []
  for (const { node, inputs } of drafts) {
    for (const label of inputs) {
      const from = byLabel.get(label)
      if (from) edges.push({ from: from.node.id, to: node.id, kind: 'data' })
    }
  }

  const groupOfNode = new Map(drafts.map((d) => [d.node.id, d.node.group]))
  const groups: DiagramGroup[] = input.phases.map((p) => {
    const failed = drafts.some((d) => d.node.group === p.title && d.node.status === 'failed')
    const status: DiagramStatus = p.status === 'done' && failed ? 'failed' : ended && p.status === 'pending' ? 'skipped' : p.status
    return { id: p.title, label: p.title, ...(p.detail ? { detail: p.detail } : {}), status }
  })
  for (let i = 1; i < groups.length; i++) {
    const from = groups[i - 1]!.id
    const to = groups[i]!.id
    const linked = edges.some((e) => groupOfNode.get(e.from) === from && groupOfNode.get(e.to) === to)
    if (!linked) edges.push({ from, to, kind: 'barrier' })
  }

  return { version: 1, groups, nodes: drafts.map((d) => d.node), edges, ...(truncated ? { truncated: true } : {}) }
}

function statsOf(runs: DiagramAgentRun[]): DiagramStats {
  const last = runs.at(-1)!
  const durations = runs.map((r) => r.duration_ms).filter((d): d is number => d !== null)
  return {
    ...(last.model ? { model: last.model } : {}),
    ...(last.effort ? { effort: last.effort } : {}),
    ...(durations.length > 0 ? { duration_ms: durations.reduce((a, b) => a + b, 0) } : {}),
    cost_usd: runs.reduce((a, r) => a + r.cost_usd, 0),
    attempts: runs.reduce((a, r) => a + r.attempts, 0),
    runs: runs.length,
    ...(runs.every((r) => r.cached) ? { cached: true } : {}),
  }
}
