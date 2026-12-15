import { describe, expect, it } from 'vitest'
import { NIU_PATH } from '../src/niubash.ts'
import { createBashTool, parseBashArgs } from '../src/tool.ts'
import type {
  ContextLike, JobHooksLike, JobRegistryLike, JobSpecLike, JobViewLike, SandboxMode,
  SubprocessHandle, SubprocessOutcome, SubprocessOutputReader, SubprocessServiceLike, SubprocessSpawnSpec, ToolExecutionLike,
} from '../src/types.ts'

const work = process.cwd()
type Tool = ReturnType<typeof createBashTool>

interface SubOptions { stdout?: string; stderr?: string; hang?: boolean; exit?: SubprocessOutcome; lossy?: boolean; spill?: string }

function fakeSubprocess(options: SubOptions = {}) {
  const calls: SubprocessSpawnSpec[] = []
  const service: SubprocessServiceLike = {
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      calls.push(spec)
      let resolve!: (outcome: SubprocessOutcome) => void
      const done = new Promise<SubprocessOutcome>(r => { resolve = r })
      let settled = false
      const outcome: SubprocessOutcome = options.exit ?? (options.hang ? { exitCode: null, signal: 'SIGTERM' } : { exitCode: 0, signal: null })
      const finish = (value: SubprocessOutcome): void => { if (!settled) { settled = true; resolve(value) } }
      const reader = (text: string, extra?: { lossy?: boolean; spillPath?: string }): SubprocessOutputReader => ({
        readFrom(from) {
          if (from >= text.length) return { text: '', nextOffset: text.length, lossy: false }
          return { text: text.slice(from), nextOffset: text.length, lossy: extra?.lossy === true, ...(extra?.spillPath !== undefined ? { spillPath: extra.spillPath } : {}) }
        },
      })
      const handle: SubprocessHandle = {
        collected: { stdout: reader(options.stdout ?? '', { lossy: options.lossy, spillPath: options.spill }), stderr: reader(options.stderr ?? '') },
        done,
        terminate() { finish(outcome) },
      }
      if (!options.hang) queueMicrotask(() => finish(outcome))
      spec.signal?.addEventListener('abort', () => finish(outcome))
      return handle
    },
  }
  return { calls, service }
}

function fakeJobs(mode: 'settle' | 'promote' = 'settle') {
  const starts: JobSpecLike[] = []
  const removed: string[] = []
  let hooks: JobHooksLike | undefined
  const view = (id: string, status: JobViewLike['status'], detail?: string): JobViewLike => ({ id, status, ...(detail !== undefined ? { detail } : {}), output: { spillPaths: [] } })
  const registry: JobRegistryLike = {
    start(spec) { starts.push(spec); hooks = spec.run({ id: 'bash-job' }); return 'bash-job' },
    async wait(id) {
      if (mode === 'promote') { await new Promise(r => setTimeout(r, 5)); return view(id, 'running') }
      const out = await hooks!.done
      return view(id, out.status === 'failed' ? 'failed' : out.status === 'killed' ? 'killed' : 'completed', out.detail)
    },
    read(id) { return { chunks: [{ text: 'partial\n', channel: 'stdout' }], lossy: false, job: view(id, 'running') } },
    kill() { return 'requested' },
    remove(id) { removed.push(id) },
  }
  return { registry, starts, removed }
}

function makeHost(services: Record<string, unknown>): ContextLike {
  const all = {
    workingDirectory: { ensure: async () => work },
    shellEnv: { collect: () => ({ DSH_HOME: 'C:\\dsh-home' }) },
    ...services,
  }
  return { get: (service: string) => all[service as keyof typeof all], logger: { warn() {} } }
}

function execution(signal = new AbortController().signal): ToolExecutionLike {
  return {
    agent: { id: 'agent-1', session: { id: 'session-1', header: { cwd: work } }, ctx: { get: () => undefined } },
    callId: 'call-1', rootCallId: 'root-1', signal,
  }
}

function policy(mode: SandboxMode = 'workspace-write') {
  return { resolve: () => ({ mode, workspaceRoot: work }) }
}

async function run(tool: Tool, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  return tool.execute(args, execution(signal))
}

describe('parseBashArgs', () => {
  it('parses valid arguments and rejects malformed ones at the boundary', () => {
    expect(parseBashArgs({ description: 'say hi', command: 'echo hi', timeoutMs: 1000, workdir: 'sub', run_in_background: true, sandbox_permissions: 'danger-full-access', justification: 'write' }))
      .toMatchObject({ description: 'say hi', command: 'echo hi', timeoutMs: 1000, workdir: 'sub', run_in_background: true, sandbox_permissions: 'danger-full-access', justification: 'write' })
    expect(() => parseBashArgs({})).toThrow(/missing required property "description"; missing required property "command"/)
    expect(() => parseBashArgs({ description: 'x', command: 1 })).toThrow(/"command" must be a string/)
    expect(() => parseBashArgs({ description: 'x', command: 'y', timeoutMs: 'fast' })).toThrow(/"timeoutMs" must be a number/)
    expect(() => parseBashArgs({ description: 'x', command: 'y', run_in_background: 'yes' })).toThrow(/"run_in_background" must be a boolean/)
    expect(() => parseBashArgs({ description: 'x', command: 'y', sandbox_permissions: 'read-only' })).toThrow(/must be one of/)
    expect(() => parseBashArgs({ description: ' ', command: 'echo' })).toThrow(/invalid description/)
    expect(() => parseBashArgs({ description: 'x', command: ' ' })).toThrow(/invalid command/)
    expect(() => parseBashArgs({ description: 'x', command: 'echo', timeoutMs: 0 })).toThrow(/invalid timeoutMs/)
  })
})

describe('bash tool execution', () => {
  it('confines workspace-write commands and runs the bundled niu.exe', async () => {
    const sub = fakeSubprocess({ stdout: 'hi\n' })
    const confined: { argv: readonly string[]; policy: unknown }[] = []
    const host = makeHost({
      subprocess: sub.service,
      sandboxPolicy: policy('workspace-write'),
      sandbox: { async confine(argv: readonly string[], p: unknown) { confined.push({ argv, policy: p }); return { argv: ['RUNNER.exe', '--', ...argv] } } },
    })
    const tool = createBashTool(host)
    const value = await run(tool, { description: 'say hi', command: 'echo hi' })
    expect(value).toMatchObject({ kind: 'foreground', cwd: work, exitCode: 0, signal: null, sandbox: { mode: 'workspace-write', denied: false }, stdout: { text: 'hi\n', truncated: false } })
    expect(confined).toEqual([{ argv: [NIU_PATH, '-c', 'echo hi'], policy: { mode: 'workspace-write', workspaceRoot: work } }])
    expect(sub.calls[0]?.argv).toEqual(['RUNNER.exe', '--', NIU_PATH, '-c', 'echo hi'])
    expect(sub.calls[0]?.cwd).toBe(work)
    expect(sub.calls[0]?.env).toMatchObject({ DSH_HOME: 'C:\\dsh-home', BASH_ENV: undefined })
    expect(tool.output.render({}, value)[0]?.text).toBe('hi\n')
    expect(tool.output.presentationMeta?.({}, value)).toEqual({ cwd: work })
  })

  it.each([['danger-full-access', false], ['read-only', true]] as const)('%s confines=%s', async (mode, confines) => {
    const sub = fakeSubprocess({ stdout: 'ok\n' })
    let confined = 0
    const host = makeHost({
      subprocess: sub.service,
      sandboxPolicy: policy(mode),
      sandbox: { async confine(argv: readonly string[]) { confined += 1; return { argv: ['RUNNER', ...argv] } } },
    })
    const value = await run(createBashTool(host), { description: 'run', command: 'echo ok' })
    expect(value.sandbox.mode).toBe(mode)
    expect(confined).toBe(confines ? 1 : 0)
    expect(sub.calls[0]?.argv[0]).toBe(confines ? 'RUNNER' : NIU_PATH)
  })

  it('fails closed when the sandbox service is missing', async () => {
    const sub = fakeSubprocess()
    const host = makeHost({ subprocess: sub.service, sandboxPolicy: policy('workspace-write') })
    await expect(run(createBashTool(host), { description: 'run', command: 'echo hi' })).rejects.toThrow(/refusing to run unconfined/)
    expect(sub.calls).toHaveLength(0)
  })

  it('escalates through approval and then runs unconfined', async () => {
    const sub = fakeSubprocess({ stdout: 'escalated\n' })
    const approvals: Record<string, unknown>[] = []
    let confined = false
    const host = makeHost({
      subprocess: sub.service,
      sandboxPolicy: policy('workspace-write'),
      sandbox: { async confine(argv: readonly string[]) { confined = true; return { argv } } },
      approval: { async request(request: Record<string, unknown>) { approvals.push(request); return 'allowed-once' } },
    })
    const value = await run(createBashTool(host), {
      description: 'install', command: 'npm install', sandbox_permissions: 'danger-full-access', justification: 'needs to write node_modules',
    })
    expect(value.sandbox.mode).toBe('danger-full-access')
    expect(confined).toBe(false)
    expect(sub.calls[0]?.argv).toEqual([NIU_PATH, '-c', 'npm install'])
    expect(approvals[0]).toMatchObject({
      toolName: 'bash',
      reason: 'escalate sandbox to danger-full-access: needs to write node_modules',
      displayReason: { zh: '允许本次操作使用 danger-full-access 权限：needs to write node_modules' },
    })
  })

  it('fails closed on rejection and invalid escalation arguments', async () => {
    const sub = fakeSubprocess()
    const host = makeHost({
      subprocess: sub.service,
      sandboxPolicy: policy('workspace-write'),
      sandbox: { async confine(argv: readonly string[]) { return { argv } } },
      approval: { async request() { return 'rejected' } },
    })
    const tool = createBashTool(host)
    await expect(run(tool, { description: 'install', command: 'npm install', sandbox_permissions: 'danger-full-access', justification: 'write' }))
      .rejects.toMatchObject({ name: 'SandboxEscalationError', code: 'SANDBOX_ESCALATION_REJECTED' })
    await expect(run(tool, { description: 'x', command: 'y', sandbox_permissions: 'danger-full-access' })).rejects.toThrow(/requires a justification/)
    await expect(run(tool, { description: 'x', command: 'y', justification: 'please' })).rejects.toThrow(/only valid together with sandbox_permissions/)
    expect(sub.calls).toHaveLength(0)
  })

  it('renders stderr, truncation, and exit code markers', async () => {
    const sub = fakeSubprocess({ stdout: 'out\n', stderr: 'err\n', exit: { exitCode: 2, signal: null }, lossy: true, spill: 'C:\\spill.txt' })
    const tool = createBashTool(makeHost({ subprocess: sub.service, sandboxPolicy: policy('danger-full-access') }))
    const value = await run(tool, { description: 'fail', command: 'bad' })
    expect(value.stdout).toMatchObject({ truncated: true, spillPath: 'C:\\spill.txt' })
    expect(tool.output.render({}, value)[0]?.text).toBe('out\n\n[output truncated; full output: C:\\spill.txt]\n[stderr]\nerr\n[exit code: 2]')
  })

  it('times out and kills a foreground call when jobs are absent', async () => {
    const sub = fakeSubprocess({ hang: true })
    const tool = createBashTool(makeHost({ subprocess: sub.service, sandboxPolicy: policy('danger-full-access') }))
    const value = await run(tool, { description: 'wait', command: 'sleep 10', timeoutMs: 20 })
    expect(value).toMatchObject({ timedOut: true, aborted: false, exitCode: null, signal: 'SIGTERM' })
    expect(tool.output.render({}, value)[0]?.text).toContain('[timed out after 20ms]')
    expect(tool.output.render({}, value)[0]?.text).toContain('[killed by signal: SIGTERM]')
  })

  it('rejects an aborted call with AbortError', async () => {
    const sub = fakeSubprocess({ stdout: 'never\n' })
    const tool = createBashTool(makeHost({ subprocess: sub.service, sandboxPolicy: policy('danger-full-access') }))
    const controller = new AbortController()
    controller.abort()
    await expect(run(tool, { description: 'abort', command: 'echo never' }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(sub.calls).toHaveLength(0)
  })
})

describe('background jobs', () => {
  it('starts a background job and returns its id immediately', async () => {
    const sub = fakeSubprocess({ hang: true })
    const jobs = fakeJobs()
    const value = await run(createBashTool(makeHost({ subprocess: sub.service, sandboxPolicy: policy('danger-full-access'), jobs: jobs.registry })), { description: 'wait', command: 'sleep 10', run_in_background: true })
    expect(value).toEqual({ kind: 'background', jobId: 'bash-job', cwd: work })
    expect(jobs.starts[0]).toMatchObject({ owner: 'agent-1', toolCall: { callId: 'call-1', rootCallId: 'root-1' } })
    expect(jobs.starts[0]?.output).toHaveLength(2)
  })

  it('requires a job registry for background calls', async () => {
    const sub = fakeSubprocess()
    const tool = createBashTool(makeHost({ subprocess: sub.service, sandboxPolicy: policy('danger-full-access') }))
    await expect(run(tool, { description: 'wait', command: 'sleep 10', run_in_background: true }))
      .rejects.toMatchObject({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
  })

  it('settles a foreground call through the job registry', async () => {
    const sub = fakeSubprocess({ stdout: 'settled\n' })
    const jobs = fakeJobs('settle')
    const value = await run(createBashTool(makeHost({ subprocess: sub.service, sandboxPolicy: policy('danger-full-access'), jobs: jobs.registry })), { description: 'settle', command: 'echo settled' })
    expect(value).toMatchObject({ kind: 'foreground', stdout: { text: 'settled\n' } })
    expect(jobs.removed).toEqual(['bash-job'])
  })

  it('promotes a timed-out foreground call to a background job', async () => {
    const sub = fakeSubprocess({ hang: true })
    const jobs = fakeJobs('promote')
    const tool = createBashTool(makeHost({ subprocess: sub.service, sandboxPolicy: policy('danger-full-access'), jobs: jobs.registry }))
    const value = await run(tool, { description: 'wait', command: 'sleep 10', timeoutMs: 50 })
    expect(value).toMatchObject({ kind: 'promoted', jobId: 'bash-job', timeoutMs: 50, output: 'partial\n' })
    expect(tool.output.render({}, value)[0]?.text).toBe('partial\n[still running after 50ms; moved to background job bash-job]')
  })
})

describe('presentation', () => {
  it('builds call and result cards', () => {
    const tool = createBashTool(makeHost({}))
    expect(tool.presentCall?.({ command: 'echo hi', description: 'say hi', workdir: 'C:\\work' }))
      .toEqual({ card: 'terminal', title: 'echo hi', description: 'say hi', cwd: 'C:\\work' })
    expect(tool.presentCall?.({ command: 'sleep 5', description: 'wait', run_in_background: true })).toMatchObject({ card: 'generic', title: 'sleep 5' })
    expect(tool.presentResult?.({ command: 'bad', description: 'fail' }, { content: [{ type: 'text', text: 'hi\n[exit code: 2]' }], value: { kind: 'foreground' } }))
      .toEqual({ card: 'terminal', output: 'hi', exitCode: 2 })
    expect(tool.presentResult?.({ command: 'wait', description: 'wait' }, { content: [{ type: 'text', text: 'partial\n[still running after 1000ms; moved to background job bash-1]' }] }))
      .toMatchObject({ card: 'generic' })
    expect(tool.presentResult?.({ command: 'echo', description: 'ok' }, { content: [{ type: 'text', text: '(no output)\n[exit code: null]' }] }))
      .toEqual({ card: 'terminal', output: '(no output)' })
  })
})
