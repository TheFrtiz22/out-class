/**
 * Optional Typesense club-search acceleration (docs/typesense-integration.md): the one place that decides whether it
 * is configured. Server-only: read from the runtime environment. The search action takes the URL and search-only key
 * from here; pages hand Explore only the boolean (never the URL or key), so Explore skips its per-keystroke Server
 * Action round trip when there is nothing to accelerate with. PostgreSQL stays the source of truth either way.
 */
export function typesenseSearchConfig(env: Record<string, string | undefined> = process.env) {
  const url = env.TYPESENSE_URL, key = env.TYPESENSE_SEARCH_KEY
  return url && key ? { url, key } : null
}
export function typesenseSearchConfigured(env: Record<string, string | undefined> = process.env) {
  return typesenseSearchConfig(env) !== null
}
