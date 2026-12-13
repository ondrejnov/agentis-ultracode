/** Keep custom agentiscode adapters from the environment, including Claude aliases. */
export function resolveAgentAdapter(explicit?: string, stored?: string): string {
  const adapter = explicit ?? (process.env['ULTRACODE_AGENT_ADAPTER']?.trim() || stored || 'claude')
  return /^(oc|opencode)$/i.test(adapter) ? 'opencode' : adapter
}
