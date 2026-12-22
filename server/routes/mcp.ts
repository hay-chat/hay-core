import { Router, type Request, type RequestHandler, type Response } from "express";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createLogger } from "@server/lib/logger";
import { resolveMcpUser } from "@server/mcp/auth";
import { handleMcpRequest } from "@server/mcp/server";
import { rateLimitService } from "@server/services/rate-limit.service";
import {
  MCP_OAUTH_PATH,
  MCP_PATH,
  MCP_SCOPES,
  MCP_SUPPORTED_SCOPES,
  mcpIssuerUrl,
  mcpOAuthProvider,
  mcpResourceUrl,
  type McpGrantContext,
} from "@server/services/mcp-oauth.service";

/**
 * The Hay MCP server and its OAuth sign-in.
 *
 *   POST /v1/mcp                 the MCP endpoint (Streamable HTTP, stateless)
 *   /v1/oauth/{authorize,token,register,revoke}
 *   /.well-known/oauth-protected-resource[/v1/mcp]
 *   /.well-known/oauth-authorization-server[/v1/oauth]
 *
 * A client that calls /v1/mcp without a token gets a 401 naming the metadata
 * document; from there it registers, sends the person to the consent page and
 * comes back with a token (see services/mcp-oauth.service.ts). The two
 * `.well-known` paths must reach this server: where the dashboard shares the
 * host, the reverse proxy routes them here (selfhost/Caddyfile).
 */

const logger = createLogger("mcp");

/** Requests one connection may make per minute, on top of the per-address cap in lib/http-rate-limit.ts. */
const GRANT_REQUESTS_PER_MINUTE = 300;
const router = Router();

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";

function resourceMetadataUrl(): string {
  return new URL(`${PROTECTED_RESOURCE_PATH}${MCP_PATH}`, mcpResourceUrl()).href;
}

// Built per request: the URLs come from configuration read at call time.
const protectedResourceMetadata: RequestHandler = (req, res, next) =>
  metadataHandler({
    resource: mcpResourceUrl(),
    authorization_servers: [mcpIssuerUrl()],
    scopes_supported: MCP_SUPPORTED_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Hay",
  })(req, res, next);

const authorizationServerMetadata: RequestHandler = (req, res, next) => {
  const issuer = mcpIssuerUrl();
  return metadataHandler({
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: MCP_SUPPORTED_SCOPES,
    authorization_response_iss_parameter_supported: true,
  })(req, res, next);
};

// The path-specific documents are the ones the specifications name; the bare
// ones serve clients that only look at the root.
router.use(`${PROTECTED_RESOURCE_PATH}${MCP_PATH}`, protectedResourceMetadata);
router.use(PROTECTED_RESOURCE_PATH, protectedResourceMetadata);
router.use(`${AUTHORIZATION_SERVER_PATH}${MCP_OAUTH_PATH}`, authorizationServerMetadata);
router.use(AUTHORIZATION_SERVER_PATH, authorizationServerMetadata);

router.use(`${MCP_OAUTH_PATH}/authorize`, authorizationHandler({ provider: mcpOAuthProvider }));
router.use(`${MCP_OAUTH_PATH}/token`, tokenHandler({ provider: mcpOAuthProvider }));
router.use(
  `${MCP_OAUTH_PATH}/register`,
  clientRegistrationHandler({
    clientsStore: mcpOAuthProvider.clientsStore,
    clientIdGeneration: false,
  }),
);
router.use(`${MCP_OAUTH_PATH}/revoke`, revocationHandler({ provider: mcpOAuthProvider }));

function unauthorized(res: Response, message: string): void {
  res.set(
    "WWW-Authenticate",
    `Bearer error="invalid_token", error_description="${message}", resource_metadata="${resourceMetadataUrl()}"`,
  );
  res.status(401).json({ error: "invalid_token", error_description: message });
}

// No required scope is named here: a client asks for the scopes in the 401
// challenge when there are any, and would then never request write access.
// Without one it asks for everything the metadata lists, and the person
// chooses on the consent page. Every grant carries the read scope.
const bearerAuth: RequestHandler = (req, res, next) =>
  requireBearerAuth({
    verifier: mcpOAuthProvider,
    resourceMetadataUrl: resourceMetadataUrl(),
  })(req, res, next);

router.post(MCP_PATH, bearerAuth, (req: Request, res: Response) => {
  void (async () => {
    const auth = (req as Request & { auth?: AuthInfo }).auth;
    const grant = auth?.extra as McpGrantContext | undefined;
    if (!auth || !grant) return unauthorized(res, "Missing access token");

    try {
      const quota = await rateLimitService.checkKeyRateLimit(
        `mcp:${grant.grantId}`,
        GRANT_REQUESTS_PER_MINUTE,
        60,
      );
      if (quota.limited) {
        res.setHeader("Retry-After", "60");
        res.status(429).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Too many requests" },
          id: null,
        });
        return;
      }

      const user = await resolveMcpUser(grant);
      await handleMcpRequest(req, res, user, {
        canWrite: auth.scopes.includes(MCP_SCOPES.WRITE),
        clientName: grant.clientName,
      });
    } catch (error) {
      if (error instanceof InvalidTokenError) return unauthorized(res, error.message);
      logger.error({ err: error }, "MCP request failed");
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  })();
});

// Stateless: there is no event stream to open and no session to end.
router.all(MCP_PATH, (_req, res) => {
  res
    .status(405)
    .set("Allow", "POST")
    .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
});

export default router;
