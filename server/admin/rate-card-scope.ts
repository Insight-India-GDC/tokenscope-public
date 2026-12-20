// why(invariant): the costing worker and the preview share one scope rule, so a draft is previewed only where a card can price usage.
export function rateCardScopeKey(tool: string): string | null {
  switch (tool) {
    case 'claude-code':
      return 'anthropic:claude-code'
    case 'codex':
      return 'openai:codex'
    case 'copilot-cli':
      return 'github:copilot-cli'
    default:
      return null
  }
}

// why(provider): Copilot usage is priced from AI credits, while the token lanes can use rate cards.
export function scopeIsRateCardPriced(scopeKey: string): boolean {
  return scopeKey === rateCardScopeKey('claude-code') || scopeKey === rateCardScopeKey('codex')
}
