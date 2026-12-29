import prisma from '@/lib/db';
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
 * Adds `offline_access` to initial MCP authorization requests that omit it.
 *
 * Better Auth issues a refresh token only when `offline_access` is authorized.
 * The MCP specification leaves asking for it to the client, and says a server
 * should not advertise it in the 401 challenge or the protected-resource
 * metadata. Clients that do not ask (Gemini's connector) would need a new
 * sign-in every time the access token expires.
 *
 * Signed internal continuation queries (`sig`), non-MCP requests and clients
 * registered without `offline_access` are left untouched.
 */
export async function normalizeMcpAuthorizeRequest(
  request: Request,
): Promise<Request> {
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

  // Better Auth refuses a scope outside the client's registration. A client it
  // has not stored yet is a metadata-document one, stored with every scope.
  const clientId = url.searchParams.get('client_id');
  const client = clientId
    ? await prisma.oauthClient.findUnique({
        where: { clientId },
        select: { scopes: true },
      })
    : null;
  if (client && !client.scopes.includes(MCP_OFFLINE_ACCESS_SCOPE)) {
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
