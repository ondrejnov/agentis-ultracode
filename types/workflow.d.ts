/**
 * Ambient types for workflow scripts (`*.workflow.ts`) run via `ultracode run`.
 *
 * Usage at the top of a script:
 *   /// <reference path="../../types/workflow.d.ts" />
 * (or `ultracode types --out .ultracode/` and a reference to the generated file).
 *
 * A script has NO imports; everything below is a global injected by the runtime. The script body is
 * an async context: use top-level `await` and finally `return` result (JSON).
 */

type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** JSON Schema; the root MUST be `{ type: 'object', properties: {...} }` a `required ⊆ properties`. */
interface WorkflowJsonSchema {
  type?: string | string[]
  properties?: Record<string, WorkflowJsonSchema>
  required?: string[]
  items?: WorkflowJsonSchema
  enum?: unknown[]
  additionalProperties?: boolean | WorkflowJsonSchema
  description?: string
  [key: string]: unknown
}

/** A planned agent of a phase – a node of the workflow diagram in Agentis. */
interface WorkflowAgentMeta {
  /**
   * Must exactly match `label` in `agent(…, { label })`; all runs with this label are shown in this node.
   * With `instances`, runs labelled `<label>:<key>` get one node each instead.
   */
  label: string
  detail?: string
  /** Labels of agents whose output this agent gets (arrows in the diagram; a fan-out label = all its instances). */
  inputs?: string[]
  /**
   * Fan-out keys: one diagram node per key (`<label>:<key>`), each inheriting detail/inputs/model/effort, visible as
   * planned before the agents start. The agent() call must use `label: \`<label>:${key}\``. Runs with an unlisted key
   * still get their own node. Keep it to a readable count (≈ up to 20); a large fan-out belongs in one shared label.
   */
  instances?: string[]
  /** Planned model/effort shown on the node before the agent starts (informational; the real ones come from `agent()`). */
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
}

interface WorkflowPhaseMeta {
  /** Must exactly match the title in `phase('…')`. */
  title: string
  detail?: string
  /** Informational default model/effort for this phase's planned agents in the diagram. */
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  agents?: WorkflowAgentMeta[]
}

/** `export const meta` – a plain literal: no variables, function calls, spread or templates with ${}. */
interface WorkflowMeta {
  name: string
  description: string
  whenToUse?: string
  phases?: WorkflowPhaseMeta[]
}

interface AgentOptions {
  /** Agent label in the log and events. */
  label?: string
  /** Explicit phase – use inside `pipeline()`/`parallel()` instead of the global `phase()`. */
  phase?: string
  /** Forces structured output; `agent()` then returns a validated object. */
  schema?: WorkflowJsonSchema
  /** Override the run's agentiscode adapter. OpenCode does not support tools, disallowedTools or maxUsd. */
  adapter?: 'claude' | 'opencode'
  /** Claude alias or OpenCode provider/model. Default: inherited from the run. */
  model?: string
  /** Reasoning effort level. Default: inherited from the run. `low` for mechanical steps. */
  effort?: EffortLevel
  /** Agent working directory (default: the run's cwd). */
  cwd?: string
  /**
   * Tool allowlist (`--allowedTools`), e.g. `['Read','Grep','Bash(git diff:*)']`. An agent with `tools`
   * runs in `dontAsk`: anything outside the list is rejected. Without `tools` applies `bypassPermissions`.
   */
  tools?: string[]
  disallowedTools?: string[]
  /** Appended to the agent's default system prompt. */
  systemPrompt?: string
  /** Output silence in ms after which the agent is considered stuck and restarted (default 600000). */
  stallMs?: number
  /** Hard limit for one agent ATTEMPT in ms (a stall restart starts a new attempt and the limit applies again). */
  timeoutMs?: number
  /** Agent spend cap in USD; cumulative across restarts (the remainder is passed to the next attempt). Spend of killed attempts without a result is not counted (cost is unknown). */
  maxUsd?: number
  /** On resume, do not use the stored result of this call. */
  noCache?: boolean
}

type AgentOptionsWithSchema = AgentOptions & { schema: WorkflowJsonSchema }

/**
 * Runs one agent via agentiscode. Without `schema` returns the final text; with `schema` a validated object.
 * Returns `null` when the agent fails terminally (after retry/stall restarts) or is aborted – ALWAYS before
 * use, filter with `.filter(Boolean)` / handle `null`.
 * Throws only on a script error (invalid schema, …), when the agent limit is reached (`code === 'AGENT_LIMIT'`),
 * or when the usage limit of the agent account is exhausted (`code === 'USAGE_LIMIT'`): then this and every later
 * `agent()` throws and the run stops; `ultracode resume <runId>` continues after the limit resets.
 */
declare function agent<T = any>(prompt: string, opts: AgentOptionsWithSchema): Promise<T | null>
declare function agent<T = string>(prompt: string, opts?: AgentOptions): Promise<T | null>

/**
 * Runs thunks concurrently and waits for all of them (BARRIER). A thunk that throws yields `null`.
 * Rejects only with a `USAGE_LIMIT` error (exhausted usage limit, rethrown after all thunks settle). Max 4096 items.
 */
declare function parallel<T>(thunks: Array<() => Promise<T>>): Promise<Array<T | null>>

/**
 * Sends each item independently through all stages (WITHOUT a barrier between stages) – the default choice for multi-step work.
 * Each stage receives `(previousResult, originalItem, index)`. A stage that throws gives the item
 * `null` and the remaining stages are skipped for it. The result is an array in the same order as `items`.
 * Rejects only with a `USAGE_LIMIT` error (exhausted usage limit). Max 4096 items.
 */
declare function pipeline<I, A>(items: I[], s1: (item: I, original: I, index: number) => Promise<A> | A): Promise<Array<A | null>>
declare function pipeline<I, A, B>(items: I[], s1: (item: I, original: I, index: number) => Promise<A> | A, s2: (prev: A, original: I, index: number) => Promise<B> | B): Promise<Array<B | null>>
declare function pipeline<I, A, B, C>(items: I[], s1: (item: I, original: I, index: number) => Promise<A> | A, s2: (prev: A, original: I, index: number) => Promise<B> | B, s3: (prev: B, original: I, index: number) => Promise<C> | C): Promise<Array<C | null>>
declare function pipeline<I, A, B, C, D>(items: I[], s1: (item: I, original: I, index: number) => Promise<A> | A, s2: (prev: A, original: I, index: number) => Promise<B> | B, s3: (prev: B, original: I, index: number) => Promise<C> | C, s4: (prev: C, original: I, index: number) => Promise<D> | D): Promise<Array<D | null>>
declare function pipeline(items: any[], ...stages: Array<(prev: any, original: any, index: number) => any>): Promise<any[]>

/** Starts a new phase; the following `agent()` calls are grouped under the title. The title must be in `meta.phases`. */
declare function phase(title: string): void

/** Prints a progress message to the user (stderr + events.jsonl). */
declare function log(message: string): void

/** Workflow input (`--args '<json>'`); `undefined` when not given. Arrays/objects are real JSON values. */
declare const args: any

/**
 * Run spending counters. There is no token or USD limit: `total` is always `null` and `remaining()` always `Infinity`
 * (both kept only so that scripts written for Claude Code keep working).
 */
declare const budget: {
  /** Always `null` (no limit). */
  total: null
  /** Spent output tokens (whole run including nested workflows). */
  spent(): number
  /** Always `Infinity`. */
  remaining(): number
  /** Cost reported by the agents so far (informational; there is no USD limit). */
  spentUsd(): number
}

/**
 * Runs another workflow inline and returns its return value. Shares the agent limit, the agent counter and the spending counters.
 * Nesting is limited to one level (workflow() inside a child throws an error).
 */
declare function workflow(nameOrRef: string | { scriptPath: string }, args?: any): Promise<any>
