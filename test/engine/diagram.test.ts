import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  buildDiagram,
  DIAGRAM_MAX_DETAILED_ITEMS,
  DIAGRAM_MAX_ITEMS,
  DIAGRAM_MAX_NODES,
  DIAGRAM_MAX_TEXT,
  type DiagramAgentRun,
} from '../../src/engine/diagram.ts'

const run = (id: number, label: string, phase: string | null, over: Partial<DiagramAgentRun> = {}): DiagramAgentRun => ({
  id,
  label,
  phase,
  status: 'done',
  cached: false,
  attempts: 1,
  duration_ms: 1000,
  cost_usd: 0.5,
  error: null,
  ...over,
})

describe('workflow diagram', () => {
  test('planned nodes show model/effort from meta (agent, else phase) until a run replaces them', () => {
    const d = buildDiagram({
      phases: [
        {
          title: 'Review',
          model: 'sonnet',
          effort: 'medium',
          status: 'running',
          agents: [{ label: 'critic', model: 'opus', effort: 'high' }, { label: 'docs' }, { label: 'fixer', effort: 'low' }],
        },
        { title: 'Plain', status: 'pending', agents: [{ label: 'bare' }] },
      ],
      runs: [run(1, 'fixer', 'Review', { model: 'haiku', effort: 'xhigh', status: 'running', duration_ms: null, cost_usd: 0 })],
    })
    const stats = Object.fromEntries(d.nodes.map((n) => [n.id, n.stats]))
    assert.deepEqual(stats.critic, { model: 'opus', effort: 'high' })
    assert.deepEqual(stats.docs, { model: 'sonnet', effort: 'medium' })
    assert.equal(stats.fixer?.model, 'haiku')
    assert.equal(stats.fixer?.effort, 'xhigh')
    assert.equal(stats.bare, undefined)
  })

  test('declared agents become planned nodes with data edges; runs fill in their state', () => {
    const d = buildDiagram({
      phases: [
        { title: 'Implement', detail: 'two partitions', status: 'done', agents: [{ label: 'backend' }, { label: 'frontend', detail: 'ui' }] },
        { title: 'Verify', status: 'running', agents: [{ label: 'review', inputs: ['backend', 'frontend'] }, { label: 'docs' }] },
      ],
      runs: [
        run(1, 'backend', 'Implement', { model: 'opus' }),
        run(2, 'frontend', 'Implement', { status: 'failed', error: 'boom', attempts: 2 }),
        run(3, 'review', 'Verify', { status: 'running', duration_ms: null, cost_usd: 0 }),
      ],
    })
    assert.equal(d.version, 1)
    assert.deepEqual(d.groups, [
      { id: 'Implement', label: 'Implement', detail: 'two partitions', status: 'failed' },
      { id: 'Verify', label: 'Verify', status: 'running' },
    ])
    assert.deepEqual(
      d.nodes.map((n) => [n.id, n.group, n.status]),
      [['backend', 'Implement', 'done'], ['frontend', 'Implement', 'failed'], ['review', 'Verify', 'running'], ['docs', 'Verify', 'pending']],
    )
    assert.deepEqual(d.nodes[0]!.stats, { model: 'opus', duration_ms: 1000, cost_usd: 0.5, attempts: 1, runs: 1 })
    assert.deepEqual(d.nodes[1]!.items, [{ label: '#2', status: 'failed', stats: { duration_ms: 1000, cost_usd: 0.5, attempts: 2, runs: 1 }, error: 'boom' }])
    assert.equal(d.nodes[3]!.items, undefined)
    assert.deepEqual(d.edges, [
      { from: 'backend', to: 'review', kind: 'data' },
      { from: 'frontend', to: 'review', kind: 'data' },
    ])
  })

  test('without declarations nodes come from runs and consecutive groups get a barrier edge', () => {
    const d = buildDiagram({
      phases: [
        { title: 'Scan', status: 'done' },
        { title: 'Fix', status: 'done' },
      ],
      runs: [run(1, 'scan', 'Scan'), run(2, 'scan', 'Scan', { cached: true }), run(3, 'fix', 'Fix'), run(4, 'fix', null)],
    })
    assert.deepEqual(
      d.nodes.map((n) => [n.id, n.group, n.stats?.runs]),
      [['scan', 'Scan', 2], ['fix', 'Fix', 1], ['fix (2)', null, 1]],
    )
    assert.deepEqual(d.edges, [{ from: 'Scan', to: 'Fix', kind: 'barrier' }])
  })

  test('node count is capped and marked as truncated', () => {
    const runs = Array.from({ length: DIAGRAM_MAX_NODES + 5 }, (_, i) => run(i + 1, `a${i}`, null))
    const d = buildDiagram({ phases: [], runs })
    assert.equal(d.nodes.length, DIAGRAM_MAX_NODES)
    assert.equal(d.truncated, true)
  })
})

describe('workflow diagram live state', () => {
  test('a running node carries started_at and activity of its latest running run; others do not', () => {
    const d = buildDiagram({
      phases: [{ title: 'P', status: 'running', agents: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] }],
      runs: [
        run(1, 'a', 'P', { status: 'running', started_at: '2026-01-01T00:00:00Z', activity: 'Read' }),
        run(2, 'a', 'P', { status: 'running', started_at: '2026-01-01T00:00:05Z' }),
        run(3, 'b', 'P', { status: 'done', started_at: '2026-01-01T00:00:00Z', activity: 'Bash' }),
      ],
    })
    const by = Object.fromEntries(d.nodes.map((n) => [n.id, n]))
    assert.equal(by.a?.started_at, '2026-01-01T00:00:05Z')
    assert.equal(by.a?.activity, undefined)
    assert.equal('started_at' in by.b!, false)
    assert.equal('activity' in by.b!, false)
    assert.equal('started_at' in by.c!, false)
  })
})

describe('workflow diagram run outcome', () => {
  test('a fan-out with one failed run is failed even when its last run is ok; counts cover all runs', () => {
    const d = buildDiagram({
      phases: [{ title: 'Scan', status: 'done', agents: [{ label: 'scan' }] }],
      runs: [run(1, 'scan', 'Scan'), run(2, 'scan', 'Scan', { status: 'failed', error: 'boom' }), run(3, 'scan', 'Scan')],
      ended: true,
    })
    const node = d.nodes[0]!
    assert.equal(node.status, 'failed')
    assert.deepEqual(node.counts, { running: 0, done: 2, failed: 1, aborted: 0 })
    assert.equal(d.groups[0]!.status, 'failed')
  })

  test('node status priority: running > failed > aborted > done', () => {
    const d = buildDiagram({
      phases: [],
      runs: [
        run(1, 'r', null, { status: 'failed' }),
        run(2, 'r', null, { status: 'running', duration_ms: null }),
        run(3, 'r', null),
        run(4, 'a', null, { status: 'aborted' }),
        run(5, 'a', null),
        run(6, 'd', null, { cached: true }),
      ],
    })
    assert.deepEqual(
      d.nodes.map((n) => [n.id, n.status, n.counts]),
      [
        ['r', 'running', { running: 1, done: 1, failed: 1, aborted: 0 }],
        ['a', 'aborted', { running: 0, done: 1, failed: 0, aborted: 1 }],
        ['d', 'done', { running: 0, done: 1, failed: 0, aborted: 0 }],
      ],
    )
  })

  test('counts include runs beyond the kept items', () => {
    const runs = Array.from({ length: DIAGRAM_MAX_ITEMS + 5 }, (_, i) => run(i + 1, 'many', null, i === 0 ? { status: 'failed' } : {}))
    const d = buildDiagram({ phases: [], runs })
    const node = d.nodes[0]!
    assert.equal(node.items!.length, DIAGRAM_MAX_ITEMS)
    assert.ok(node.items!.every((i) => i.status === 'done'))
    assert.deepEqual(node.counts, { running: 0, done: DIAGRAM_MAX_ITEMS + 4, failed: 1, aborted: 0 })
    assert.equal(node.status, 'failed')
    assert.equal(d.truncated, true)
  })

  test('after the run ends, never entered phases and nodes without runs are skipped', () => {
    const input = {
      phases: [
        { title: 'Scan', status: 'done' as const, agents: [{ label: 'scan' }, { label: 'extra', model: 'opus' }] },
        { title: 'Fix', status: 'pending' as const, agents: [{ label: 'fix' }] },
      ],
      runs: [run(1, 'scan', 'Scan')],
    }
    const ended = buildDiagram({ ...input, ended: true })
    assert.deepEqual(
      ended.groups.map((g) => [g.id, g.status]),
      [['Scan', 'done'], ['Fix', 'skipped']],
    )
    assert.deepEqual(
      ended.nodes.map((n) => [n.id, n.status]),
      [['scan', 'done'], ['extra', 'skipped'], ['fix', 'skipped']],
    )
    assert.deepEqual(ended.nodes[1]!.stats, { model: 'opus' })
    assert.equal(ended.nodes[1]!.counts, undefined)

    const live = buildDiagram(input)
    assert.deepEqual(
      live.groups.map((g) => g.status),
      ['done', 'pending'],
    )
    assert.deepEqual(
      live.nodes.map((n) => n.status),
      ['done', 'pending', 'pending'],
    )
  })

  test('declared instances become one planned node each; inputs to/from a fan-out expand to all instances', () => {
    const d = buildDiagram({
      phases: [
        { title: 'Kit', status: 'done', agents: [{ label: 'kit', model: 'opus' }] },
        { title: 'Modules', status: 'running', agents: [{ label: 'mod', detail: 'one partition', inputs: ['kit'], instances: ['a', 'b', 'c'], effort: 'high' }] },
        { title: 'Check', status: 'pending', agents: [{ label: 'check', inputs: ['mod'] }] },
      ],
      runs: [run(1, 'kit', 'Kit'), run(2, 'mod:b', 'Modules', { status: 'running', duration_ms: null }), run(3, 'mod:a', 'Modules')],
    })
    assert.deepEqual(
      d.nodes.map((n) => [n.id, n.group, n.status, n.detail ?? null]),
      [
        ['kit', 'Kit', 'done', null],
        ['mod:a', 'Modules', 'done', 'one partition'],
        ['mod:b', 'Modules', 'running', 'one partition'],
        ['mod:c', 'Modules', 'pending', 'one partition'],
        ['check', 'Check', 'pending', null],
      ],
    )
    assert.deepEqual(d.nodes[3]!.stats, { effort: 'high' })
    assert.deepEqual(
      d.edges.filter((e) => e.kind === 'data').map((e) => `${e.from}>${e.to}`),
      ['kit>mod:a', 'kit>mod:b', 'kit>mod:c', 'mod:a>check', 'mod:b>check', 'mod:c>check'],
    )
    assert.equal(d.edges.some((e) => e.kind === 'barrier'), false)
  })

  test('runs with an instance label split a declared label without instances; the empty placeholder is dropped', () => {
    const d = buildDiagram({
      phases: [
        { title: 'Fix', status: 'running', agents: [{ label: 'fix', detail: 'fixes one file' }, { label: 'review', inputs: ['fix'] }] },
      ],
      runs: [run(1, 'fix:x.ts', 'Fix'), run(2, 'fix:y.ts', 'Fix', { status: 'failed' }), run(3, 'other:z', 'Fix')],
    })
    assert.deepEqual(
      d.nodes.map((n) => [n.id, n.status, n.detail ?? null]),
      [
        ['fix:x.ts', 'done', 'fixes one file'],
        ['fix:y.ts', 'failed', 'fixes one file'],
        ['review', 'pending', null],
        ['other:z', 'done', null],
      ],
    )
    assert.deepEqual(
      d.edges.map((e) => `${e.from}>${e.to}`),
      ['fix:x.ts>review', 'fix:y.ts>review'],
    )
    // an exactly declared label wins over the split
    const exact = buildDiagram({
      phases: [{ title: 'P', status: 'running', agents: [{ label: 'fix' }, { label: 'fix:special' }] }],
      runs: [run(1, 'fix:special', 'P'), run(2, 'fix', 'P')],
    })
    assert.deepEqual(exact.nodes.map((n) => [n.id, n.counts?.done]), [['fix', 1], ['fix:special', 1]])
  })

  test('items carry session_id; prompt and result only on the newest items, cut to the max length', () => {
    const total = DIAGRAM_MAX_DETAILED_ITEMS + 5
    const runs = Array.from({ length: total }, (_, i) =>
      run(i + 1, 'fan', null, {
        session_id: `s-${i + 1}`,
        prompt: `prompt ${i + 1}`,
        result: i === total - 1 ? 'x'.repeat(DIAGRAM_MAX_TEXT + 50) : `result ${i + 1}`,
        ...(i === total - 2 ? { status: 'failed' as const, error: 'boom' } : {}),
      }),
    )
    const items = buildDiagram({ phases: [], runs }).nodes[0]!.items!
    assert.equal(items.length, total)
    assert.ok(items.every((it, i) => it.session_id === `s-${i + 1}`))
    const detailed = items.filter((it) => it.prompt !== undefined)
    assert.equal(detailed.length, DIAGRAM_MAX_DETAILED_ITEMS)
    assert.equal(detailed[0]!.label, `#${total - DIAGRAM_MAX_DETAILED_ITEMS + 1}`)
    assert.equal(items[4]!.result, undefined)
    assert.equal(items[5]!.prompt, 'prompt 6')
    assert.equal(items[5]!.result, 'result 6')
    // a failed run has no result
    assert.equal(items.at(-2)!.result, undefined)
    const last = items.at(-1)!.result!
    assert.equal(last.length, DIAGRAM_MAX_TEXT)
    assert.ok(last.endsWith('…'))
  })
})
