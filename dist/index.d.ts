interface LoggerLike {
  warn?(message: string): void;
}
interface ContextLike {
  get(name: string): unknown;
  logger?: LoggerLike;
}
interface HostContextLike extends ContextLike {
  on(event: 'agent/created', listener: (payload: unknown) => unknown): () => void;
}
declare const name = "dsh-niub";
declare const inject: string[];
declare const PWSH_TOOL_NAMES: readonly ["pwsh", "pwsh_persistent"];
declare function apply(ctx: HostContextLike): void;
export { PWSH_TOOL_NAMES, apply, inject, name };