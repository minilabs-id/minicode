export type ProviderValidationField = "url" | "key"

export interface ProviderValidationInput {
  baseUrl: string
  apiKey: string
  editing: boolean
  hasSavedKey: boolean
  requireKey?: boolean
}

/** Validasi field form provider; pesan dwibahasa tetap dipetakan di view. */
export function validateProviderInput(input: ProviderValidationInput): ProviderValidationField | null {
  if (!input.baseUrl.trim()) return "url"
  try {
    const parsed = new URL(input.baseUrl.trim())
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "url"
  } catch {
    return "url"
  }
  const needsKey = input.requireKey !== false
  if (needsKey && !input.apiKey.trim()) {
    const canKeepSaved = input.editing && input.hasSavedKey
    if (!canKeepSaved) return "key"
  }
  return null
}
