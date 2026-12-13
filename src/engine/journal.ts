/**
 * Journal of completed agents (`journal.jsonl`) and cache keys for resume.
 *
 * The call key is content-addressed: sha256 of the agent's canonical JSON inputs. A sequence number of the
 * same key within the run (the n-th call with the same key) is appended to it, so repeated calls with the same prompt
 * each get their own stored result.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { JsonSchema, TokenUsage } from '../types.ts'

export interface CallKeyInput {
  adapter?: string
  prompt: string
  schema?: JsonSchema | null
  /** Effective model (after applying the run defaults); `undefined` = default claude. */
  model?: string
  effort?: string
  /** Absolute cwd of the agent. */
  cwd: string
  tools?: string[]
  disallowedTools?: string[]
  systemPrompt?: string
}

/** JSON with lexicographically sorted object keys; `undefined` properties are omitted (as in JSON.stringify). */
export function canonicalJson(value: unknown): string {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']'
  const obj = value as Record<string, unknown>
  const parts: string[] = []
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k]
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
    parts.push(JSON.stringify(k) + ':' + canonicalJson(v))
  }
  return '{' + parts.join(',') + '}'
}

function sortedOrNull(list: string[] | undefined): string[] | null {
  return Array.isArray(list) ? [...list].sort() : null
}

/** Cache key of one `agent()` call. Tool lists are sets, so they are sorted. */
export function computeCallKey(input: CallKeyInput): string {
  const canonical = canonicalJson({
    // Keep journals created before adapter selection reusable for Claude.
    adapter: input.adapter === 'claude' ? undefined : input.adapter,
    prompt: input.prompt,
    schema: input.schema ?? null,
    model: input.model ?? null,
    effort: input.effort ?? null,
    cwd: input.cwd,
    tools: sortedOrNull(input.tools),
    disallowedTools: sortedOrNull(input.disallowedTools),
    systemPrompt: input.systemPrompt ?? null,
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * One line of `journal.jsonl`: a successful result (`ok: true`, returned from the cache on resume). Failed agents are not
 * journaled, except an agent INTERRUPTED (usage limit, abort) after it had made progress: `ok: false, interrupted: true`
 * with its `sessionId`, so that resume continues that session instead of starting over (see {@link InterruptedEntry}).
 */
export interface JournalEntry {
  key: string
  /** Sequence number of the same key within the run (from 0). */
  seq: number
  ok: boolean
  label: string
  /** Value returned to the script: an object (schema) or text. */
  result: unknown
  usage: TokenUsage
  costUsd: number
  sessionId?: string
  ts: string
  /** Agent number (directory agents/<id>/). */
  id?: number
  durationMs?: number
  toolCalls?: number
}

/** Journal line of an agent interrupted after it had made progress; resume continues its session. */
export interface InterruptedEntry {
  key: string
  seq: number
  ok: false
  interrupted: true
  label: string
  /** Claude session to continue (`--resume`). */
  sessionId: string
  /** Why it was interrupted (error kind + message). */
  reason: string
  usage: TokenUsage
  costUsd: number
  ts: string
  id?: number
  durationMs?: number
  toolCalls?: number
  numTurns?: number
}

function entryId(key: string, seq: number): string {
  return `${key}#${seq}`
}

/** Parses the contents of journal.jsonl; corrupt/truncated lines (e.g. after a killed process) are silently skipped. */
export function parseJournal(text: string): JournalEntry[] {
  return parseJournalLines(text).filter((e): e is JournalEntry => e.ok === true)
}

/** Successful and interrupted entries in file order; anything else (corrupt lines, unknown shapes) is skipped. */
export function parseJournalLines(text: string): Array<JournalEntry | InterruptedEntry> {
  const out: Array<JournalEntry | InterruptedEntry> = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    try {
      const e = JSON.parse(line) as Record<string, unknown> | null
      if (!e || typeof e !== 'object' || typeof e.key !== 'string' || !Number.isInteger(e.seq)) continue
      if (e.ok === true && 'result' in e) out.push(e as unknown as JournalEntry)
      else if (e.ok === false && e.interrupted === true && typeof e.sessionId === 'string' && e.sessionId) {
        out.push(e as unknown as InterruptedEntry)
      }
    } catch {
      // ignore a corrupt line
    }
  }
  return out
}

/**
 * Loaded journal of the original run, for lookup on resume. A later entry with the same key+seq overwrites an earlier one;
 * a successful result also discards an interrupted entry of the same call written before it.
 */
export class JournalCache {
  private readonly entries = new Map<string, JournalEntry>()
  private readonly interruptedEntries = new Map<string, InterruptedEntry>()

  constructor(entries: Array<JournalEntry | InterruptedEntry> = []) {
    for (const e of entries) {
      const id = entryId(e.key, e.seq)
      if (e.ok === true) {
        this.entries.set(id, e)
        this.interruptedEntries.delete(id)
      } else if (!this.entries.has(id)) {
        this.interruptedEntries.set(id, e as InterruptedEntry)
      }
    }
  }

  static async load(path: string): Promise<JournalCache> {
    try {
      return new JournalCache(parseJournalLines(await readFile(path, 'utf8')))
    } catch {
      return new JournalCache()
    }
  }

  lookup(key: string, seq: number): JournalEntry | undefined {
    return this.entries.get(entryId(key, seq))
  }

  /** Interrupted (not completed) run of this call whose session resume can continue. */
  lookupInterrupted(key: string, seq: number): InterruptedEntry | undefined {
    return this.interruptedEntries.get(entryId(key, seq))
  }

  get size(): number {
    return this.entries.size
  }
}
