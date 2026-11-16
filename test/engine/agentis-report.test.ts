import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AGENTIS_MAX_LOG_CHARS, AGENTIS_MAX_LOGS, createAgentisReporter, normalizeAgentisEndpoint } from '../../src/engine/agentis-report.ts'
import { runWorkflow } from '../../src/engine/engine.ts'
import type { ClaudeRunner, RunEvent } from '../../src/types.ts'
import { makeProject, makeRunner, scriptDeps } from './helpers.ts'

function fakeFetch(fail = false) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
    if (fail) return new Response('nope', { status: 500 })
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), { status: 200 })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

describe('agentis workflow reporter', () => {
  test('endpoint normalization', () => {
    assert.equal(normalizeAgentisEndpoint('https://a.local/'), 'https://a.local/api')
    assert.equal(normalizeAgentisEndpoint('https://a.local/api/'), 'https://a.local/api')
  })

  test('the run reports its phases, agents and final status as one workflow item', async () => {
    const p = makeProject()
    try {
      const { calls, fetchImpl } = fakeFetch()
      const agentis = { taskId: 'task-1', runId: 'run-1', parentSessionId: 'ses-main' }
      const deps = scriptDeps(
        async (api) => {
          api.phase('Scan')
          await api.agent('a', { label: 'scan' })
          api.phase('Fix')
          await api.agent('b', { label: 'fix' })
          return 'ok'
        },
        { agentisReporter: (target) => createAgentisReporter(target, { endpoint: 'https://a.local', token: 'tok', fetchImpl, minIntervalMs: 0 }) },
      )
      const summary = await runWorkflow({ workflow: p.script(), cwd: p.cwd, runner: makeRunner().runner, agentis }, deps)

      assert.ok(calls.length >= 3)
      for (const c of calls) {
        assert.equal(c.url, 'https://a.local/api')
        assert.equal(c.headers['X-Auth-Token'], 'tok')
        assert.equal(c.body.method, 'run.ultracode_event')
        assert.equal(c.body.params.run_id, 'run-1')
        assert.equal(c.body.params.session_id, 'ses-main')
        assert.equal(c.body.params.workflow_run_id, summary.runId)
      }
      assert.equal(calls[0]!.body.params.state.status, 'running')
      const last = calls.at(-1)!.body.params.state
      assert.equal(last.status, 'completed')
      assert.equal(last.ultracode_run_id, summary.runId)
      assert.deepEqual(last.agents, { started: 2, running: 0, done: 2, failed: 0, cached: 0 })
      assert.deepEqual(
        last.phases.map((ph: any) => [ph.title, ph.status, ph.agents]),
        [['Scan', 'done', 1], ['Fix', 'done', 1]],
      )
      assert.ok(last.ended_at)
      assert.deepEqual(
        last.diagram.nodes.map((n: any) => [n.id, n.group, n.status, n.items.length]),
        [['scan', 'Scan', 'done', 1], ['fix', 'Fix', 'done', 1]],
      )
      assert.deepEqual(last.diagram.edges, [{ from: 'Scan', to: 'Fix', kind: 'barrier' }])
      assert.equal(last.stop_reason, null)
      assert.equal(last.resume_command, null)
      assert.deepEqual(last.logs, [])
    } finally {
      p.cleanup()
    }
  })

  test('a failing Agentis does not break the run and is reported once', async () => {
    const p = makeProject()
    try {
      const { calls, fetchImpl } = fakeFetch(true)
      const errors: string[] = []
      const deps = scriptDeps(async (api) => api.agent('a'), {
        agentisReporter: (target) => createAgentisReporter(target, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0, onError: (m) => errors.push(m) }),
      })
      const summary = await runWorkflow({ workflow: p.script(), cwd: p.cwd, runner: makeRunner().runner, agentis: { taskId: 't', runId: 'r' } }, deps)
      assert.equal(summary.status, 'completed')
      assert.ok(calls.length >= 2)
      assert.equal(errors.length, 1)
      assert.equal(calls[0]!.body.params.session_id, null)
    } finally {
      p.cleanup()
    }
  })

  test('without an Agentis target nothing is reported', async () => {
    const p = makeProject()
    try {
      let created = 0
      const deps = scriptDeps(async (api) => api.agent('a'), { agentisReporter: () => (created++, null) })
      await runWorkflow({ workflow: p.script(), cwd: p.cwd, runner: makeRunner().runner, agentis: null }, deps)
      assert.equal(created, 0)
    } finally {
      p.cleanup()
    }
  })

  test('agent_tool sets the node activity, agent_done clears it', async () => {
    const { calls, fetchImpl } = fakeFetch()
    const r = createAgentisReporter({ taskId: 't', runId: 'r' }, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 })
    const ts = '2026-01-01T00:00:00.000Z'
    r.onEvent({ t: 'run_start', ts, runId: 'w1', name: 'w', description: '', args: null, cwd: '/', scriptPath: '/x', resumed: false, phases: [] })
    r.onEvent({ t: 'agent_start', ts, id: 1, label: 'scan', phase: null, workflowPath: [], promptPreview: '' })
    await r.flush()
    let node = calls.at(-1)!.body.params.state.diagram.nodes[0]
    assert.equal(node.status, 'running')
    assert.equal(node.started_at, ts)
    assert.equal(node.activity, undefined)

    r.onEvent({ t: 'agent_tool', ts, id: 1, tool: 'Read' })
    await r.flush()
    node = calls.at(-1)!.body.params.state.diagram.nodes[0]
    assert.equal(node.activity, 'Read')

    r.onEvent({ t: 'agent_done', ts, id: 1, ok: true, cached: false, durationMs: 5, usage: {} as any, costUsd: 0, toolCalls: 1 })
    await r.flush()
    node = calls.at(-1)!.body.params.state.diagram.nodes[0]
    assert.equal(node.status, 'done')
    assert.equal('activity' in node, false)
    assert.equal('started_at' in node, false)
  })

  test('a usage limit stop reports stop_reason and the resume command', async () => {
    const p = makeProject()
    try {
      const { calls, fetchImpl } = fakeFetch()
      const deps = scriptDeps(
        async (api) => {
          await api.agent('a', { label: 'scan' })
          return 'ok'
        },
        { agentisReporter: (target) => createAgentisReporter(target, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 }) },
      )
      const runner = makeRunner({ fail: () => 'limit reached', failKind: () => 'usage_limit' }).runner
      const summary = await runWorkflow({ workflow: p.script(), cwd: p.cwd, runner, agentis: { taskId: 't', runId: 'r' } }, deps)
      assert.equal(summary.usageLimitHit, true)
      for (const c of calls.slice(0, -1)) assert.equal(c.body.params.state.stop_reason, null)
      const last = calls.at(-1)!.body.params.state
      assert.equal(last.stop_reason, 'usage_limit')
      assert.equal(last.resume_command, `ultracode resume ${summary.runId}`)
      assert.ok(last.logs.some((l: any) => l.message.startsWith('Usage limit exhausted')))
    } finally {
      p.cleanup()
    }
  })

  test('reaching the agent limit reports stop_reason agent_limit', async () => {
    const p = makeProject()
    try {
      const { calls, fetchImpl } = fakeFetch()
      const deps = scriptDeps(
        async (api) => {
          await api.agent('a')
          await api.agent('b')
        },
        { agentisReporter: (target) => createAgentisReporter(target, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 }) },
      )
      const summary = await runWorkflow({ workflow: p.script(), cwd: p.cwd, runner: makeRunner().runner, maxAgents: 1, agentis: { taskId: 't', runId: 'r' } }, deps)
      assert.equal(summary.agentLimitExceeded, true)
      const last = calls.at(-1)!.body.params.state
      assert.equal(last.status, 'failed')
      assert.equal(last.stop_reason, 'agent_limit')
      assert.equal(last.resume_command, `ultracode resume ${summary.runId}`)
    } finally {
      p.cleanup()
    }
  })

  test('stop_reason: usage_limit wins over agent_limit; a failed run without a stop reason still gets resume_command', async () => {
    const ts = '2026-01-01T00:00:00.000Z'
    const totals = { agents: 0, cachedAgents: 0, failedAgents: 0, toolCalls: 0, usage: {} as any, costUsd: 0 }
    const finalState = async (end: Partial<Extract<RunEvent, { t: 'run_end' }>>) => {
      const { calls, fetchImpl } = fakeFetch()
      const r = createAgentisReporter({ taskId: 't', runId: 'r' }, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 })
      r.onEvent({ t: 'run_start', ts, runId: 'w1', name: 'w', description: '', args: null, cwd: '/', scriptPath: '/x', resumed: false, phases: [] })
      r.onEvent({ t: 'run_end', ts, status: 'completed', durationMs: 1, totals, ...end })
      await r.flush()
      return calls.at(-1)!.body.params.state
    }
    let s = await finalState({ status: 'failed', usageLimitHit: true, agentLimitExceeded: true })
    assert.deepEqual([s.stop_reason, s.resume_command], ['usage_limit', 'ultracode resume w1'])
    s = await finalState({ status: 'failed' })
    assert.deepEqual([s.stop_reason, s.resume_command], [null, 'ultracode resume w1'])
    s = await finalState({ status: 'aborted' })
    assert.deepEqual([s.stop_reason, s.resume_command], [null, 'ultracode resume w1'])
    s = await finalState({ status: 'completed' })
    assert.deepEqual([s.stop_reason, s.resume_command], [null, null])
  })

  test('logs keep the last 20 messages, oldest first, cut to 500 characters', async () => {
    const { calls, fetchImpl } = fakeFetch()
    const r = createAgentisReporter({ taskId: 't', runId: 'r' }, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 })
    const ts = '2026-01-01T00:00:00.000Z'
    r.onEvent({ t: 'run_start', ts, runId: 'w1', name: 'w', description: '', args: null, cwd: '/', scriptPath: '/x', resumed: false, phases: [] })
    await r.flush()
    assert.deepEqual(calls.at(-1)!.body.params.state.logs, [])
    for (let i = 1; i <= AGENTIS_MAX_LOGS + 5; i++) {
      r.onEvent({ t: 'log', ts: `t${i}`, message: i === AGENTIS_MAX_LOGS + 5 ? 'y'.repeat(AGENTIS_MAX_LOG_CHARS + 100) : `m${i}`, workflowPath: [] })
    }
    await r.flush()
    const logs = calls.at(-1)!.body.params.state.logs
    assert.equal(logs.length, AGENTIS_MAX_LOGS)
    assert.deepEqual(logs[0], { ts: 't6', message: 'm6' })
    assert.equal(logs.at(-2).message, `m${AGENTIS_MAX_LOGS + 4}`)
    assert.equal(logs.at(-1).message.length, AGENTIS_MAX_LOG_CHARS)
    assert.ok(logs.at(-1).message.endsWith('…'))
  })

  test('a log event is throttled (not sent immediately) and goes out with flush', async () => {
    const { calls, fetchImpl } = fakeFetch()
    const r = createAgentisReporter({ taskId: 't', runId: 'r' }, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 60_000 })
    const ts = '2026-01-01T00:00:00.000Z'
    r.onEvent({ t: 'run_start', ts, runId: 'w1', name: 'w', description: '', args: null, cwd: '/', scriptPath: '/x', resumed: false, phases: [] })
    await r.flush()
    assert.equal(calls.length, 1)
    r.onEvent({ t: 'log', ts, message: 'hello', workflowPath: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(calls.length, 1)
    await r.flush()
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1]!.body.params.state.logs, [{ ts, message: 'hello' }])
  })

  test('phases and nodes that never started are skipped only after the run ends', async () => {
    const { calls, fetchImpl } = fakeFetch()
    const r = createAgentisReporter({ taskId: 't', runId: 'r' }, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 })
    const ts = '2026-01-01T00:00:00.000Z'
    const phases = [
      { title: 'Scan', agents: [{ label: 'scan' }] },
      { title: 'Fix', agents: [{ label: 'fix' }] },
    ]
    r.onEvent({ t: 'run_start', ts, runId: 'w1', name: 'w', description: '', args: null, cwd: '/', scriptPath: '/x', resumed: false, phases })
    r.onEvent({ t: 'phase', ts, title: 'Scan', workflowPath: [] })
    r.onEvent({ t: 'agent_start', ts, id: 1, label: 'scan', phase: 'Scan', workflowPath: [], promptPreview: 'p' })
    r.onEvent({ t: 'agent_done', ts, id: 1, ok: true, cached: false, durationMs: 5, usage: {} as any, costUsd: 0, toolCalls: 1 })
    await r.flush()
    let s = calls.at(-1)!.body.params.state
    assert.deepEqual(s.phases.map((ph: any) => ph.status), ['running', 'pending'])
    assert.deepEqual(s.diagram.groups.map((g: any) => g.status), ['running', 'pending'])
    assert.deepEqual(s.diagram.nodes.map((n: any) => n.status), ['done', 'pending'])

    const totals = { agents: 1, cachedAgents: 0, failedAgents: 0, toolCalls: 1, usage: {} as any, costUsd: 0 }
    r.onEvent({ t: 'run_end', ts, status: 'completed', durationMs: 10, totals })
    await r.flush()
    s = calls.at(-1)!.body.params.state
    assert.deepEqual(s.phases.map((ph: any) => ph.status), ['done', 'skipped'])
    assert.deepEqual(s.diagram.groups.map((g: any) => g.status), ['done', 'skipped'])
    assert.deepEqual(s.diagram.nodes.map((n: any) => n.status), ['done', 'skipped'])
  })

  test('items get session_id while running (agent_event) and prompt/result from start/done', async () => {
    const { calls, fetchImpl } = fakeFetch()
    const r = createAgentisReporter({ taskId: 't', runId: 'r' }, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 })
    const ts = '2026-01-01T00:00:00.000Z'
    r.onEvent({ t: 'run_start', ts, runId: 'w1', name: 'w', description: '', args: null, cwd: '/', scriptPath: '/x', resumed: false, phases: [] })
    r.onEvent({ t: 'agent_start', ts, id: 1, label: 'scan', phase: null, workflowPath: [], promptPreview: 'Scan the repo' })
    r.onEvent({ t: 'agent_event', ts, id: 1, label: 'scan', attempt: 1, event: { type: 'text', text: 'hi' } })
    r.onEvent({ t: 'agent_event', ts, id: 1, label: 'scan', attempt: 1, event: { type: 'session', session_id: 'ses-live' } })
    await r.flush()
    let item = calls.at(-1)!.body.params.state.diagram.nodes[0].items[0]
    assert.equal(item.status, 'running')
    assert.equal(item.session_id, 'ses-live')
    assert.equal(item.prompt, 'Scan the repo')
    assert.equal(item.result, undefined)

    r.onEvent({ t: 'agent_done', ts, id: 1, ok: true, cached: false, durationMs: 5, usage: {} as any, costUsd: 0, toolCalls: 1, sessionId: 'ses-final', resultPreview: 'found 3' })
    await r.flush()
    item = calls.at(-1)!.body.params.state.diagram.nodes[0].items[0]
    assert.deepEqual([item.status, item.session_id, item.prompt, item.result], ['done', 'ses-final', 'Scan the repo', 'found 3'])
  })

  test('the engine passes the live session, session id, result preview and cached session to the reporter', async () => {
    const p = makeProject()
    try {
      const seen: RunEvent[] = []
      const states: any[] = []
      const factory = (target: any) => {
        const { calls, fetchImpl } = fakeFetch()
        const inner = createAgentisReporter(target, { endpoint: 'https://a.local', fetchImpl, minIntervalMs: 0 })
        return {
          onEvent: (e: RunEvent) => {
            seen.push(e)
            inner.onEvent(e)
          },
          flush: async () => {
            await inner.flush()
            states.push(calls.at(-1)!.body.params.state)
          },
        }
      }
      const stub = makeRunner()
      const runner: ClaudeRunner = (req) => {
        req.onProgress?.({ kind: 'event', attempt: 1, event: { type: 'session', session_id: 'live-1' } })
        return stub.runner(req)
      }
      const body = async (api: any) => {
        await api.agent('a', { label: 'scan' })
        await api.agent('b', { label: 'json', schema: { type: 'object' } })
      }
      const file = p.script()
      const s1 = await runWorkflow({ workflow: file, cwd: p.cwd, runner, agentis: { taskId: 't', runId: 'r' } }, scriptDeps(body, { agentisReporter: factory }))
      assert.ok(seen.some((e) => e.t === 'agent_event' && e.event.session_id === 'live-1'))
      let nodes = states.at(-1).diagram.nodes
      assert.deepEqual(
        nodes.map((n: any) => [n.id, n.items[0].session_id, n.items[0].prompt, n.items[0].result]),
        [
          ['scan', 'sess-1', 'a', 'out:a'],
          ['json', 'sess-2', 'b', '{"value":"b"}'],
        ],
      )

      await runWorkflow({ workflow: file, cwd: p.cwd, runner: makeRunner().runner, resumeRunId: s1.runId, agentis: { taskId: 't', runId: 'r' } }, scriptDeps(body, { agentisReporter: factory }))
      nodes = states.at(-1).diagram.nodes
      assert.deepEqual(
        nodes.map((n: any) => [n.items[0].session_id, n.items[0].result, n.stats.cached]),
        [
          ['sess-1', 'out:a', true],
          ['sess-2', '{"value":"b"}', true],
        ],
      )
    } finally {
      p.cleanup()
    }
  })
})
