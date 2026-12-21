---
'@repo/mcp-common': patch
'cloudflare-ai-gateway-mcp-server': patch
'auditlogs': patch
'cloudflare-autorag-mcp-server': patch
'cloudflare-browser-mcp-server': patch
'cloudflare-blog': patch
'cloudflare-casb-mcp-server': patch
'demo-day': patch
'dex-analysis': patch
'dns-analytics': patch
'docs-ai-search': patch
'graphql-mcp-server': patch
'logpush': patch
'cloudflare-radar-mcp-server': patch
'containers-mcp': patch
'stack-mcp': patch
'workers-bindings': patch
'workers-builds': patch
'workers-observability': patch
---

Harden OAuth token refresh handling against upstream `dash.cloudflare.com/oauth2/token` timeouts and concurrent refresh races:

- Map upstream `5xx`, network errors, and `temporarily_unavailable` responses to `503 temporarily_unavailable` with `Retry-After` (and `429` to `429 temporarily_unavailable` preserving `Retry-After`) instead of bare `500 server_error`.
- Only return `invalid_grant` (which revokes the MCP grant) when upstream returns `invalid_grant` or an unreadable `400`, never for unrelated `4xx` errors or upstream `invalid_client` (`401`).
- Gate downstream token refreshes per grant with an isolate-local and `OAUTH_KV`-backed admission window so concurrent or retried refreshes during slow upstream responses receive `429 temporarily_unavailable` instead of racing and burning the upstream refresh token.
