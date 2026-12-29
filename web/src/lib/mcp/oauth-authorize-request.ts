import {
  getMcpResourceUrl,
  isMcpEnabled,
  MCP_BOOKMARKS_SCOPE,
  MCP_OFFLINE_ACCESS_SCOPE,
  MCP_READ_SCOPE,
} from '@/lib/mcp/config';

const AUTHORIZE_ENDPOINT_SUFFIX = '/oauth2/authorize';

function hasEndpointSuffix(pathname: string, suffix: string): boolean {
  return pathname.replace(/\/+$/, '').endsWith(suffix);
}

/**
 * Ensures initial MCP OAuth authorization requests include `offline_access`
 * even when the client derives its `scope` parameter solely from RFC 9728
 * Protected Resource Metadata (`scopes_supported` excludes `offline_access`)
 * or from a manual `besedy:read` configuration.
 *
 * Better Auth issues a `refresh_token` only when `offline_access` is part of
 * the authorized scope set. Signed internal continuation queries (`sig`) and
 * non-MCP requests are left untouched.
 */
export function normalizeMcpAuthorizeRequest(request: Request): Request {
  if (request.method !== 'GET' || !isMcpEnabled()) {
    return request;
  }

  const url = new URL(request.url);
  if (
    !hasEndpointSuffix(url.pathname, AUTHORIZE_ENDPOINT_SUFFIX) ||
    url.searchParams.has('sig')
  ) {
    return request;
  }

  const scopeValues = url.searchParams.getAll('scope');
  if (scopeValues.length !== 1) {
    // When `scope` is omitted, Better Auth already defaults to the client's
    // full registered scopes (which include `offline_access`). Duplicate
    // `scope` parameters are left to Better Auth's protocol validation.
    return request;
  }

  const scopes = scopeValues[0]!.split(/\s+/).filter(Boolean);
  if (scopes.length === 0 || scopes.includes(MCP_OFFLINE_ACCESS_SCOPE)) {
    return request;
  }

  const mcpResourceUrl = getMcpResourceUrl();
  const requestedResources = url.searchParams.getAll('resource');
  const targetsMcp =
    requestedResources.includes(mcpResourceUrl) ||
    scopes.includes(MCP_READ_SCOPE) ||
    scopes.includes(MCP_BOOKMARKS_SCOPE);
  if (!targetsMcp) {
    return request;
  }

  url.searchParams.set(
    'scope',
    [...scopes, MCP_OFFLINE_ACCESS_SCOPE].join(' '),
  );
  return new Request(url, {
    method: request.method,
    headers: new Headers(request.headers),
    signal: request.signal,
  });
}
