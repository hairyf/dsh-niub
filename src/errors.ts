export type EscalationCode =
  | 'SANDBOX_ESCALATION_INVALID_ARGUMENT'
  | 'SANDBOX_ESCALATION_UNAVAILABLE'
  | 'SANDBOX_ESCALATION_REJECTED'
  | 'SANDBOX_ESCALATION_CANCELLED'

export function errorOf(name: string, code: string, message: string): Error {
  const error = new Error(message)
  error.name = name
  ;(error as { code?: string }).code = code
  return error
}

export const argsError = (violations: readonly string[]): Error =>
  errorOf('ToolArgsError', 'INVALID_ARGS', `invalid arguments: ${violations.join('; ')}`)
export const contextError = (message: string): Error =>
  errorOf('ToolContextUnavailableError', 'TOOL_CONTEXT_UNAVAILABLE', message)
export const escalationError = (message: string, code: EscalationCode): Error =>
  errorOf('SandboxEscalationError', code, message)
export const abortedError = (): Error => errorOf('AbortError', 'ABORTED', 'tool call aborted')
export const messageOf = (error: unknown): string =>
  error instanceof Error && error.message.length > 0 ? error.message : String(error)
