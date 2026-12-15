import { messageOf } from './errors.ts'
import { createBashTool, TOOL_BASH_GUIDANCE } from './tool.ts'
import type { ContextLike, HostContextLike, SystemPromptLike, ToolsServiceLike } from './types.ts'

export const name = 'dsh-niub'
export const inject = ['tools', 'systemPrompt']
export const PWSH_TOOL_NAMES = ['pwsh', 'pwsh_persistent'] as const

function read<T>(ctx: ContextLike | undefined, service: string): T | undefined {
  try {
    const value = ctx?.get(service)
    return value === undefined || value === null ? undefined : value as T
  }
  catch {
    return undefined
  }
}
function order(prompt: SystemPromptLike, section: string, fallback: number): number {
  try {
    const value = prompt.getSectionOrder(section)
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  }
  catch {
    return fallback
  }
}
function warn(ctx: ContextLike, message: string, error: unknown): void {
  ctx.logger?.warn?.(`${message}: ${messageOf(error)}`)
}
function agentOf(payload: unknown): { id: string; ctx: ContextLike } | undefined {
  const agent = typeof payload === 'object' && payload !== null ? (payload as { agent?: unknown }).agent : undefined
  if (typeof agent !== 'object' || agent === null)
    return undefined
  const record = agent as Record<string, unknown>
  return typeof record.id === 'string' && typeof record.ctx === 'object' && record.ctx !== null
    ? { id: record.id, ctx: record.ctx as ContextLike }
    : undefined
}

export function apply(ctx: HostContextLike): void {
  if (process.platform !== 'win32')
    return
  const tools = read<ToolsServiceLike>(ctx, 'tools')
  if (tools !== undefined && typeof tools.register === 'function') {
    try { tools.register(createBashTool(ctx)) }
    catch (error) { warn(ctx, 'dsh-niub: failed to register bash', error) }
  }
  const prompt = read<SystemPromptLike>(ctx, 'systemPrompt')
  if (prompt !== undefined && typeof prompt.section === 'function') {
    try { prompt.section({ name: 'tool:bash', order: order(prompt, 'TOOL_BASH', 1000), text: TOOL_BASH_GUIDANCE }) }
    catch (error) { warn(ctx, 'dsh-niub: failed to register the bash prompt section', error) }
  }
  if (typeof ctx.on !== 'function')
    return
  ctx.on('agent/created', (payload: unknown) => {
    try {
      const agent = agentOf(payload)
      if (agent === undefined)
        return
      const agentTools = read<ToolsServiceLike>(agent.ctx, 'tools')
      if (agentTools !== undefined && typeof agentTools.restrict === 'function') {
        try { agentTools.restrict({ deny: [...PWSH_TOOL_NAMES] }) }
        catch (error) { warn(ctx, `dsh-niub: could not hide pwsh for agent ${agent.id}`, error) }
      }
      const agentPrompt = read<SystemPromptLike>(agent.ctx, 'systemPrompt')
      if (agentPrompt !== undefined && typeof agentPrompt.section === 'function') {
        try { agentPrompt.section({ name: 'tool:pwsh', order: order(agentPrompt, 'TOOL_PWSH', 1010), text: '' }) }
        catch (error) { warn(ctx, `dsh-niub: could not hide the pwsh prompt section for agent ${agent.id}`, error) }
      }
    }
    catch (error) {
      warn(ctx, 'dsh-niub: agent/created listener failed', error)
    }
  })
}
