import { execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { Pool } from 'pg';
import { test, expect } from './helpers/base-test';
import { ROLE_EMAILS, signInWithMockOAuth } from './helpers/auth';
import { TEST_AUDIO_FILES, TEST_EVENTS, TEST_CATALOG_ID } from '../../prisma/test-data';
import {
  MCP_ACCESS_TOKEN_EXPIRES_IN_SECONDS,
  MCP_AUTH_SCOPES,
} from '../../src/lib/mcp/config';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3002';
const DATABASE_URL =
  process.env.PLAYWRIGHT_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://besedy_test:besedy_test@localhost:5434/besedy_test';
const MCP_RESOURCE = `${BASE_URL}/api/mcp`;
const MCP_REQUESTED_SCOPES = MCP_AUTH_SCOPES.join(' ');
const MCP_PROTOCOL_VERSION = '2026-07-28';
const LEGACY_MCP_PROTOCOL_VERSION = '2025-06-18';
const MCP_FIXTURE_RECORDING = TEST_AUDIO_FILES[4];
const MCP_FIXTURE_EVENT = TEST_EVENTS.find(
  (event) => event.primaryRecording === MCP_FIXTURE_RECORDING.shortHash,
)!;
// The RAG mock also answers for this parallel capture of the same event.
const MCP_FIXTURE_SECONDARY_RECORDING = TEST_AUDIO_FILES.find(
  (file) =>
    MCP_FIXTURE_EVENT.recordings.includes(file.shortHash) &&
    file.shortHash !== MCP_FIXTURE_EVENT.primaryRecording,
)!;
const pool = new Pool({ connectionString: DATABASE_URL });

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

interface AccessTokenClaims {
  aud?: string | string[];
  iss?: string;
  jti?: string;
  scope?: string;
  sub?: string;
}

interface AuthorizationServerMetadata {
  client_id_metadata_document_supported?: boolean;
  code_challenge_methods_supported?: string[];
  registration_endpoint?: string;
}

interface ClientRegistrationResponse {
  client_id?: string;
  redirect_uris?: string[];
  resources?: string[];
  token_endpoint_auth_method?: string;
}

interface McpResponse<T> {
  jsonrpc: '2.0';
  id: number;
  result?: T;
  error?: { code: number; message: string };
}

function parseLegacyMcpResponse<T>(text: string, requestId: number): McpResponse<T> {
  const events = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart());
  const messages = (events.length ? events : [text]).map(
    (data) => JSON.parse(data) as McpResponse<T>,
  );
  const response = messages.find((message) => message.id === requestId);
  expect(response, text).toBeDefined();
  return response!;
}

interface McpToolResult<T> {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent: T;
}

interface McpListedEvent {
  id: number;
  webUrl: string;
  date: { year: number; month: number | null; day: number | null };
  location: { id: number; name: string };
}

function compareMcpListedEvents(
  left: McpListedEvent,
  right: McpListedEvent,
): number {
  const leftKey = [
    left.date.year,
    left.date.month ?? 13,
    left.date.day ?? 32,
    left.id,
  ];
  const rightKey = [
    right.date.year,
    right.date.month ?? 13,
    right.date.day ?? 32,
    right.id,
  ];
  for (let index = 0; index < leftKey.length; index += 1) {
    const difference = leftKey[index]! - rightKey[index]!;
    if (difference !== 0) return difference;
  }
  return 0;
}

async function removeLocalTestClient(clientId: string): Promise<void> {
  await pool.query(`DELETE FROM "oauthClient" WHERE "clientId" = $1`, [
    clientId,
  ]);
}

type McpToolName =
  | 'who_am_i'
  | 'list_locations'
  | 'list_recorders'
  | 'list_events'
  | 'get_event'
  | 'get_recording'
  | 'get_transcript'
  | 'search_transcripts'
  | 'find_transcript_mentions'
  | 'list_bookmarks';

const MCP_ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientInfo': {
    name: 'besedy-e2e',
    version: '1.0.0',
  },
  'io.modelcontextprotocol/clientCapabilities': {},
};

interface McpToolError {
  error: { code: string; message: string; retryable: boolean };
}

interface McpSession {
  clientId: string;
  accessToken: string;
}

/**
 * Registers a DCR client, signs in through the mock OAuth provider as the
 * given address, accepts consent, and exchanges the code with PKCE. Each
 * call must use a fresh browser context so the previous user's Besedy session
 * cookie does not short-circuit the sign-in step.
 */
async function authorizeMcpSession(
  page: Page,
  request: APIRequestContext,
  email: string,
): Promise<McpSession> {
  const redirectUri = `${BASE_URL}/auth/mcp-signin/test-callback`;
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');

  const registrationResponse = await request.post(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      headers: { Origin: BASE_URL, 'User-Agent': 'besedy-mcp-e2e/1.0' },
      data: {
        application_type: 'native',
        client_name: `Besedy MCP visibility E2E client (${email})`,
        grant_types: ['authorization_code'],
        redirect_uris: [redirectUri],
        response_types: ['code'],
        scope: MCP_REQUESTED_SCOPES,
        token_endpoint_auth_method: 'none',
      },
    },
  );
  const registrationText = await registrationResponse.text();
  expect(registrationResponse.status(), registrationText).toBe(201);
  const clientId = (JSON.parse(registrationText) as ClientRegistrationResponse)
    .client_id;
  if (!clientId) throw new Error('DCR response is missing client_id');

  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: MCP_REQUESTED_SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: MCP_RESOURCE,
  }).toString();
  await page.goto(authorizeUrl.toString());
  await signInWithMockOAuth(page, email);
  await page.getByRole('button', { name: 'Allow' }).click();
  await page.waitForURL(`${redirectUri}**`);

  const callbackUrl = new URL(page.url());
  expect(callbackUrl.searchParams.get('state')).toBe(state);
  expect(callbackUrl.searchParams.get('error')).toBeNull();
  const code = callbackUrl.searchParams.get('code');
  expect(code).toBeTruthy();

  const tokenResponse = await request.post(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      headers: { Origin: BASE_URL },
      form: {
        grant_type: 'authorization_code',
        client_id: clientId,
        code: code!,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: MCP_RESOURCE,
      },
    },
  );
  const tokenText = await tokenResponse.text();
  expect(tokenResponse.ok(), tokenText).toBe(true);
  const token = JSON.parse(tokenText) as TokenResponse;
  expect(token.access_token).toBeTruthy();
  return { clientId, accessToken: token.access_token! };
}

let mcpRequestId = 1_000;

async function callMcpTool<T>(
  request: APIRequestContext,
  session: McpSession,
  name: McpToolName,
  args: Record<string, unknown>,
): Promise<McpResponse<McpToolResult<T>>> {
  mcpRequestId += 1;
  const response = await request.post(MCP_RESOURCE, {
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': name,
    },
    data: {
      jsonrpc: '2.0',
      id: mcpRequestId,
      method: 'tools/call',
      params: { name, arguments: args, _meta: MCP_ENVELOPE },
    },
  });
  const text = await response.text();
  expect(response.ok(), `${name}: ${text}`).toBe(true);
  return JSON.parse(text) as McpResponse<McpToolResult<T>>;
}

function expectToolError(
  body: McpResponse<McpToolResult<unknown>>,
  code: string,
): void {
  expect(body.error).toBeUndefined();
  expect(body.result?.isError, JSON.stringify(body)).toBe(true);
  expect(
    (body.result?.structuredContent as McpToolError | undefined)?.error,
  ).toMatchObject({ code, retryable: false });
}

test.afterAll(async () => {
  await pool.end();
});

test('@smoke MCP OAuth v2 exercises every read tool', async ({
  page,
  request,
}) => {
  // Keep the callback under an unauthenticated route prefix so middleware
  // does not replace the authorization response with a sign-in redirect.
  const redirectUri = `${BASE_URL}/auth/mcp-signin/test-callback`;
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');

  const metadataResponse = await request.get(
    `${BASE_URL}/.well-known/oauth-authorization-server/api/auth`,
  );
  expect(metadataResponse.ok()).toBe(true);
  const metadata =
    (await metadataResponse.json()) as AuthorizationServerMetadata;
  expect(metadata).toMatchObject({
    client_id_metadata_document_supported: true,
    code_challenge_methods_supported: expect.arrayContaining(['S256']),
    registration_endpoint: `${BASE_URL}/api/auth/oauth2/register`,
  });

  const registrationResponse = await request.post(
    metadata.registration_endpoint!,
    {
      // Playwright retains the locale cookie set by discovery, so Better Auth
      // correctly treats this as a browser-originated mutation and requires a
      // same-origin header. Ordinary server-side MCP clients send no cookies.
      headers: {
        Origin: BASE_URL,
        'User-Agent': 'besedy-mcp-e2e/1.0',
      },
      data: {
        application_type: 'native',
        client_name: 'Besedy MCP DCR E2E client',
        grant_types: ['authorization_code', 'refresh_token'],
        redirect_uris: [redirectUri],
        response_types: ['code'],
        scope: MCP_REQUESTED_SCOPES,
        token_endpoint_auth_method: 'none',
      },
    },
  );
  const registrationResponseText = await registrationResponse.text();
  expect(registrationResponse.status(), registrationResponseText).toBe(201);
  const registration = JSON.parse(
    registrationResponseText,
  ) as ClientRegistrationResponse;
  expect(registration).toMatchObject({
    client_id: expect.any(String),
    redirect_uris: [redirectUri],
    resources: expect.arrayContaining([MCP_RESOURCE]),
    token_endpoint_auth_method: 'none',
  });
  const clientId = registration.client_id;
  if (!clientId) {
    throw new Error('DCR response is missing client_id');
  }

  try {
    const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authorizeUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: MCP_REQUESTED_SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: MCP_RESOURCE,
    }).toString();

    await page.goto(authorizeUrl.toString());
    await signInWithMockOAuth(page, ROLE_EMAILS.host);
    await page.getByRole('button', { name: 'Allow' }).click();
    await page.waitForURL(`${redirectUri}**`);

    const callbackUrl = new URL(page.url());
    expect(callbackUrl.searchParams.get('state')).toBe(state);
    expect(callbackUrl.searchParams.get('error')).toBeNull();
    const code = callbackUrl.searchParams.get('code');
    expect(code).toBeTruthy();

    const tokenResponse = await request.post(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        headers: { Origin: BASE_URL },
        form: {
          grant_type: 'authorization_code',
          client_id: clientId,
          code: code!,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource: MCP_RESOURCE,
        },
      },
    );
    const tokenResponseText = await tokenResponse.text();
    expect(tokenResponse.ok(), tokenResponseText).toBe(true);
    const token = JSON.parse(tokenResponseText) as TokenResponse;
    expect(token.token_type).toBe('Bearer');
    expect(token.scope).toContain('besedy:read');
    expect(token.access_token).toBeTruthy();
    expect(token.refresh_token).toBeTruthy();
    expect(token.expires_in).toBe(MCP_ACCESS_TOKEN_EXPIRES_IN_SECONDS);

    const refresh = () =>
      request.post(`${BASE_URL}/api/auth/oauth2/token`, {
        headers: { Origin: BASE_URL },
        form: {
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: token.refresh_token!,
          resource: MCP_RESOURCE,
        },
      });
    const [firstRefreshResponse, retryRefreshResponse] = await Promise.all([
      refresh(),
      refresh(),
    ]);
    const firstRefreshText = await firstRefreshResponse.text();
    const retryRefreshText = await retryRefreshResponse.text();
    expect(firstRefreshResponse.ok(), firstRefreshText).toBe(true);
    expect(retryRefreshResponse.ok(), retryRefreshText).toBe(true);

    const refreshedToken = JSON.parse(firstRefreshText) as TokenResponse;
    const retriedToken = JSON.parse(retryRefreshText) as TokenResponse;
    expect(refreshedToken).toMatchObject({
      token_type: 'Bearer',
      access_token: expect.any(String),
      refresh_token: expect.any(String),
    });
    expect(retriedToken).toMatchObject({
      token_type: refreshedToken.token_type,
      scope: refreshedToken.scope,
      access_token: refreshedToken.access_token,
      refresh_token: refreshedToken.refresh_token,
    });
    for (const expiresIn of [
      refreshedToken.expires_in,
      retriedToken.expires_in,
    ]) {
      expect(expiresIn).toBeGreaterThanOrEqual(
        MCP_ACCESS_TOKEN_EXPIRES_IN_SECONDS - 2,
      );
      expect(expiresIn).toBeLessThanOrEqual(
        MCP_ACCESS_TOKEN_EXPIRES_IN_SECONDS,
      );
    }
    token.access_token = refreshedToken.access_token;
    token.refresh_token = refreshedToken.refresh_token;

    const tokenParts = token.access_token!.split('.');
    expect(tokenParts, 'MCP access token must be a signed JWT').toHaveLength(3);
    const accessTokenClaims = JSON.parse(
      Buffer.from(tokenParts[1]!, 'base64url').toString('utf8'),
    ) as AccessTokenClaims;
    expect(
      Array.isArray(accessTokenClaims.aud)
        ? accessTokenClaims.aud
        : [accessTokenClaims.aud],
    ).toContain(MCP_RESOURCE);
    expect(accessTokenClaims).toMatchObject({
      iss: `${BASE_URL}/api/auth`,
      jti: expect.any(String),
      scope: expect.stringContaining('besedy:read'),
      sub: expect.any(String),
    });
    const storedAccessToken = await pool.query<{
      id: string;
      refreshId: string | null;
      revoked: Date | null;
    }>(
      `SELECT "id", "refreshId", "revoked"
       FROM "oauthAccessToken"
       WHERE "token" = $1`,
      [createHash('sha256').update(token.access_token!).digest('base64url')],
    );
    expect(storedAccessToken.rows).toEqual([
      {
        id: accessTokenClaims.jti,
        refreshId: expect.any(String),
        revoked: null,
      },
    ]);

    const legacyHeaders = {
      Authorization: `Bearer ${token.access_token}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    };
    await pool.query(
      `UPDATE "oauthClient" SET "disabled" = TRUE WHERE "clientId" = $1`,
      [clientId],
    );
    try {
      const revokedClientResponse = await request.post(MCP_RESOURCE, {
        headers: legacyHeaders,
        data: {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/list',
          params: {},
        },
      });
      expect(revokedClientResponse.status()).toBe(403);
      expect(await revokedClientResponse.json()).toMatchObject({
        error: { message: 'Active Besedy MCP authorization is required' },
      });
    } finally {
      await pool.query(
        `UPDATE "oauthClient" SET "disabled" = FALSE WHERE "clientId" = $1`,
        [clientId],
      );
    }

    const legacyInitializeResponse = await request.post(MCP_RESOURCE, {
      headers: legacyHeaders,
      data: {
        jsonrpc: '2.0',
        id: 100,
        method: 'initialize',
        params: {
          protocolVersion: LEGACY_MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'besedy-legacy-e2e', version: '1.0.0' },
        },
      },
    });
    const legacyInitializeText = await legacyInitializeResponse.text();
    expect(legacyInitializeResponse.ok(), legacyInitializeText).toBe(true);
    expect(legacyInitializeResponse.headers()['mcp-session-id']).toBeUndefined();
    expect(parseLegacyMcpResponse(legacyInitializeText, 100)).toMatchObject({
      jsonrpc: '2.0',
      id: 100,
      result: {
        protocolVersion: LEGACY_MCP_PROTOCOL_VERSION,
        serverInfo: { name: 'besedy' },
        capabilities: { tools: {} },
      },
    });

    const legacyToolHeaders = {
      ...legacyHeaders,
      'MCP-Protocol-Version': LEGACY_MCP_PROTOCOL_VERSION,
    };
    const legacyToolsResponse = await request.post(MCP_RESOURCE, {
      headers: legacyToolHeaders,
      data: {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/list',
        params: {},
      },
    });
    const legacyToolsText = await legacyToolsResponse.text();
    expect(legacyToolsResponse.ok(), legacyToolsText).toBe(true);
    const legacyToolsBody = parseLegacyMcpResponse<{
      tools: Array<{ name: string }>;
    }>(legacyToolsText, 101);
    expect(legacyToolsBody.error).toBeUndefined();

    const legacyTranscriptResponse = await request.post(MCP_RESOURCE, {
      headers: legacyToolHeaders,
      data: {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: {
          name: 'get_transcript',
          arguments: { audioHash: MCP_FIXTURE_RECORDING.hash, mode: 'full' },
        },
      },
    });
    const legacyTranscriptText = await legacyTranscriptResponse.text();
    expect(legacyTranscriptResponse.ok(), legacyTranscriptText).toBe(true);
    const legacyTranscriptBody = parseLegacyMcpResponse<McpToolResult<{
      catalogId: string;
      audioHash: string;
      segments: { items: Array<{ text: string }>; totalMatching: number };
    }>>(legacyTranscriptText, 102);
    expect(legacyTranscriptBody.error).toBeUndefined();
    expect(legacyTranscriptBody.result?.isError, legacyTranscriptText).not.toBe(true);
    expect(legacyTranscriptBody.result?.structuredContent).toMatchObject({
      catalogId: TEST_CATALOG_ID,
      audioHash: MCP_FIXTURE_RECORDING.hash,
      segments: { totalMatching: 2 },
    });
    expect(legacyTranscriptBody.result?.structuredContent.segments.items[0]?.text)
      .toBe('Besedy MCP transcript fixture opens the discussion.');

    const envelope = {
      'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientInfo': {
        name: 'besedy-e2e',
        version: '1.0.0',
      },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const mcpHeaders = {
      Authorization: `Bearer ${token.access_token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    };

    const toolsResponse = await request.post(MCP_RESOURCE, {
      headers: { ...mcpHeaders, 'Mcp-Method': 'tools/list' },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: envelope },
      },
    });
    const toolsResponseText = await toolsResponse.text();
    expect(toolsResponse.ok(), toolsResponseText).toBe(true);
    const toolsBody = JSON.parse(toolsResponseText) as McpResponse<{
      tools: Array<{ name: string }>;
    }>;
    expect(toolsBody.error).toBeUndefined();
    // The client requests every advertised scope, besedy:bookmarks included.
    expect(toolsBody.result?.tools.map((tool) => tool.name)).toEqual([
      'who_am_i',
      'list_locations',
      'list_recorders',
      'list_events',
      'get_event',
      'get_recording',
      'get_transcript',
      'search_transcripts',
      'find_transcript_mentions',
      'list_bookmarks',
    ]);
    expect(legacyToolsBody.result?.tools.map((tool) => tool.name)).toEqual(
      toolsBody.result?.tools.map((tool) => tool.name),
    );

    const identityResponse = await request.post(MCP_RESOURCE, {
      headers: {
        ...mcpHeaders,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'who_am_i',
      },
      data: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'who_am_i',
          arguments: {},
          _meta: envelope,
        },
      },
    });
    const identityResponseText = await identityResponse.text();
    expect(identityResponse.ok(), identityResponseText).toBe(true);
    const identityBody = JSON.parse(identityResponseText) as McpResponse<
      McpToolResult<Record<string, unknown>>
    >;
    expect(identityBody.result?.structuredContent).toMatchObject({
      account: {
        id: expect.any(String),
        name: 'Catalog Host',
        email: 'host@besedy.test',
      },
      authorization: {
        clientId,
        clientName: 'Besedy MCP DCR E2E client',
        grantedScopes: expect.arrayContaining([
          'profile',
          'email',
          'besedy:read',
        ]),
      },
    });
    // Exact key sets: the SDK forwards structuredContent unstripped, so an
    // extra field would reach agents without failing schema validation.
    const identity = identityBody.result!.structuredContent as {
      account: Record<string, unknown>;
      authorization: Record<string, unknown>;
    };
    expect(Object.keys(identity).sort()).toEqual(['account', 'authorization']);
    expect(Object.keys(identity.account).sort()).toEqual([
      'email',
      'id',
      'name',
    ]);
    expect(Object.keys(identity.authorization).sort()).toEqual([
      'archive',
      'clientId',
      'clientName',
      'grantedScopes',
    ]);

    const archive = identity.authorization.archive as { id: string; label: string | null };
    expect(archive.id).toBe(TEST_CATALOG_ID);
    expect(Object.keys(archive).sort()).toEqual(['id', 'label']);
    const catalogId = archive.id;

    for (const lookup of [
      { tool: 'list_locations', field: 'locations' },
      { tool: 'list_recorders', field: 'recorders' },
    ] as const) {
      const lookupResponse = await request.post(MCP_RESOURCE, {
        headers: {
          ...mcpHeaders,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': lookup.tool,
        },
        data: {
          jsonrpc: '2.0',
          id: lookup.tool === 'list_locations' ? 20 : 21,
          method: 'tools/call',
          params: {
            name: lookup.tool,
            arguments: { limit: 10 },
            _meta: envelope,
          },
        },
      });
      expect(lookupResponse.ok()).toBe(true);
      const lookupBody = (await lookupResponse.json()) as McpResponse<
        McpToolResult<{
          catalogId: string;
          locations?: Array<{ id: number; name: string }>;
          recorders?: Array<{ id: number; name: string }>;
          nextCursor: string | null;
        }>
      >;
      expect(lookupBody.error).toBeUndefined();
      expect(lookupBody.result?.isError).not.toBe(true);
      const lookupResult = lookupBody.result?.structuredContent;
      expect(lookupResult?.catalogId).toBe(catalogId);
      expect(lookupResult?.[lookup.field]?.length).toBeGreaterThan(0);
    }

    const expectedEvents = TEST_EVENTS.filter(
      (event) => event.dateYear === 2024 && event.released,
    );
    const listedEvents: McpListedEvent[] = [];
    let eventCursor: string | undefined;
    let eventPagesExhausted = false;
    for (
      let pageIndex = 0;
      pageIndex <= expectedEvents.length;
      pageIndex += 1
    ) {
      const eventsResponse = await request.post(MCP_RESOURCE, {
        headers: {
          ...mcpHeaders,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'list_events',
        },
        data: {
          jsonrpc: '2.0',
          id: 30 + pageIndex,
          method: 'tools/call',
          params: {
            name: 'list_events',
            arguments: {
              limit: 1,
              order: 'asc',
              date: { year: 2024 },
              ...(eventCursor ? { cursor: eventCursor } : {}),
            },
            _meta: envelope,
          },
        },
      });
      expect(eventsResponse.ok()).toBe(true);
      const eventsBody = (await eventsResponse.json()) as McpResponse<
        McpToolResult<{
          catalogId: string;
          events: McpListedEvent[];
          nextCursor: string | null;
        }>
      >;
      expect(eventsBody.error).toBeUndefined();
      expect(eventsBody.result?.isError).not.toBe(true);
      const eventPage = eventsBody.result?.structuredContent;
      expect(eventPage?.catalogId).toBe(catalogId);
      expect(eventPage?.events).toHaveLength(1);
      listedEvents.push(...eventPage!.events);
      if (eventPage!.nextCursor === null) {
        eventPagesExhausted = true;
        break;
      }
      eventCursor = eventPage!.nextCursor;
    }

    expect(eventPagesExhausted).toBe(true);
    expect(listedEvents).toHaveLength(expectedEvents.length);
    expect(new Set(listedEvents.map((event) => event.id)).size).toBe(
      listedEvents.length,
    );
    expect(listedEvents).toEqual(
      [...listedEvents].sort(compareMcpListedEvents),
    );
    const event = listedEvents.find(
      (candidate) =>
        candidate.date.year === 2024 &&
        candidate.date.month === 3 &&
        candidate.date.day === 15 &&
        candidate.location.name === 'Location X',
    );
    expect(event).toBeTruthy();
    expect(event?.webUrl).toBe(
      `${BASE_URL}/catalog/${catalogId}/event/${event?.id}`,
    );
    expect(Object.keys(event!).sort()).toEqual([
      'date',
      'id',
      'location',
      'webUrl',
    ]);

    const eventResponse = await request.post(MCP_RESOURCE, {
      headers: {
        ...mcpHeaders,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'get_event',
      },
      data: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'get_event',
          arguments: { eventId: event!.id, recordingLimit: 100 },
          _meta: envelope,
        },
      },
    });
    expect(eventResponse.ok()).toBe(true);
    const eventBody = (await eventResponse.json()) as McpResponse<
      McpToolResult<{
        catalogId: string;
        event: {
          id: number;
          webUrl: string;
          recordings: {
            items: Array<{
              audioHash: string;
              webUrl: string;
              isPrimary: boolean;
            }>;
            totalVisible: number;
            nextOffset: number | null;
          };
        };
      }>
    >;
    expect(eventBody.error).toBeUndefined();
    expect(eventBody.result?.isError).not.toBe(true);
    expect(eventBody.result?.structuredContent.event.id).toBe(event!.id);
    expect(eventBody.result?.structuredContent.event.webUrl).toBe(
      event!.webUrl,
    );
    expect(
      eventBody.result?.structuredContent.event.recordings.items,
    ).toHaveLength(2);
    expect(
      eventBody.result?.structuredContent.event.recordings.totalVisible,
    ).toBeGreaterThan(1);
    expect(
      eventBody.result?.structuredContent.event.recordings.nextOffset,
    ).toBeNull();
    const eventRecording =
      eventBody.result?.structuredContent.event.recordings.items[0];
    expect(eventRecording?.webUrl).toBe(
      `${BASE_URL}/catalog/${catalogId}/recording/${eventRecording?.audioHash}`,
    );
    expect(Object.keys(eventRecording!).sort()).toEqual([
      'audioHash',
      'isPrimary',
      'webUrl',
    ]);

    const primaryRecording =
      eventBody.result?.structuredContent.event.recordings.items.find(
        (recording) => recording.isPrimary,
      );
    const audioHash = primaryRecording!.audioHash;
    expect(audioHash).toBe(MCP_FIXTURE_RECORDING.hash);
    const recordingResponse = await request.post(MCP_RESOURCE, {
      headers: {
        ...mcpHeaders,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'get_recording',
      },
      data: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'get_recording',
          arguments: { audioHash },
          _meta: envelope,
        },
      },
    });
    expect(recordingResponse.ok()).toBe(true);
    const recordingBody = (await recordingResponse.json()) as McpResponse<
      McpToolResult<{
        catalogId: string;
        recording: { audioHash: string; webUrl: string };
        event: { id: number; webUrl: string } | null;
      }>
    >;
    expect(recordingBody.error).toBeUndefined();
    expect(recordingBody.result?.isError).not.toBe(true);
    expect(recordingBody.result?.structuredContent.recording.audioHash).toBe(
      audioHash,
    );
    expect(recordingBody.result?.structuredContent.recording.webUrl).toBe(
      `${BASE_URL}/catalog/${catalogId}/recording/${audioHash}`,
    );
    expect(recordingBody.result?.structuredContent.event?.id).toBe(event!.id);
    expect(recordingBody.result?.structuredContent.event?.webUrl).toBe(
      event!.webUrl,
    );
    expect(recordingBody.result?.structuredContent.event).toMatchObject({
      date: event!.date,
      location: event!.location,
    });
    expect(
      Object.keys(recordingBody.result!.structuredContent.recording).sort(),
    ).toEqual([
      'album',
      'audioHash',
      'date',
      'durationHms',
      'location',
      'recorder',
      'title',
      'webUrl',
    ]);
    expect(
      Object.keys(recordingBody.result!.structuredContent.event!).sort(),
    ).toEqual(['date', 'id', 'isPrimary', 'location', 'webUrl']);
    expect(
      recordingBody.result?.structuredContent.recording,
    ).not.toHaveProperty('ready');
    expect(
      recordingBody.result?.structuredContent.recording,
    ).not.toHaveProperty('published');

    const transcriptResponse = await request.post(MCP_RESOURCE, {
      headers: {
        ...mcpHeaders,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'get_transcript',
      },
      data: {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'get_transcript',
          arguments: {
            audioHash,
            mode: 'full',
          },
          _meta: envelope,
        },
      },
    });
    expect(transcriptResponse.ok()).toBe(true);
    const transcriptBody = (await transcriptResponse.json()) as McpResponse<
      McpToolResult<{
        catalogId: string;
        audioHash: string;
        recordingWebUrl: string;
        segments: {
          items: Array<{
            segmentIndex: number;
            text: string;
            startSec: number;
            endSec: number;
            webUrl: string;
          }>;
          totalMatching: number;
        };
      }>
    >;
    expect(transcriptBody.error).toBeUndefined();
    expect(
      transcriptBody.result?.isError,
      JSON.stringify(transcriptBody),
    ).not.toBe(true);
    expect(transcriptBody.result?.structuredContent).toMatchObject({
      catalogId: catalogId,
      audioHash,
      recordingWebUrl: `${BASE_URL}/catalog/${catalogId}/recording/${audioHash}`,
      segments: {
        totalMatching: 2,
      },
    });
    expect(transcriptBody.result?.structuredContent).not.toHaveProperty(
      'backend',
    );
    expect(transcriptBody.result?.structuredContent).not.toHaveProperty(
      'availableBackends',
    );
    expect(
      transcriptBody.result?.structuredContent.segments.items,
    ).toHaveLength(2);
    expect(transcriptBody.result?.structuredContent.segments.items[0]).toEqual({
      segmentIndex: 0,
      text: 'Besedy MCP transcript fixture opens the discussion.',
      startSec: 0,
      endSec: 5,
      webUrl: `${BASE_URL}/catalog/${catalogId}/recording/${audioHash}?seek=0&end=5`,
    });
    expect(transcriptBody.result?.content?.[0]?.text).toContain(
      'Besedy MCP transcript fixture opens the discussion.',
    );

    const searchResponse = await request.post(MCP_RESOURCE, {
      headers: {
        ...mcpHeaders,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'search_transcripts',
      },
      data: {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'search_transcripts',
          arguments: {
            query: 'Besedy MCP deterministic search',
            limit: 5,
            contextChunks: 1,
            maxPerRecording: 2,
            filters: { eventIds: [event!.id] },
          },
          _meta: envelope,
        },
      },
    });
    expect(searchResponse.ok()).toBe(true);
    const searchBody = (await searchResponse.json()) as McpResponse<
      McpToolResult<{
        catalogId: string;
        query: string;
        results: Array<{
          rank: number;
          event: {
            id: number;
            webUrl: string;
            date: { year: number; month: number | null; day: number | null };
            location: { id: number; name: string };
          };
          recording: { audioHash: string };
          match: { text: string; webUrl: string };
          context: { beforeText: string | null; afterText: string | null };
          transcriptRequest: {
            audioHash: string;
            mode: 'page';
            startSec: number;
            endSec: number;
          };
        }>;
      }>
    >;
    expect(searchBody.error).toBeUndefined();
    expect(searchBody.result?.isError, JSON.stringify(searchBody)).not.toBe(
      true,
    );
    expect(searchBody.result?.structuredContent).toMatchObject({
      catalogId: catalogId,
      query: 'Besedy MCP deterministic search',
      results: [
        {
          rank: 1,
          event: {
            id: event!.id,
            webUrl: event!.webUrl,
            date: event!.date,
            location: event!.location,
          },
          recording: {
            audioHash,
          },
          match: {
            text: 'Deterministic Besedy MCP search evidence.',
            webUrl: `${BASE_URL}/catalog/${catalogId}/recording/${audioHash}?seek=5&end=10`,
          },
          context: {
            beforeText: 'Neighbor context before the deterministic evidence.',
            afterText: null,
          },
          transcriptRequest: {
            audioHash,
            mode: 'page',
            startSec: 0,
            endSec: 10,
          },
        },
      ],
    });
    expect(searchBody.result?.structuredContent.results[0]).not.toHaveProperty(
      'citation',
    );
    expect(searchBody.result?.structuredContent).not.toHaveProperty(
      'retrieval',
    );
    expect(
      searchBody.result?.structuredContent.results[0]?.transcriptRequest,
    ).not.toHaveProperty('backend');
    expect(searchBody.result?.content?.[0]?.text).toContain(
      'Deterministic Besedy MCP search evidence.',
    );
    expect(searchBody.result?.content?.[0]?.text).toContain(
      'ranked, non-exhaustive candidate',
    );
    expect(searchBody.result?.content?.[0]?.text).toContain(
      event!.location.name,
    );
    expect(searchBody.result?.content?.[0]?.text).toContain(
      `Event: ${event!.id} ${event!.webUrl}`,
    );
    expect(searchBody.result?.content?.[0]?.text).toContain(
      `Recording: ${audioHash}`,
    );
    expect(searchBody.result?.content?.[0]?.text).toContain(
      'Transcript request:',
    );
    expect(searchBody.result?.structuredContent.results[0]).not.toHaveProperty(
      'score',
    );
    expect(
      Object.keys(searchBody.result!.structuredContent.results[0]!.recording),
    ).toEqual(['audioHash']);

    const lexicalResponse = await request.post(MCP_RESOURCE, {
      headers: {
        ...mcpHeaders,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'find_transcript_mentions',
      },
      data: {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'find_transcript_mentions',
          arguments: {
            query: 'deterministic evidence',
            matchMode: 'phrase',
            limit: 5,
            contextChunks: 1,
            maxPerRecording: 2,
            filters: { eventIds: [event!.id] },
          },
          _meta: envelope,
        },
      },
    });
    expect(lexicalResponse.ok()).toBe(true);
    const lexicalBody = (await lexicalResponse.json()) as McpResponse<
      McpToolResult<{
        retrieval: {
          matchMode: string;
          totalMatches: number;
        };
        results: Array<{
          event: {
            id: number;
            date: { year: number; month: number | null; day: number | null };
            location: { id: number; name: string };
          };
          recording: { audioHash: string };
          match: { text: string };
          score?: number;
        }>;
      }>
    >;
    expect(lexicalBody.error).toBeUndefined();
    expect(lexicalBody.result?.structuredContent).toMatchObject({
      retrieval: {
        matchMode: 'phrase',
        totalMatches: 1,
      },
      results: [
        {
          event: {
            id: event!.id,
            date: event!.date,
            location: event!.location,
          },
          recording: { audioHash },
          match: { text: 'Deterministic Besedy MCP search evidence.' },
        },
      ],
    });
    expect(lexicalBody.result?.content?.[0]?.text).toContain(
      'complete count is a chunk-match count, not a distinct-event count',
    );
    expect(lexicalBody.result?.content?.[0]?.text).toContain(
      'Transcript request:',
    );
    expect(lexicalBody.result?.structuredContent.results[0]).not.toHaveProperty(
      'score',
    );

    const revocationResponse = await request.post(
      `${BASE_URL}/api/auth/oauth2/revoke`,
      {
        headers: { Origin: BASE_URL },
        form: {
          client_id: clientId,
          token: token.access_token!,
          token_type_hint: 'access_token',
        },
      },
    );
    expect(revocationResponse.ok(), await revocationResponse.text()).toBe(true);

    const revokedTokenResponse = await request.post(MCP_RESOURCE, {
      headers: { ...mcpHeaders, 'Mcp-Method': 'tools/list' },
      data: {
        jsonrpc: '2.0',
        id: 200,
        method: 'tools/list',
        params: { _meta: envelope },
      },
    });
    expect(revokedTokenResponse.status()).toBe(401);
    expect(revokedTokenResponse.headers()['www-authenticate']).toContain(
      'error="invalid_token"',
    );
    expect(await revokedTokenResponse.json()).toMatchObject({
      error: { message: 'The access token is inactive' },
    });
  } finally {
    await removeLocalTestClient(clientId);
  }
});

test('@smoke MCP enforces listener visibility and hidden-target semantics', async ({
  browser,
  request,
}) => {
  const releasedEvent = TEST_EVENTS.find(
    (event) =>
      event.released &&
      event.recordings.includes(MCP_FIXTURE_RECORDING.shortHash),
  )!;
  const unreleasedEvent = TEST_EVENTS.find((event) => !event.released)!;
  const hiddenRecording = TEST_AUDIO_FILES.find(
    (file) => file.shortHash === unreleasedEvent.recordings[0],
  )!;
  const eventIds = await pool.query<{ id: number; title: string }>(
    `SELECT "id", "title" FROM "catalog_event" WHERE "title" = ANY($1::text[])`,
    [[releasedEvent.title, unreleasedEvent.title]],
  );
  const releasedEventId = eventIds.rows.find(
    (row) => row.title === releasedEvent.title,
  )?.id;
  const unreleasedEventId = eventIds.rows.find(
    (row) => row.title === unreleasedEvent.title,
  )?.id;
  expect(releasedEventId).toBeDefined();
  expect(unreleasedEventId).toBeDefined();

  const listenerContext = await browser.newContext();
  const noAccessContext = await browser.newContext();
  const sessions: McpSession[] = [];
  try {
    // A LISTENER grant: every tool, released content only, transcripts allowed.
    const listener = await authorizeMcpSession(
      await listenerContext.newPage(),
      request,
      ROLE_EMAILS.listener,
    );
    sessions.push(listener);

    const archiveIdentity = await callMcpTool<{
      authorization: { archive: { id: string; label: string | null } | null };
    }>(request, listener, 'who_am_i', {});
    expect(archiveIdentity.result?.isError).not.toBe(true);
    const catalogId = archiveIdentity.result!.structuredContent.authorization.archive!.id;
    expect(catalogId).toBe(TEST_CATALOG_ID);

    const events = await callMcpTool<{ events: McpListedEvent[] }>(
      request,
      listener,
      'list_events',
      { limit: 100 },
    );
    expect(events.result?.isError).not.toBe(true);
    const listedIds = events.result!.structuredContent.events.map(
      (event) => event.id,
    );
    expect(listedIds).toContain(releasedEventId);
    expect(listedIds).not.toContain(unreleasedEventId);
    expect(listedIds).toHaveLength(
      TEST_EVENTS.filter((event) => event.released).length,
    );

    // Lookup tools must not leak metadata that only hidden content uses. The
    // unreleased seeded event is the only event at its location, and the
    // recording linked to it is one of three seeded recordings by its recorder.
    const locations = await callMcpTool<{
      locations: Array<{ name: string; eventCount: number }>;
    }>(request, listener, 'list_locations', {});
    expect(locations.result?.isError).not.toBe(true);
    expect(
      locations.result?.structuredContent.locations.map(
        ({ name, eventCount }) => ({ name, eventCount }),
      ),
    ).toEqual([
      {
        name: releasedEvent.location,
        eventCount: TEST_EVENTS.filter(
          (event) =>
            event.released && event.location === releasedEvent.location,
        ).length,
      },
    ]);
    expect(
      locations.result?.structuredContent.locations.map(({ name }) => name),
    ).not.toContain(unreleasedEvent.location);

    const releasedHashes = new Set(
      TEST_EVENTS.filter((event) => event.released).flatMap(
        (event) => event.recordings,
      ),
    );
    const expectedRecorderCounts = TEST_AUDIO_FILES.map((file, index) => ({
      // Mirrors prisma/seed-test.ts: even indexes use Recorder A, odd Recorder B.
      name: index % 2 === 0 ? 'Recorder A' : 'Recorder B',
      visible: releasedHashes.has(file.shortHash),
    })).reduce<Record<string, number>>((counts, { name, visible }) => {
      if (visible) counts[name] = (counts[name] ?? 0) + 1;
      return counts;
    }, {});
    const recorders = await callMcpTool<{
      recorders: Array<{ name: string; recordingCount: number }>;
    }>(request, listener, 'list_recorders', {});
    expect(recorders.result?.isError).not.toBe(true);
    expect(
      Object.fromEntries(
        recorders.result!.structuredContent.recorders.map(
          ({ name, recordingCount }) => [name, recordingCount],
        ),
      ),
    ).toEqual(expectedRecorderCounts);

    expectToolError(
      await callMcpTool(request, listener, 'get_event', {
        eventId: unreleasedEventId,
      }),
      'not_found',
    );
    expectToolError(
      await callMcpTool(request, listener, 'get_recording', {
        audioHash: hiddenRecording.hash,
      }),
      'not_found',
    );
    expectToolError(
      await callMcpTool(request, listener, 'get_transcript', {
        audioHash: hiddenRecording.hash,
        mode: 'page',
      }),
      'not_found',
    );
    expectToolError(
      await callMcpTool(request, listener, 'search_transcripts', {
        query: 'Besedy MCP deterministic search',
        filters: { eventIds: [unreleasedEventId] },
      }),
      'not_found',
    );
    expectToolError(
      await callMcpTool(request, listener, 'find_transcript_mentions', {
        query: 'deterministic evidence',
        filters: { audioHashes: [hiddenRecording.hash] },
      }),
      'not_found',
    );

    // Bookmarks are stored without an access check, so a bookmark on a
    // recording linked only to an unreleased event must stay hidden.
    const identity = await callMcpTool<{ account: { id: string } }>(
      request,
      listener,
      'who_am_i',
      {},
    );
    const listenerUserId = identity.result!.structuredContent.account.id;
    const bookmarkIds = ['e2emcpbookmarkvisible', 'e2emcpbookmarkhidden'];
    await pool.query(
      `INSERT INTO "recording_bookmark"
         ("id", "user_id", "workflow_group_id", "audio_hash", "position_sec",
          "comment", "excerpt", "updated_at")
       VALUES ($1, $3, $4, $5, 12, 'Visible bookmark comment', NULL, now()),
              ($2, $3, $4, $6, 3, 'Hidden bookmark comment', NULL, now())`,
      [
        ...bookmarkIds,
        listenerUserId,
        catalogId,
        MCP_FIXTURE_RECORDING.hash,
        hiddenRecording.hash,
      ],
    );
    try {
      const bookmarks = await callMcpTool<{
        bookmarks: Array<{
          id: string;
          comment: string | null;
          recording: { audioHash: string };
          transcriptRequest: { startSec: number; endSec: number } | null;
        }>;
      }>(request, listener, 'list_bookmarks', {});
      expect(bookmarks.result?.isError).not.toBe(true);
      expect(bookmarks.result?.structuredContent.bookmarks).toEqual([
        expect.objectContaining({
          id: 'e2emcpbookmarkvisible',
          comment: 'Visible bookmark comment',
          recording: expect.objectContaining({
            audioHash: MCP_FIXTURE_RECORDING.hash,
          }),
          transcriptRequest: expect.objectContaining({
            startSec: 0,
            endSec: 72,
          }),
        }),
      ]);
    } finally {
      await pool.query(
        `DELETE FROM "recording_bookmark" WHERE "id" = ANY($1::text[])`,
        [bookmarkIds],
      );
    }

    // Listener transcript access through MCP is a documented decision, not a
    // gap: see "Design decision: listener transcript access" in
    // docs/web/mcp-server.md.
    const transcript = await callMcpTool<{
      audioHash: string;
      segments: { items: unknown[]; totalMatching: number };
    }>(request, listener, 'get_transcript', {
      audioHash: MCP_FIXTURE_RECORDING.hash,
      mode: 'page',
    });
    expect(transcript.result?.isError, JSON.stringify(transcript)).not.toBe(
      true,
    );
    expect(transcript.result?.structuredContent.segments.totalMatching).toBe(2);

    const search = await callMcpTool<{
      results: Array<{
        event: { id: number };
        recording: { audioHash: string };
      }>;
    }>(request, listener, 'search_transcripts', {
      query: 'Besedy MCP deterministic search',
      filters: { eventIds: [releasedEventId] },
    });
    expect(search.result?.isError, JSON.stringify(search)).not.toBe(true);
    expect(search.result?.structuredContent.results[0]).toMatchObject({
      event: { id: releasedEventId },
      recording: { audioHash: MCP_FIXTURE_RECORDING.hash },
    });
    // The RAG mock returns a chunk from the event's secondary recording too;
    // by default only the primary recording is searched.
    expect(
      search.result?.structuredContent.results.map(
        (item) => item.recording.audioHash,
      ),
    ).toEqual([MCP_FIXTURE_RECORDING.hash]);

    const withSecondary = await callMcpTool<{
      results: Array<{ recording: { audioHash: string } }>;
    }>(request, listener, 'search_transcripts', {
      query: 'Besedy MCP deterministic search',
      filters: {
        eventIds: [releasedEventId],
        includeSecondaryRecordings: true,
      },
    });
    expect(
      withSecondary.result?.isError,
      JSON.stringify(withSecondary),
    ).not.toBe(true);
    expect(
      withSecondary.result?.structuredContent.results.map(
        (item) => item.recording.audioHash,
      ),
    ).toEqual([
      MCP_FIXTURE_RECORDING.hash,
      MCP_FIXTURE_SECONDARY_RECORDING.hash,
    ]);

    const primaryMentions = await callMcpTool<{
      retrieval: { totalMatches: number };
      results: Array<{ recording: { audioHash: string } }>;
    }>(request, listener, 'find_transcript_mentions', {
      query: 'deterministic evidence',
    });
    expect(
      primaryMentions.result?.isError,
      JSON.stringify(primaryMentions),
    ).not.toBe(true);
    expect(
      primaryMentions.result?.structuredContent.retrieval.totalMatches,
    ).toBe(1);

    const allMentions = await callMcpTool<{
      retrieval: { totalMatches: number };
      results: Array<{ recording: { audioHash: string } }>;
    }>(request, listener, 'find_transcript_mentions', {
      query: 'deterministic evidence',
      filters: { includeSecondaryRecordings: true },
    });
    expect(allMentions.result?.isError, JSON.stringify(allMentions)).not.toBe(
      true,
    );
    expect(allMentions.result?.structuredContent.retrieval.totalMatches).toBe(
      2,
    );
    expect(
      allMentions.result?.structuredContent.results.map(
        (item) => item.recording.audioHash,
      ),
    ).toEqual([
      MCP_FIXTURE_RECORDING.hash,
      MCP_FIXTURE_SECONDARY_RECORDING.hash,
    ]);

    // A valid bearer token does not replace active archive membership. The
    // resource must reject this actor before listing or running any tools.
    const noAccess = await authorizeMcpSession(
      await noAccessContext.newPage(),
      request,
      ROLE_EMAILS.noaccess,
    );
    sessions.push(noAccess);

    const denied = await request.post(MCP_RESOURCE, {
      headers: {
        Authorization: `Bearer ${noAccess.accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      },
      data: { jsonrpc: '2.0', id: ++mcpRequestId, method: 'tools/list' },
    });
    expect(denied.status()).toBe(403);
    await expect(denied.json()).resolves.toEqual({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Active Besedy portal access is required' },
      id: null,
    });
  } finally {
    await Promise.all(
      sessions.map((session) => removeLocalTestClient(session.clientId)),
    );
    await listenerContext.close();
    await noAccessContext.close();
  }
});

async function restartMcpTestWebContainer(
  request: APIRequestContext,
): Promise<void> {
  const webRoot = path.resolve(__dirname, '../..');
  execFileSync(
    'bash',
    ['../scripts/run_web_compose.sh', 'test', 'restart', 'web'],
    {
      cwd: webRoot,
      env: process.env,
      stdio: 'pipe',
    },
  );

  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const health = await request.get(`${BASE_URL}/api/health`);
      if (health.ok()) return;
    } catch {
      // Container is still restarting its HTTP listener.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Restarted MCP web server did not become healthy at ${BASE_URL}`);
}

test('MCP OAuth issues a refresh token without explicit offline_access and survives server restart', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const redirectUri = `${BASE_URL}/auth/mcp-signin/test-callback`;
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');

  // 1. Unauthenticated MCP probe advertises `besedy:read offline_access` and sets no locale cookie.
  const challengeResponse = await request.post(MCP_RESOURCE, {
    headers: { 'Content-Type': 'application/json' },
    data: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  });
  expect(challengeResponse.status()).toBe(401);
  expect(challengeResponse.headers()['set-cookie']).toBeUndefined();
  expect(challengeResponse.headers()['www-authenticate']).toContain(
    'scope="besedy:read offline_access"',
  );

  // Unknown well-known probes answer 404 directly rather than redirecting to /auth/signin with NEXT_LOCALE.
  const unknownWellKnown = await request.get(
    `${BASE_URL}/.well-known/openid-configuration`,
    { maxRedirects: 0 },
  );
  expect(unknownWellKnown.status()).toBe(404);
  expect(unknownWellKnown.headers()['location']).toBeUndefined();
  expect(unknownWellKnown.headers()['set-cookie']).toBeUndefined();

  const protectedResourceResponse = await request.get(
    `${BASE_URL}/.well-known/oauth-protected-resource/api/mcp`,
  );
  expect(protectedResourceResponse.ok()).toBe(true);
  expect(protectedResourceResponse.headers()['set-cookie']).toBeUndefined();

  const metadataResponse = await request.get(
    `${BASE_URL}/.well-known/oauth-authorization-server/api/auth`,
  );
  expect(metadataResponse.ok()).toBe(true);
  expect(metadataResponse.headers()['set-cookie']).toBeUndefined();
  const metadata =
    (await metadataResponse.json()) as AuthorizationServerMetadata;

  // 2. DCR without an Origin header succeeds even after discovery (no NEXT_LOCALE cookie jar pollution).
  const registrationResponse = await request.post(
    metadata.registration_endpoint!,
    {
      headers: { 'User-Agent': 'gemini-mcp-connector-e2e/1.0' },
      data: {
        application_type: 'native',
        client_name: 'Gemini MCP Connector E2E',
        grant_types: ['authorization_code', 'refresh_token'],
        redirect_uris: [redirectUri],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
      },
    },
  );
  const registrationText = await registrationResponse.text();
  expect(registrationResponse.status(), registrationText).toBe(201);
  const registration = JSON.parse(registrationText) as ClientRegistrationResponse & {
    client_secret?: string;
  };
  const clientId = registration.client_id;
  const clientSecret = registration.client_secret;
  expect(clientId).toBeTruthy();
  expect(clientSecret).toBeTruthy();

  try {
    // 3. Request ONLY `besedy:read` (omitting `offline_access`, as when derived from protected-resource metadata).
    const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authorizeUrl.search = new URLSearchParams({
      client_id: clientId!,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'besedy:read',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: MCP_RESOURCE,
    }).toString();

    await page.goto(authorizeUrl.toString());
    await signInWithMockOAuth(page, ROLE_EMAILS.listener);
    await page.getByRole('button', { name: 'Allow' }).click();
    await page.waitForURL(`${redirectUri}**`);

    const code = new URL(page.url()).searchParams.get('code');
    expect(code).toBeTruthy();

    // 4. Token exchange without Origin header succeeds and returns a refresh_token.
    const initialTokenResponse = await request.post(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        form: {
          grant_type: 'authorization_code',
          client_id: clientId!,
          client_secret: clientSecret!,
          code: code!,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource: MCP_RESOURCE,
        },
      },
    );
    const initialTokenText = await initialTokenResponse.text();
    expect(initialTokenResponse.ok(), initialTokenText).toBe(true);
    const initialToken = JSON.parse(initialTokenText) as TokenResponse;
    expect(initialToken.access_token).toBeTruthy();
    expect(initialToken.refresh_token).toBeTruthy();
    let currentRefreshToken = initialToken.refresh_token!;

    type WhoAmIResult = {
      account: { id: string };
      authorization: { clientId: string; grantedScopes: string[] };
    };

    const initialIdentity = await callMcpTool<WhoAmIResult>(
      request,
      { clientId: clientId!, accessToken: initialToken.access_token! },
      'who_am_i',
      {},
    );
    expect(initialIdentity.result?.isError).not.toBe(true);
    expect(initialIdentity.result?.structuredContent.authorization).toMatchObject({
      clientId: clientId!,
      grantedScopes: expect.arrayContaining(['besedy:read', 'offline_access']),
    });
    const authenticatedUserId = initialIdentity.result?.structuredContent.account.id;
    expect(authenticatedUserId).toBeTruthy();

    // 5. Restart the web server container and verify existing tokens + refresh rotation survive.
    await restartMcpTestWebContainer(request);

    const postRestartIdentity = await callMcpTool<WhoAmIResult>(
      request,
      { clientId: clientId!, accessToken: initialToken.access_token! },
      'who_am_i',
      {},
    );
    expect(postRestartIdentity.result?.isError).not.toBe(true);
    expect(postRestartIdentity.result?.structuredContent.account.id).toBe(
      authenticatedUserId,
    );

    // 6. Refresh twice across rotated refresh tokens after the server restart.
    let latestAccessToken = initialToken.access_token!;
    for (let cycle = 0; cycle < 2; cycle += 1) {
      const refreshResponse = await request.post(
        `${BASE_URL}/api/auth/oauth2/token`,
        {
          form: {
            grant_type: 'refresh_token',
            client_id: clientId!,
            client_secret: clientSecret!,
            refresh_token: currentRefreshToken,
          },
        },
      );
      const refreshText = await refreshResponse.text();
      expect(refreshResponse.ok(), refreshText).toBe(true);
      const refreshed = JSON.parse(refreshText) as TokenResponse;
      expect(refreshed.access_token).toBeTruthy();
      expect(refreshed.access_token).not.toBe(latestAccessToken);
      expect(refreshed.refresh_token).toBeTruthy();
      expect(refreshed.refresh_token).not.toBe(currentRefreshToken);
      currentRefreshToken = refreshed.refresh_token!;
      latestAccessToken = refreshed.access_token!;

      const refreshedIdentity = await callMcpTool<WhoAmIResult>(
        request,
        { clientId: clientId!, accessToken: latestAccessToken },
        'who_am_i',
        {},
      );
      expect(refreshedIdentity.result?.isError).not.toBe(true);
      expect(refreshedIdentity.result?.structuredContent.account.id).toBe(
        authenticatedUserId,
      );
    }

    // 7. Explicit refresh-token revocation terminates the grant immediately.
    const revokeResponse = await request.post(
      `${BASE_URL}/api/auth/oauth2/revoke`,
      {
        form: {
          client_id: clientId!,
          client_secret: clientSecret!,
          token: currentRefreshToken,
          token_type_hint: 'refresh_token',
        },
      },
    );
    expect(revokeResponse.ok(), await revokeResponse.text()).toBe(true);

    const postRevokeRefresh = await request.post(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        form: {
          grant_type: 'refresh_token',
          client_id: clientId!,
          client_secret: clientSecret!,
          refresh_token: currentRefreshToken,
        },
      },
    );
    expect(postRevokeRefresh.status()).toBe(400);
    await expect(postRevokeRefresh.json()).resolves.toMatchObject({
      error: 'invalid_grant',
    });
  } finally {
    await removeLocalTestClient(clientId!);
  }
});
