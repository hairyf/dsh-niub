export interface TextBlock { readonly type: 'text'; readonly text: string }
export interface ToolResultLike { readonly content: readonly TextBlock[]; readonly value?: unknown; readonly isError?: boolean }
export interface ToolView { card: 'terminal' | 'generic'; [key: string]: unknown }
export interface LoggerLike { warn?(message: string): void }
export interface ContextLike { get(name: string): unknown; logger?: LoggerLike }
export interface HostContextLike extends ContextLike { on(event: 'agent/created', listener: (payload: unknown) => unknown): () => void }
export interface SessionLike { readonly id?: string; readonly header?: { readonly cwd?: string } }
export interface AgentLike { readonly id: string; readonly ctx: ContextLike; readonly session: SessionLike }
export interface ToolExecutionLike { readonly agent?: AgentLike; readonly callId: string; readonly rootCallId?: string; readonly signal: AbortSignal }
export interface ToolDefinitionLike {
  name: string; description: string; parameters: Record<string, unknown>
  output: { schema: Record<string, unknown>; render(args: unknown, value: unknown): readonly TextBlock[]; presentationMeta?(args: unknown, value: unknown): unknown }
  execute(args: Record<string, unknown>, exec: ToolExecutionLike): Promise<unknown>
  presentCall?(args: unknown): ToolView | undefined
  presentResult?(args: unknown, result: ToolResultLike): ToolView | undefined
}
export interface ToolsServiceLike {
  register(tool: ToolDefinitionLike): () => void
  restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void
}
export interface PromptSectionLike { name: string; order: number; text: string; retirement?: string }
export interface SystemPromptLike { section(section: PromptSectionLike): () => void; getSectionOrder(name: string): number }
export interface SubprocessOutputRead { readonly text: string; readonly nextOffset: number; readonly lossy: boolean; readonly spillPath?: string }
export interface SubprocessOutputReader { readFrom(fromByte: number): SubprocessOutputRead }
export interface SubprocessOutcome { readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }
export interface SubprocessHandle {
  readonly collected: { readonly stdout?: SubprocessOutputReader; readonly stderr?: SubprocessOutputReader }
  readonly done: Promise<SubprocessOutcome>; terminate(): void
}
export interface SubprocessSpawnSpec {
  argv: readonly string[]; cwd: string; graceMs: number
  stdio: { stdin: 'ignore'; stdout: { maxBytes: number; spill?: { maxBytes: number } }; stderr: { maxBytes: number; spill?: { maxBytes: number } } }
  signal?: AbortSignal; env?: NodeJS.ProcessEnv
}
export interface SubprocessServiceLike { spawn(spec: SubprocessSpawnSpec): SubprocessHandle }
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export interface SandboxPolicy { readonly mode: SandboxMode; readonly workspaceRoot: string }
export interface SandboxPolicyServiceLike { resolve(request?: { session?: SessionLike; mode?: string }): SandboxPolicy | undefined }
export interface SandboxServiceLike { confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<{ readonly argv: readonly string[] }> }
export interface ShellEnvServiceLike { collect(exec: ToolExecutionLike): Record<string, string> }
export interface WorkingDirectoryServiceLike { ensure(agent: AgentLike, signal?: AbortSignal): Promise<string> }
export interface ApprovalServiceLike {
  request(request: {
    agent: AgentLike; toolName: string; callId?: string; reason?: string
    displayReason?: { readonly en: string; readonly [locale: string]: string }; signal?: AbortSignal
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}
export interface JobOutputSourceLike { readonly channel?: 'stdout' | 'stderr' | 'log'; read(fromByte: number): SubprocessOutputRead }
export interface JobOutcomeLike { status: 'completed' | 'killed' | 'failed'; detail?: string }
export interface JobHooksLike { cancel(reason?: string): void; done: Promise<JobOutcomeLike> }
export interface JobSpecLike {
  kind: string; label: string; owner?: string; output?: readonly JobOutputSourceLike[]
  toolCall?: { callId: string; rootCallId: string }; run(job: { id: string }): JobHooksLike
}
export interface JobViewLike {
  readonly id: string; readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly detail?: string; readonly output: { readonly spillPaths?: readonly string[] }
}
export interface JobReadLike {
  readonly chunks: readonly { readonly text: string; readonly channel?: 'stdout' | 'stderr' | 'log' }[]
  readonly lossy: boolean; readonly job: JobViewLike
}
export interface JobRegistryLike {
  start(spec: JobSpecLike): string
  wait(id: string, timeoutMs: number, caller?: string, signal?: AbortSignal): Promise<JobViewLike>
  read(id: string, caller?: string): JobReadLike
  kill(id: string, caller?: string, reason?: string): 'requested' | 'already-finished'
  remove(id: string, caller?: string): void
}
