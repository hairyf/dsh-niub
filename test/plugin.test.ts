import { describe, expect, it } from 'vitest'
import { apply, inject, name, PWSH_TOOL_NAMES } from '../src/index.ts'
import type { ContextLike, HostContextLike, PromptSectionLike, SystemPromptLike, ToolsServiceLike } from '../src/types.ts'

function setup() {
  const tools: unknown[] = []
  const sections: PromptSectionLike[] = []
  const restrictions: { allow?: readonly string[]; deny?: readonly string[] }[] = []
  const agentSections: PromptSectionLike[] = []
  const listeners = new Map<string, (payload: unknown) => unknown>()
  const prompt: SystemPromptLike = {
    section(section) { sections.push(section); return () => {} },
    getSectionOrder(section) { return section === 'TOOL_BASH' ? 1000 : 1010 },
  }
  const hostTools: ToolsServiceLike = {
    register(tool) { tools.push(tool); return () => {} },
    restrict() { return () => {} },
  }
  const host: HostContextLike = {
    get(service) { return service === 'tools' ? hostTools : service === 'systemPrompt' ? prompt : undefined },
    on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event) },
  }
  const agentPrompt: SystemPromptLike = {
    section(section) { agentSections.push(section); return () => {} },
    getSectionOrder(section) { return section === 'TOOL_PWSH' ? 1010 : 1000 },
  }
  const agentTools: ToolsServiceLike = {
    register() { return () => {} },
    restrict(filter) { restrictions.push(filter); return () => {} },
  }
  const agentCtx: ContextLike = {
    get(service) { return service === 'tools' ? agentTools : service === 'systemPrompt' ? agentPrompt : undefined },
  }
  return { host, listeners, tools, sections, restrictions, agentSections, agentCtx }
}

describe('dsh-niub plugin entry', () => {
  it('exposes the plugin identity and required host services', () => {
    expect(name).toBe('dsh-niub')
    expect(inject).toEqual(['tools', 'systemPrompt'])
  })

  it('registers bash globally and hides pwsh for every created agent', () => {
    const mock = setup()
    apply(mock.host)
    expect((mock.tools[0] as { name: string }).name).toBe('bash')
    expect(mock.sections).toEqual([expect.objectContaining({ name: 'tool:bash', order: 1000 })])
    mock.listeners.get('agent/created')?.({
      agent: { id: 'agent-1', ctx: mock.agentCtx, session: { id: 'session-1' } },
    })
    expect(mock.restrictions).toEqual([{ deny: [...PWSH_TOOL_NAMES] }])
    expect(mock.agentSections).toEqual([{ name: 'tool:pwsh', order: 1010, text: '' }])
  })
})
