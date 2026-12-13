/**
 * Whether optional Typesense club-search acceleration is configured on this server (docs/typesense-integration.md).
 * Server-only: read from the runtime environment. Pages hand the boolean (never the URL or key) to Explore,
 * which then skips its per-keystroke Server Action round trip when there is nothing to accelerate with.
 * PostgreSQL stays the source of truth either way.
 */
export function typesenseSearchConfigured(env: Record<string, string | undefined> = process.env) {
  return Boolean(env.TYPESENSE_URL && env.TYPESENSE_SEARCH_KEY)
}
