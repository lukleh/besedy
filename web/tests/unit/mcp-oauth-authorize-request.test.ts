import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findClient: vi.fn() }));

vi.mock('@/lib/db', () => ({
  default: { oauthClient: { findUnique: mocks.findClient } },
}));

import { normalizeMcpAuthorizeRequest } from '@/lib/mcp/oauth-authorize-request';

describe('MCP OAuth authorize request normalization', () => {
  beforeEach(() => {
    mocks.findClient.mockReset();
    mocks.findClient.mockResolvedValue({
      scopes: ['besedy:read', 'offline_access'],
    });
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('AUTH_URL', 'https://besedy.example');
    vi.stubEnv('BESEDY_MCP_ENABLED', 'true');
  });

  function authorizeRequest(params: Record<string, string | string[]>): Request {
    const url = new URL('https://besedy.example/api/auth/oauth2/authorize');
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) {
        for (const item of value) search.append(key, item);
      } else {
        search.set(key, value);
      }
    }
    url.search = search.toString();
    return new Request(url, {
      headers: { 'x-test-header': 'preserved' },
    });
  }

  it('appends offline_access when an MCP resource request omits it from scope', async () => {
    const request = authorizeRequest({
      response_type: 'code',
      client_id: 'gemini-client',
      redirect_uri: 'https://vertexaisearch.cloud.google.com/oauth-redirect',
      resource: 'https://besedy.example/api/mcp',
      scope: 'besedy:read',
      state: 'state-1',
    });

    const normalized = await normalizeMcpAuthorizeRequest(request);
    const normalizedUrl = new URL(normalized.url);

    expect(normalized).not.toBe(request);
    expect(normalizedUrl.searchParams.get('scope')).toBe(
      'besedy:read offline_access',
    );
    expect(normalizedUrl.searchParams.get('state')).toBe('state-1');
    expect(normalized.headers.get('x-test-header')).toBe('preserved');
  });

  it('appends offline_access when an MCP scope is requested without explicit resource', async () => {
    const request = authorizeRequest({
      response_type: 'code',
      client_id: 'gemini-client',
      scope: 'openid besedy:read besedy:bookmarks',
    });

    const normalized = await normalizeMcpAuthorizeRequest(request);

    expect(new URL(normalized.url).searchParams.get('scope')).toBe(
      'openid besedy:read besedy:bookmarks offline_access',
    );
  });

  it('leaves the request of a client registered without offline_access untouched', async () => {
    mocks.findClient.mockResolvedValue({ scopes: ['besedy:read'] });
    const original = authorizeRequest({
      response_type: 'code',
      client_id: 'restricted-client',
      resource: 'https://besedy.example/api/mcp',
      scope: 'besedy:read',
    });

    expect(await normalizeMcpAuthorizeRequest(original)).toBe(original);
    expect(mocks.findClient).toHaveBeenCalledWith({
      where: { clientId: 'restricted-client' },
      select: { scopes: true },
    });
  });

  it('appends offline_access for a client that is not stored yet', async () => {
    mocks.findClient.mockResolvedValue(null);

    const normalized = await normalizeMcpAuthorizeRequest(
      authorizeRequest({
        response_type: 'code',
        client_id: 'https://client.example/metadata.json',
        resource: 'https://besedy.example/api/mcp',
        scope: 'besedy:read',
      }),
    );

    expect(new URL(normalized.url).searchParams.get('scope')).toBe(
      'besedy:read offline_access',
    );
  });

  it.each([
    {
      name: 'already includes offline_access',
      request: () =>
        authorizeRequest({
          response_type: 'code',
          client_id: 'gemini-client',
          resource: 'https://besedy.example/api/mcp',
          scope: 'besedy:read offline_access',
        }),
    },
    {
      name: 'omits scope so Better Auth defaults to full client scopes',
      request: () =>
        authorizeRequest({
          response_type: 'code',
          client_id: 'gemini-client',
          resource: 'https://besedy.example/api/mcp',
        }),
    },
    {
      name: 'carries a signed continuation parameter',
      request: () =>
        authorizeRequest({
          response_type: 'code',
          client_id: 'gemini-client',
          resource: 'https://besedy.example/api/mcp',
          scope: 'besedy:read',
          sig: 'signed-query',
        }),
    },
    {
      name: 'targets a non-MCP resource and scope',
      request: () =>
        authorizeRequest({
          response_type: 'code',
          client_id: 'other-client',
          resource: 'https://other.example/api',
          scope: 'openid profile',
        }),
    },
    {
      name: 'contains duplicate scope parameters',
      request: () =>
        authorizeRequest({
          response_type: 'code',
          client_id: 'gemini-client',
          resource: 'https://besedy.example/api/mcp',
          scope: ['besedy:read', 'besedy:bookmarks'],
        }),
    },
  ])('leaves request untouched when it $name', async ({ request }) => {
    const original = request();

    expect(await normalizeMcpAuthorizeRequest(original)).toBe(original);
  });

  it('leaves authorize requests untouched when MCP is disabled', async () => {
    vi.stubEnv('BESEDY_MCP_ENABLED', 'false');
    const original = authorizeRequest({
      response_type: 'code',
      client_id: 'gemini-client',
      resource: 'https://besedy.example/api/mcp',
      scope: 'besedy:read',
    });

    expect(await normalizeMcpAuthorizeRequest(original)).toBe(original);
  });
});
