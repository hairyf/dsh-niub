import { abortedError, messageOf } from './errors.ts'
import type { StreamOutput } from './render.ts'
import type { JobHooksLike, JobOutcomeLike, JobOutputSourceLike, SubprocessOutputReader, SubprocessServiceLike } from './types.ts'

export interface ExecutionRequest {
  readonly command: string; readonly cwd: string; readonly env: NodeJS.ProcessEnv
  readonly argvOverride?: readonly string[]; readonly onExpiry: 'kill' | 'none'; readonly timeoutMs: number
  readonly signal?: AbortSignal; readonly graceMs?: number; readonly stdoutMaxBytes?: number; readonly maxSpillBytes?: number
}
export interface ExecutionResult {
  cwd: string; exitCode: number | null; signal: string | null; timedOut: boolean; aborted: boolean
  timeoutMs: number; stdout: StreamOutput; stderr: StreamOutput
}
export interface BashExecution {
  readonly done: Promise<void>; readonly status: 'running' | 'completed' | 'killed'
  readonly exitCode: number | null; readonly signal: NodeJS.Signals | null; readonly timedOut: boolean; readonly aborted: boolean
  readonly failure: Error | undefined; readonly observed: { readonly stdout: SubprocessOutputReader; readonly stderr: SubprocessOutputReader }
  kill(): void; result(): Promise<ExecutionResult>
}

const EMPTY_READER: SubprocessOutputReader = { readFrom: fromByte => ({ text: '', nextOffset: fromByte, lossy: false }) }

function collectOutput(reader: SubprocessOutputReader): StreamOutput {
  const read = reader.readFrom(0)
  return { text: read.text, truncated: read.lossy, ...(read.spillPath !== undefined ? { spillPath: read.spillPath } : {}) }
}

export function createExecution(subprocess: SubprocessServiceLike, niuPath: string, request: ExecutionRequest): BashExecution {
  if (request.signal?.aborted === true)
    throw abortedError()
  const stdoutMaxBytes = request.stdoutMaxBytes ?? 64_000
  const maxSpillBytes = request.maxSpillBytes ?? 64 * 1024 * 1024
  const graceMs = request.graceMs ?? 3_000
  const controller = new AbortController()
  const stream = { maxBytes: stdoutMaxBytes, spill: { maxBytes: maxSpillBytes } }
  let handle
  try {
    handle = subprocess.spawn({
      argv: request.argvOverride === undefined ? [niuPath, '-c', request.command] : [...request.argvOverride],
      cwd: request.cwd, stdio: { stdin: 'ignore', stdout: stream, stderr: stream }, graceMs,
      signal: controller.signal, env: request.env,
    })
  }
  catch (error) {
    throw new Error(`bash could not start (Niubash at ${niuPath}): ${messageOf(error)}`, { cause: error })
  }
  const stdout = handle.collected.stdout ?? EMPTY_READER
  const stderr = handle.collected.stderr ?? EMPTY_READER
  let status: 'running' | 'completed' | 'killed' = 'running'
  let exitCode: number | null = null
  let exitSignal: NodeJS.Signals | null = null
  let timedOut = false
  let aborted = false
  let killed = false
  let settled = false
  let failure: Error | undefined
  const stop = (): void => { try { controller.abort() } catch {}; try { handle.terminate() } catch {} }
  const onAbort = (): void => { if (!timedOut && !settled) { aborted = true; stop() } }
  const timer = request.onExpiry === 'kill'
    ? setTimeout(() => { if (!aborted && !killed && !settled) { timedOut = true; stop() } }, request.timeoutMs)
    : undefined
  timer?.unref?.()
  request.signal?.addEventListener('abort', onAbort, { once: true })
  const done: Promise<void> = handle.done
    .then((outcome) => {
      exitCode = outcome.exitCode
      exitSignal = outcome.signal
      status = timedOut || aborted || killed ? 'killed' : 'completed'
    }, (error) => {
      if (!timedOut && !aborted && !killed)
        failure = new Error(`bash execution failed (Niubash at ${niuPath}): ${messageOf(error)}`, { cause: error })
      status = 'killed'
    })
    .finally(() => {
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      request.signal?.removeEventListener('abort', onAbort)
    })
  return {
    done,
    get status() { return status },
    get exitCode() { return exitCode },
    get signal() { return exitSignal },
    get timedOut() { return timedOut },
    get aborted() { return aborted },
    get failure() { return failure },
    observed: { stdout, stderr },
    kill() { if (!settled) { killed = true; stop() } },
    async result(): Promise<ExecutionResult> {
      await done
      if (failure !== undefined)
        throw failure
      return {
        cwd: request.cwd, exitCode, signal: exitSignal, timedOut, aborted, timeoutMs: request.timeoutMs,
        stdout: collectOutput(stdout), stderr: collectOutput(stderr),
      }
    },
  }
}

export function processSources(getExecution: () => BashExecution | undefined): JobOutputSourceLike[] {
  return (['stdout', 'stderr'] as const).map(channel => ({
    channel,
    read(fromByte: number) {
      const execution = getExecution()
      return execution === undefined ? { text: '', nextOffset: fromByte, lossy: false } : execution.observed[channel].readFrom(fromByte)
    },
  }))
}

export function processOutcome(execution: BashExecution): JobOutcomeLike {
  if (execution.failure !== undefined)
    return { status: 'failed', detail: execution.failure.message }
  if (execution.status === 'killed')
    return { status: 'killed', detail: execution.signal !== null ? `signal: ${execution.signal}` : 'killed before exit' }
  return { status: 'completed', detail: `exit code: ${execution.exitCode ?? 'null'}` }
}

export type ProcessJobHooks = JobHooksLike & { failure(): { error: unknown } | undefined }

export function processJob(start: (signal: AbortSignal) => Promise<BashExecution>, outcome: (execution: BashExecution) => JobOutcomeLike): ProcessJobHooks {
  const controller = new AbortController()
  let execution: BashExecution | undefined
  let failure: { error: unknown } | undefined
  const done = (async (): Promise<JobOutcomeLike> => {
    try {
      execution = await start(controller.signal)
      try { if (controller.signal.aborted) execution.kill() } finally { await execution.done }
      return outcome(execution)
    }
    catch (error) {
      if (controller.signal.aborted && execution === undefined)
        return { status: 'killed', detail: messageOf(error) }
      failure = { error }
      return { status: 'failed', detail: messageOf(error) }
    }
  })()
  return {
    cancel(reason) { if (!controller.signal.aborted) { controller.abort(reason); execution?.kill() } },
    done,
    failure: () => failure,
  }
}
