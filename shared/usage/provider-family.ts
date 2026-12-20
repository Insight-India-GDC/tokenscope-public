export type ProviderFamily = 'claude' | 'copilot' | 'm365' | 'codex'

// why(provider): the provider ids below are the provider of a fact row, and the tier card's arms; each belongs to one family, and what the card may say of an arm follows from that family's sources, never from the id. Kept free of the table's SQL helpers so a page can import it.
export const EXPOSURE_PROVIDER_FAMILY: Readonly<Record<string, ProviderFamily>> = {
  anthropic: 'claude',
  github: 'copilot',
  openai: 'codex',
}

// why(provider): the provider id a family is billed under (the AI budget's tool key for Copilot is its provider), so a page that wants the Copilot column asks for the family and never writes the id.
export const providerOfFamily = (family: ProviderFamily): string | null =>
  Object.keys(EXPOSURE_PROVIDER_FAMILY).find((p) => EXPOSURE_PROVIDER_FAMILY[p] === family) ?? null
