/**
 * Shared helpers for API documentation URLs and AI agent instruction snippets.
 */

export function getApiServerBaseUrl(desktopServerUrl: string | null | undefined): string {
  return (desktopServerUrl || window.location.origin).replace(/\/+$/, '')
}

export function getAllApiLlmsUrl(serverBaseUrl: string): string {
  return `${serverBaseUrl.replace(/\/+$/, '')}/api/llms.txt`
}

export function getIngestLlmsUrl(serverBaseUrl: string): string {
  return `${serverBaseUrl.replace(/\/+$/, '')}/api/ingest/llms.txt`
}

/**
 * Build the English instruction text that users can paste into AI agents
 * so the agent can discover and call the Glean Virtual Feed Ingest API.
 */
export function buildIngestAgentInstruction(serverBaseUrl: string): string {
  const cleanBase = serverBaseUrl.replace(/\/+$/, '')
  const ingestDocsUrl = getIngestLlmsUrl(cleanBase)
  const ingestBaseUrl = `${cleanBase}/api/ingest`

  return [
    'You can push articles, summaries, or digests to my Glean RSS reader using the Glean Virtual Feed Ingest API.',
    '',
    `- API documentation (llms.txt): ${ingestDocsUrl}`,
    `- Base URL: ${ingestBaseUrl}`,
    '',
    'Read the API documentation URL above first for endpoints, request fields, content formats (html, markdown, text), deduplication/upsert rules, rate limits, and error codes.',
    'Authenticate requests with `Authorization: Bearer <GLEAN_API_TOKEN>`. Ask me for the API token (and target `feed_id` if the token is not scoped to a single virtual feed).',
  ].join('\n')
}
