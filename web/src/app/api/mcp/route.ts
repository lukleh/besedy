import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import { requireMcpAuth } from '@better-auth/mcp';
import { auth } from '@/lib/auth';
import { logAccessDenied } from '@/lib/audit/logger';
import { getMcpAccessProfile } from '@/lib/mcp/access-profile';
import { getActiveStoredMcpAccessToken } from '@/lib/mcp/access-token-state';
import { getActiveMcpAuthorization } from '@/lib/mcp/authorization';
import { createBesedyMcpServer } from '@/lib/mcp/server';
import {
  resolvePortalActorContext,
  type PortalActorContext,
} from '@/lib/policy/actor';
import { checkRateLimit } from '@/lib/security/rate-limit';
import {
  getMcpJwksUrl,
  getMcpResourceUrl,
  isMcpEnabled,
  MCP_CHALLENGE_SCOPES,
  MCP_READ_SCOPE,
} from '@/lib/mcp/config';

interface McpAuthExtra {
  actor: PortalActorContext;
  clientName: string | null;
}

export const runtime = 'nodejs';

const resourceUrl = isMcpEnabled() ? getMcpResourceUrl() : null;
const jwksUrl = resourceUrl ? getMcpJwksUrl() : null;
const MCP_RATE_WINDOW_MS = 60_000;
const MCP_GLOBAL_RATE_LIMIT = 600;
const MCP_CLIENT_RATE_LIMIT = 300;
const MCP_USER_RATE_LIMIT = 120;
const MCP_DENIAL_AUDIT_RATE_LIMIT = 1;

function readScopes(claims: unknown): string[] {
  if (typeof claims !== 'object' || claims === null) {
    return [];
  }
  const value = (claims as Record<string, unknown>).scope;
  if (typeof value === 'string') {
    return value.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.filter((scope): scope is string => typeof scope === 'string');
  }
  return [];
}

function readAccessToken(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  return header.match(/^(?:Bearer|DPoP)\s+(.+)$/i)?.[1] ?? '';
}

function jsonRpcAccessDenied(message: string): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      error: { code: -32001, message },
      id: null,
    },
    { status: 403 },
  );
}

function jsonRpcInvalidToken(): Response {
  const metadataUrl = new URL(
    `/.well-known/oauth-protected-resource${new URL(resourceUrl!).pathname}`,
    resourceUrl!,
  );
  return Response.json(
    {
      jsonrpc: '2.0',
      error: { code: -32_000, message: 'The access token is inactive' },
      id: null,
    },
    {
      status: 401,
      headers: {
        'Access-Control-Expose-Headers': 'WWW-Authenticate',
        'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${metadataUrl}", scope="${MCP_CHALLENGE_SCOPES.join(' ')}"`,
      },
    },
  );
}

function jsonRpcRateLimited(): Response {
  const response = Response.json(
    {
      jsonrpc: '2.0',
      error: { code: -32029, message: 'Too many MCP requests' },
      id: null,
    },
    { status: 429 },
  );
  response.headers.set('Retry-After', '60');
  return response;
}

async function auditMcpRequestDenied(
  userId: string | null,
  clientId: string | null,
  reason: string,
): Promise<void> {
  const auditKey = [
    reason,
    userId ?? 'unknown-user',
    clientId ?? 'unknown-client',
  ]
    .map(encodeURIComponent)
    .join(':');
  if (
    !checkRateLimit(
      `mcp:audit-denial:${auditKey}`,
      MCP_DENIAL_AUDIT_RATE_LIMIT,
      MCP_RATE_WINDOW_MS,
    )
  ) {
    return;
  }
  await logAccessDenied(userId, 'mcp', 'request', {
    clientId,
    reason,
  });
}

const mcpHandler = createMcpHandler(
  async ({ authInfo }) => {
    const extra = authInfo?.extra as McpAuthExtra | undefined;
    const actor = extra?.actor;
    if (
      !authInfo ||
      !actor?.canEnterPortal ||
      typeof actor.userId !== 'string'
    ) {
      throw new Error(
        'Authenticated MCP request is missing its policy context',
      );
    }
    const accessProfile = await getMcpAccessProfile(actor.userId, { actor });
    return createBesedyMcpServer({
      clientId: authInfo.clientId,
      clientName: extra?.clientName ?? null,
      scopes: authInfo.scopes,
      accessProfile,
    });
  },
  {
    // Connected clients use SDK-supported 2025 revisions; keep native stateless
    // negotiation through the same authenticated server factory.
    legacy: 'stateless',
    responseMode: 'json',
  },
);

const protectedMcpHandler = resourceUrl
  ? requireMcpAuth(
      auth,
      async (request, claims) => {
        const userId = claims.sub;
        if (typeof userId !== 'string' || userId.length === 0) {
          return jsonRpcAccessDenied(
            'The access token has no Besedy user subject',
          );
        }

        const clientIdClaim = claims.client_id ?? claims.azp;
        if (typeof clientIdClaim !== 'string' || clientIdClaim.length === 0) {
          await auditMcpRequestDenied(userId, null, 'missing_client_identity');
          return jsonRpcAccessDenied(
            'The access token has no OAuth client identity',
          );
        }
        const clientId = clientIdClaim;
        if (
          !checkRateLimit(
            'mcp:authenticated:global',
            MCP_GLOBAL_RATE_LIMIT,
            MCP_RATE_WINDOW_MS,
          ) ||
          !checkRateLimit(
            `mcp:user:${userId}`,
            MCP_USER_RATE_LIMIT,
            MCP_RATE_WINDOW_MS,
          ) ||
          !checkRateLimit(
            `mcp:client:${clientId}`,
            MCP_CLIENT_RATE_LIMIT,
            MCP_RATE_WINDOW_MS,
          )
        ) {
          await auditMcpRequestDenied(userId, clientId, 'rate_limited');
          return jsonRpcRateLimited();
        }

        const accessToken = readAccessToken(request);
        const storedAccessToken = await getActiveStoredMcpAccessToken({
          accessToken,
          clientId,
          resourceUrl,
          userId,
        });
        if (!storedAccessToken) {
          await auditMcpRequestDenied(
            userId,
            clientId,
            'stored_access_token_inactive',
          );
          return jsonRpcInvalidToken();
        }

        const tokenScopes = readScopes(claims).filter((scope) =>
          storedAccessToken.scopes.includes(scope),
        );
        const authorization = await getActiveMcpAuthorization({
          clientId,
          resourceUrl,
          tokenScopes,
          userId,
        });
        if (!authorization) {
          await auditMcpRequestDenied(
            userId,
            clientId,
            'authorization_inactive',
          );
          return jsonRpcAccessDenied(
            'Active Besedy MCP authorization is required',
          );
        }

        const actor = await resolvePortalActorContext(userId);
        if (!actor.canEnterPortal) {
          await auditMcpRequestDenied(
            userId,
            clientId,
            'portal_access_inactive',
          );
          return jsonRpcAccessDenied('Active Besedy portal access is required');
        }

        const authInfo: AuthInfo = {
          token: accessToken,
          clientId,
          scopes: authorization.scopes,
          expiresAt: claims.exp,
          resource: new URL(resourceUrl),
          extra: { actor, clientName: authorization.clientName },
        };

        return mcpHandler.fetch(request, { authInfo });
      },
      {
        jwksUrl: jwksUrl!,
        resource: resourceUrl,
        requiredScopes: [MCP_READ_SCOPE],
        challengeScopes: [...MCP_CHALLENGE_SCOPES],
      },
    )
  : null;

async function handleMcpRequest(request: Request): Promise<Response> {
  if (!protectedMcpHandler) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  return protectedMcpHandler(request);
}

export async function GET(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}
