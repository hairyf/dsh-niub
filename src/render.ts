export interface StreamOutput { text: string; truncated: boolean; spillPath?: string }
export interface SandboxFacts { mode: string; denied: boolean; enforcement?: string; runnerFailed?: boolean }
export interface ForegroundValue {
  kind: 'foreground'; cwd: string; exitCode: number | null; signal: string | null; timedOut: boolean
  aborted: boolean; stopped?: string; timeoutMs: number; stdout: StreamOutput; stderr: StreamOutput; sandbox?: SandboxFacts
}
export interface PromotedValue { kind: 'promoted'; cwd: string; jobId: string; timeoutMs: number; output: string }
export interface BackgroundValue { kind: 'background'; jobId: string; cwd: string }
export type BashValue = ForegroundValue | PromotedValue | BackgroundValue
type Chunk = { readonly text: string; readonly channel?: 'stdout' | 'stderr' | 'log' }

export function streamText(output: StreamOutput): string {
  if (!output.truncated)
    return output.text
  const notice = `[output truncated; full output: ${output.spillPath ?? '(unavailable)'}]`
  return output.text.length === 0 ? notice : `${output.text}\n${notice}`
}

export function renderResult(result: ForegroundValue): string {
  let body = streamText(result.stdout)
  const err = streamText(result.stderr)
  if (err.length > 0)
    body += `${body.length > 0 && !body.endsWith('\n') ? '\n' : ''}[stderr]\n${err}`
  if (body.length === 0)
    body = '(no output)'
  const markers: string[] = []
  if (result.sandbox?.denied === true)
    markers.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`)
  if (result.timedOut)
    markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.stopped !== undefined)
    markers.push(`[stopped: ${result.stopped}]`)
  if (result.signal !== null)
    markers.push(`[killed by signal: ${result.signal}]`)
  else if (result.exitCode === null)
    markers.push('[exit code: null]')
  else if (result.exitCode !== 0)
    markers.push(`[exit code: ${result.exitCode}]`)
  return markers.length === 0 ? body : `${body}${body.endsWith('\n') ? '' : '\n'}${markers.join('\n')}`
}

export function renderPromoted(promoted: PromotedValue): string {
  const body = promoted.output.length > 0 && !promoted.output.endsWith('\n') ? `${promoted.output}\n` : promoted.output
  return `${body}[still running after ${promoted.timeoutMs}ms; moved to background job ${promoted.jobId}]`
}

export function ringDelta(chunks: readonly Chunk[]): string {
  const join = (stderr: boolean): string => chunks.filter(chunk => (chunk.channel === 'stderr') === stderr).map(chunk => chunk.text).join('')
  const out = join(false)
  const err = join(true)
  return out + (err.length > 0 ? `${out.length > 0 && !out.endsWith('\n') ? '\n' : ''}[stderr]\n${err}` : '')
}

export interface ParsedExitStatus { body: string; exitCode?: number; signal?: string }

export function parseExitStatus(text: string): ParsedExitStatus {
  const signal = /\n\[killed by signal: ([^\]\n]+)\]$/.exec(text)
  if (signal?.[1] !== undefined)
    return { body: text.slice(0, signal.index), signal: signal[1] }
  const exit = /\n\[exit code: (-?\d+|null)\]$/.exec(text)
  if (exit?.[1] !== undefined)
    return exit[1] === 'null' ? { body: text.slice(0, exit.index) } : { body: text.slice(0, exit.index), exitCode: Number(exit[1]) }
  const legacy = /\n\[exit status unavailable\]$/.exec(text)
  return legacy === null ? { body: text } : { body: text.slice(0, legacy.index) }
}
