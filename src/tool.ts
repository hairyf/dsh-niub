import { abortedError, argsError, contextError, escalationError, messageOf } from './errors.ts'
import { createExecution, processJob, processOutcome, processSources, type BashExecution, type ProcessJobHooks } from './executor.ts'
import { composeEnv, ensureVendoredCommands, EXEC_DEFAULTS, NIU_PATH, resolveWorkdir } from './niubash.ts'
import { parseExitStatus, renderPromoted, renderResult, ringDelta, type BashValue, type ForegroundValue, type PromotedValue } from './render.ts'
import type { ApprovalServiceLike, ContextLike, JobRegistryLike, SandboxMode, SandboxPolicy, SandboxPolicyServiceLike, SandboxServiceLike, ShellEnvServiceLike, SubprocessServiceLike, ToolDefinitionLike, ToolExecutionLike, ToolResultLike, ToolView, WorkingDirectoryServiceLike } from './types.ts'

export const TOOL_NAME = 'bash'
export const TOOL_BASH_GUIDANCE = 'Check the [exit code: N] marker on every bash result; investigate failures before moving on.'
const BACKGROUND_UNAVAILABLE = 'background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs'
const MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']
const TARGETS: readonly SandboxMode[] = ['workspace-write', 'danger-full-access']
const WIDER: Record<SandboxMode, readonly SandboxMode[]> = {
  'read-only': TARGETS,
  'workspace-write': ['danger-full-access'],
  'danger-full-access': [],
}
const STR_FIELDS = ['description', 'command', 'workdir', 'justification', 'sandbox_permissions'] as const
const REQUIRED_FIELDS = ['description', 'command'] as const

interface BashArgs {
  description: string
  command: string
  timeoutMs?: number
  workdir?: string
  run_in_background?: boolean
  sandbox_permissions?: SandboxMode
  justification?: string
}
interface StartedJob {
  readonly id: string
  process(): BashExecution | undefined
  stopped(): string | undefined
  failure(): { error: unknown } | undefined
}

function read<T>(ctx: ContextLike | undefined, name: string): T | undefined {
  try {
    const value = ctx?.get(name)
    return value === undefined || value === null ? undefined : value as T
  }
  catch {
    return undefined
  }
}

export function parseBashArgs(raw: unknown): BashArgs {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw argsError(['arguments must be an object'])
  const r = raw as Record<string, unknown>
  const bad: string[] = []
  for (const key of REQUIRED_FIELDS)
    if (r[key] === undefined) bad.push(`missing required property "${key}"`)
  for (const key of STR_FIELDS) {
    if (r[key] !== undefined && typeof r[key] !== 'string')
      bad.push(`"${key}" must be a string`)
  }
  if (r.timeoutMs !== undefined && typeof r.timeoutMs !== 'number')
    bad.push('"timeoutMs" must be a number')
  if (r.run_in_background !== undefined && typeof r.run_in_background !== 'boolean')
    bad.push('"run_in_background" must be a boolean')
  if (typeof r.sandbox_permissions === 'string' && !(TARGETS as readonly string[]).includes(r.sandbox_permissions))
    bad.push(`"sandbox_permissions" must be one of ${JSON.stringify(TARGETS)}`)
  if (bad.length > 0) throw argsError(bad)
  const description = r.description as string
  const command = r.command as string
  if (!description.trim()) throw argsError(['invalid description: expected a non-empty string'])
  if (!command.trim()) throw argsError(['invalid command: expected a non-empty string'])
  const timeoutMs = r.timeoutMs as number | undefined
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
    throw argsError([`invalid timeoutMs: expected a positive number, got ${JSON.stringify(timeoutMs)}`])
  return {
    description,
    command,
    timeoutMs,
    workdir: r.workdir as string | undefined,
    run_in_background: r.run_in_background as boolean | undefined,
    sandbox_permissions: r.sandbox_permissions as SandboxMode | undefined,
    justification: r.justification as string | undefined,
  }
}

function validateEscalation(args: BashArgs, mode: SandboxMode): void {
  if (args.sandbox_permissions === mode)
    return
  const sandbox = args.sandbox_permissions
  const raw = args.justification
  const justification = sandbox === undefined && raw?.trim() === '' ? undefined : raw
  if (sandbox !== undefined && justification === undefined)
    throw escalationError('invalid escalation: sandbox_permissions requires a justification', 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
  if (justification !== undefined && sandbox === undefined)
    throw escalationError('invalid escalation: justification is only valid together with sandbox_permissions', 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
  if (justification !== undefined && !justification.trim())
    throw escalationError('invalid justification: expected a non-empty sentence', 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
}

function displayReason(mode: string, justification: string) {
  const v = (text: string): string => text.replaceAll('{m}', mode).replaceAll('{j}', justification)
  return {
    en: v('Allow this operation with {m} permissions: {j}'), zh: v('允许本次操作使用 {m} 权限：{j}'),
    ja: v('{m} 権限でこの操作を許可します：{j}'), es: v('Permitir esta operación con permisos {m}: {j}'),
    fr: v('Autoriser cette opération avec les permissions {m} : {j}'), de: v('Diesen Vorgang mit {m}-Berechtigungen zulassen: {j}'),
    ru: v('Разрешить эту операцию с правами {m}: {j}'), pt: v('Permitir esta operação com permissões {m}: {j}'),
  }
}

async function approveEscalation(args: BashArgs, exec: ToolExecutionLike, host: ContextLike, effective: SandboxMode): Promise<SandboxMode> {
  const mode = args.sandbox_permissions as SandboxMode
  if (mode === effective)
    return effective
  if (!WIDER[effective].includes(mode))
    throw escalationError(`sandbox escalation to "${mode}" is not strictly wider than this call's current "${effective}" mode`, 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
  const approval = read<ApprovalServiceLike>(host, 'approval')
  if (approval === undefined || typeof approval.request !== 'function')
    throw escalationError(`sandbox escalation to "${mode}" requires approval, but no approval service is composed`, 'SANDBOX_ESCALATION_UNAVAILABLE')
  if (exec.agent === undefined)
    throw escalationError(`sandbox escalation to "${mode}" requires approval, but the call has no agent to route it through`, 'SANDBOX_ESCALATION_UNAVAILABLE')
  const justification = args.justification ?? ''
  const outcome = await approval.request({
    agent: exec.agent, toolName: TOOL_NAME, callId: exec.callId, signal: exec.signal,
    reason: `escalate sandbox to ${mode}: ${justification}`, displayReason: displayReason(mode, justification),
  })
  if (outcome === 'allowed-once')
    return mode
  if (outcome === 'rejected')
    throw escalationError(`the user rejected escalating this command to "${mode}"; it stays denied, so stop and explain instead of working around it`, 'SANDBOX_ESCALATION_REJECTED')
  if (outcome === 'cancelled') {
    exec.signal.throwIfAborted()
    throw escalationError(`approval for escalating to "${mode}" was cancelled`, 'SANDBOX_ESCALATION_CANCELLED')
  }
  if (outcome === 'unavailable')
    throw escalationError(`sandbox escalation to "${mode}" requires approval, but no approval channel is available`, 'SANDBOX_ESCALATION_UNAVAILABLE')
  throw new Error(`unknown approval outcome: ${String(outcome)}`)
}

function bashDescription(): string {
  return 'Execute a bash command (`bash -c`) through Niubash on Windows and return its stdout/stderr. Each call runs in a fresh shell; pass `workdir` instead of using `cd`. '
    + 'Use POSIX paths (`/c/...`, `/d/...`) and `$VAR`; do not use PowerShell syntax or backslash paths. Managed `$DSH_*` variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. '
    + 'Provide `description` before `command` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. An unset variable expands to an empty string, so guard variables in such paths with `${VAR:?}`. '
    + 'Bash runs inside the DSH file sandbox for the session mode: under read-only and workspace-write it cannot write outside the workspace, and a blocked write appears as a non-zero exit or stderr error. '
    + 'If the session mode blocks a command, retry once with `sandbox_permissions` (the narrowest wider mode) plus a one-sentence `justification`; the user is asked for approval.'
}

function bashParameters(): Record<string, unknown> {
  return {
    type: 'object',
    required: ['description', 'command'],
    properties: {
      description: { type: 'string', description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI). Examples: "ls" → "List files in current directory"; "git status" → "Show working tree status"; "npm install" → "Install package dependencies".' },
      command: { type: 'string', description: 'The bash command to execute.' },
      timeoutMs: { type: 'number', description: 'Timeout in milliseconds. The executor applies its configured default and cap; on expiry the command moves to the background as a job instead of being killed.' },
      workdir: { type: 'string', description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.' },
      run_in_background: { type: 'boolean', description: 'Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.' },
      sandbox_permissions: { type: 'string', enum: [...TARGETS], description: 'The narrowest wider sandbox mode for a one-shot retry of the exact command the sandbox just denied; the retry asks the user for approval.' },
      justification: { type: 'string', description: 'Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user’s current request.' },
    },
  }
}

const STREAM_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['text', 'truncated'],
  properties: { text: { type: 'string' }, truncated: { type: 'boolean' }, spillPath: { type: 'string' } },
}
const SANDBOX_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['mode', 'denied'],
  properties: { mode: { type: 'string' }, denied: { type: 'boolean' }, enforcement: { type: 'string' }, runnerFailed: { type: 'boolean' } },
}
const branch = (required: string[], properties: Record<string, unknown>): Record<string, unknown> =>
  ({ type: 'object', additionalProperties: false, required, properties })

function outputSchema(): Record<string, unknown> {
  return {
    oneOf: [
      branch(['kind', 'jobId', 'cwd'], { kind: { type: 'string', const: 'background' }, jobId: { type: 'string' }, cwd: { type: 'string' } }),
      branch(['kind', 'cwd', 'jobId', 'timeoutMs', 'output'], { kind: { type: 'string', const: 'promoted' }, cwd: { type: 'string' }, jobId: { type: 'string' }, timeoutMs: { type: 'number' }, output: { type: 'string' } }),
      branch(['kind', 'cwd', 'exitCode', 'signal', 'timedOut', 'aborted', 'timeoutMs', 'stdout', 'stderr'], {
        kind: { type: 'string', const: 'foreground' }, cwd: { type: 'string' }, exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
        signal: { oneOf: [{ type: 'string' }, { type: 'null' }] }, timedOut: { type: 'boolean' }, aborted: { type: 'boolean' },
        stopped: { type: 'string' }, timeoutMs: { type: 'number' }, stdout: STREAM_SCHEMA, stderr: STREAM_SCHEMA, sandbox: SANDBOX_SCHEMA,
      }),
    ],
  }
}

function presentCall(rawArgs: unknown): ToolView {
  const record = typeof rawArgs === 'object' && rawArgs !== null ? rawArgs as Record<string, unknown> : {}
  const command = typeof record.command === 'string' ? record.command : ''
  const description = typeof record.description === 'string' ? record.description : ''
  return record.run_in_background === true
    ? { card: 'generic', title: command, kind: 'execute', rawInput: command, content: [{ type: 'text', text: description }] }
    : { card: 'terminal', title: command, description, ...(typeof record.workdir === 'string' ? { cwd: record.workdir } : {}) }
}

function presentResult(rawArgs: unknown, result: ToolResultLike): ToolView | undefined {
  const block = result.content.length === 1 ? result.content[0] : undefined
  if (block === undefined || block.type !== 'text')
    return undefined
  const raw = block.text, kind = (result.value as { kind?: unknown } | undefined)?.kind
  const record = typeof rawArgs === 'object' && rawArgs !== null ? rawArgs as Record<string, unknown> : {}
  if (record.run_in_background === true || kind === 'background' || kind === 'promoted' || result.isError === true
    || /^started background job [^\n]+(?:\n|$)/.test(raw) || /(?:^|\n)\[still running after \d+ms; moved to background job [^\]\n]+\]/.test(raw))
    return { card: 'generic', content: [{ type: 'text', text: `\`\`\`console\n${raw.replace(/\n+$/, '')}\n\`\`\`` }] }
  const { body, ...exit } = parseExitStatus(raw)
  return { card: 'terminal', output: body, ...exit }
}

export function createBashTool(host: ContextLike): ToolDefinitionLike {
  const resolvePolicy = (exec: ToolExecutionLike): SandboxPolicy => {
    const service = read<SandboxPolicyServiceLike>(host, 'sandboxPolicy')
    const policy = typeof service?.resolve === 'function' ? service.resolve(exec.agent ? { session: exec.agent.session } : {}) : undefined
    if (policy === undefined || policy === null || !MODES.includes(policy.mode) || typeof policy.workspaceRoot !== 'string' || !policy.workspaceRoot)
      throw new Error('sandbox policy is unavailable or invalid; refusing to run bash without a known session mode (read-only / workspace-write / danger-full-access)')
    return policy
  }
  const resolveCwd = async (exec: ToolExecutionLike): Promise<string> => {
    const wd = read<WorkingDirectoryServiceLike>(host, 'workingDirectory')
    let cwd: string | undefined
    if (exec.agent !== undefined && typeof wd?.ensure === 'function') {
      try {
        cwd = await wd.ensure(exec.agent, exec.signal)
      }
      catch (error) {
        if (exec.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
          throw abortedError()
        throw error
      }
    }
    return cwd ?? exec.agent?.session.header?.cwd ?? process.cwd()
  }
  const launch = async (policy: SandboxPolicy, args: BashArgs, env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number, onExpiry: 'kill' | 'none', signal: AbortSignal | undefined): Promise<BashExecution> => {
    let argvOverride: readonly string[] | undefined
    if (policy.mode !== 'danger-full-access') {
      const sandbox = read<SandboxServiceLike>(host, 'sandbox')
      if (typeof sandbox?.confine !== 'function')
        throw new Error(`bash cannot run under ${policy.mode}: ctx.sandbox.confine is unavailable; refusing to run unconfined`)
      try {
        const confined = await sandbox.confine([NIU_PATH, '-c', args.command], policy, signal)
        if (!Array.isArray(confined?.argv))
          throw new Error('sandbox confinement returned an invalid argv')
        argvOverride = confined.argv
      }
      catch (error) {
        if (signal?.aborted)
          throw abortedError()
        throw error
      }
    }
    const subprocess = read<SubprocessServiceLike>(host, 'subprocess')
    if (typeof subprocess?.spawn !== 'function')
      throw new Error('bash cannot run: ctx.subprocess.spawn is unavailable')
    return createExecution(subprocess, NIU_PATH, { command: args.command, cwd, env, onExpiry, timeoutMs, signal, ...(argvOverride !== undefined ? { argvOverride } : {}) })
  }
  const startJob = (registry: JobRegistryLike, args: BashArgs, exec: ToolExecutionLike, env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number, policy: SandboxPolicy): StartedJob => {
    let execution: BashExecution | undefined, stopped: string | undefined, hooks: ProcessJobHooks | undefined
    const owner = exec.agent?.id
    const id = registry.start({
      kind: 'bash', label: args.command, ...(owner !== undefined ? { owner } : {}),
      toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      output: processSources(() => execution),
      run: () => {
        const job = processJob(async (signal) => {
          execution = await launch(policy, args, env, cwd, timeoutMs, 'none', signal)
          return execution
        }, processOutcome)
        hooks = job
        return {
          done: job.done,
          cancel: (reason) => { if (reason !== undefined) stopped = reason; job.cancel(reason) },
        }
      },
    })
    return { id, process: () => execution, stopped: () => stopped, failure: () => hooks?.failure() }
  }
  const stopJob = async (registry: JobRegistryLike, id: string, owner: string | undefined, reason: string): Promise<void> => {
    try { registry.kill(id, owner, reason) } catch {}
    try {
      const view = await registry.wait(id, 10_000, owner)
      if (view.status !== 'running' && view.status !== 'stopping')
        try { registry.remove(id, owner) } catch {}
    }
    catch {}
  }
  const waitOnJob = async (registry: JobRegistryLike, attached: StartedJob, exec: ToolExecutionLike, timeoutMs: number, cwd: string, policy: SandboxPolicy): Promise<BashValue> => {
    const owner = exec.agent?.id
    let view
    try {
      view = await registry.wait(attached.id, timeoutMs, owner, exec.signal)
    }
    catch (error) {
      await stopJob(registry, attached.id, owner, 'tool call aborted')
      if (exec.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw abortedError()
      throw error instanceof Error ? error : new Error(String(error))
    }
    if (view.status === 'running' || view.status === 'stopping') {
      if (attached.process() === undefined) {
        await stopJob(registry, attached.id, owner, 'timed out during preparation')
        return {
          kind: 'foreground', cwd, exitCode: null, signal: null, timedOut: true, aborted: false, timeoutMs,
          stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false }, sandbox: { mode: policy.mode, denied: false },
        }
      }
      const read = registry.read(attached.id, owner), output = ringDelta(read.chunks), spill = read.job.output.spillPaths ?? []
      const loss = read.lossy ? `[some output was dropped from memory; full output: ${spill.length > 0 ? spill.join(', ') : '(unavailable)'}]` : ''
      return {
        kind: 'promoted', cwd, jobId: attached.id, timeoutMs,
        output: output + (loss.length > 0 ? `${output.length > 0 && !output.endsWith('\n') ? '\n' : ''}${loss}` : ''),
      } satisfies PromotedValue
    }
    try { registry.remove(attached.id, owner) } catch {}
    const execution = attached.process()
    if (execution === undefined) {
      const failure = attached.failure()
      if (failure !== undefined) throw failure.error
      throw new Error(view.detail ?? 'the bash job failed before its process was published')
    }
    const result = await execution.result(), stopped = attached.stopped()
    return { kind: 'foreground', ...result, ...(stopped !== undefined ? { stopped } : {}), sandbox: { mode: policy.mode, denied: false } }
  }

  return {
    name: TOOL_NAME,
    description: bashDescription(),
    parameters: bashParameters(),
    output: {
      schema: outputSchema(),
      render(_args: unknown, value: unknown): readonly { readonly type: 'text'; readonly text: string }[] {
        const typed = value as BashValue
        return [{ type: 'text', text: typed.kind === 'background' ? `started background job ${typed.jobId}` : typed.kind === 'promoted' ? renderPromoted(typed) : renderResult(typed) }]
      },
      presentationMeta(_args: unknown, value: unknown): unknown {
        const cwd = (value as { cwd?: unknown } | undefined)?.cwd
        return typeof cwd === 'string' ? { cwd } : undefined
      },
    },
    async execute(rawArgs: Record<string, unknown>, exec: ToolExecutionLike): Promise<BashValue> {
      const args = parseBashArgs(rawArgs)
      const standing = resolvePolicy(exec)
      validateEscalation(args, standing.mode)
      const approved = args.sandbox_permissions !== undefined && args.justification !== undefined
        ? await approveEscalation(args, exec, host, standing.mode)
        : undefined
      const policy: SandboxPolicy = approved === undefined ? standing : { ...standing, mode: approved }
      const cwd = resolveWorkdir(args.workdir, await resolveCwd(exec))
      if (ensureVendoredCommands() === undefined) host.logger?.warn?.('bash: bundled winuxcmd could not be expanded; only shell builtins are available')
      const shellEnv = read<ShellEnvServiceLike>(host, 'shellEnv')
      const env = composeEnv(process.env, shellEnv !== undefined && typeof shellEnv.collect === 'function' ? shellEnv.collect(exec) : {})
      const timeoutMs = args.timeoutMs === undefined ? EXEC_DEFAULTS.timeoutMs : Math.min(args.timeoutMs, EXEC_DEFAULTS.maxTimeoutMs)
      const rawJobs = read<JobRegistryLike>(host, 'jobs')
      const jobs = rawJobs !== undefined && ['start', 'wait', 'read', 'kill', 'remove'].every(key => typeof (rawJobs as unknown as Record<string, unknown>)[key] === 'function') ? rawJobs : undefined
      if (args.run_in_background === true) {
        if (jobs === undefined) throw contextError(BACKGROUND_UNAVAILABLE)
        if (exec.signal.aborted) throw abortedError()
        const attached = startJob(jobs, args, exec, env, cwd, timeoutMs, policy)
        return { kind: 'background', jobId: attached.id, cwd }
      }
      if (jobs !== undefined) {
        let attached: StartedJob | undefined
        try {
          attached = startJob(jobs, args, exec, env, cwd, timeoutMs, policy)
        }
        catch (error) {
          host.logger?.warn?.(`bash: job registration refused, running in the foreground with the timeout kill instead: ${messageOf(error)}`)
        }
        if (attached !== undefined) return waitOnJob(jobs, attached, exec, timeoutMs, cwd, policy)
      }
      const execution = await launch(policy, args, env, cwd, timeoutMs, 'kill', exec.signal)
      const result = await execution.result()
      if (result.aborted) throw abortedError()
      const value: ForegroundValue = { kind: 'foreground', ...result, sandbox: { mode: policy.mode, denied: false } }
      return value
    },
    presentCall,
    presentResult,
  }
}
