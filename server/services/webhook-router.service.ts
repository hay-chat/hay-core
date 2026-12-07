import type { Request, Response } from "express";
import { runAsSystem, runInOrganization } from "@server/database/organization-context";
import { pluginManagerService } from "./plugin-manager.service";
import { pluginRegistryRepository } from "../repositories/plugin-registry.repository";
import { pluginInstanceRepository } from "../repositories/plugin-instance.repository";
import { pluginWebhookRouteRepository } from "../repositories/plugin-webhook-route.repository";
import {
  timingSafeCompare,
  verifyHmacSha256,
  verifyTimestampedHmacSha256,
} from "@server/lib/hmac-signature";
import { getPath } from "@server/lib/dot-path";
import { configEnvAllowList } from "@server/lib/plugin-env";
import { normalizeEmailAddressKey, verifySvixSignature } from "@server/lib/svix-signature";
import {
  claimWebhookDelivery,
  releaseWebhookDelivery,
  WEBHOOK_RETRY_AFTER_SECONDS,
  WebhookReplayUnavailableError,
} from "@server/lib/webhook-replay";
import type {
  WebhookDeauthorizationDescriptor,
  WebhookDedupeDescriptor,
  WebhookRouteKeyPathDescriptor,
  WebhookRoutingDescriptor,
} from "../types/plugin-sdk.types";
import { createLogger } from "@server/lib/logger";
import { parseSignedRequest } from "@server/lib/signed-request";
import { isValidUuid } from "@server/lib/validation/uuid";
import { getApiUrl } from "@server/config/env";
import { WORKER_HOST, workerFetch } from "@server/lib/worker-client";
import { providerPrivacyService } from "./provider-privacy.service";

const logger = createLogger("webhook-router");

/** Budget for the worker to handle one forwarded webhook. */
const WORKER_WEBHOOK_TIMEOUT_MS = 30_000;

/**
 * Headers that must never be forwarded to a plugin worker (credential leakage)
 * or that the proxy re-encodes. Mirrors proxy.ts.
 */
const STRIPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-forwarded-for",
  "x-real-ip",
  "proxy-authorization",
  "content-length",
]);

type RouteOwner = { organizationId: string; pluginInstanceId: string } | null;

/**
 * Generic, plugin-declared webhook router.
 *
 * A plugin can declare (as plain data, in its metadata) how Hay Core should
 * route a SINGLE shared webhook URL — one that carries no org identifier — out
 * to the right per-org workers. Core executes the declared strategy blindly and
 * never learns which provider this is. All provider-specific knowledge lives in
 * the plugin's declaration.
 *
 * @see WebhookRoutingDescriptor
 */
export class WebhookRouterService {
  /**
   * Load the webhook routing strategy a plugin declared in its metadata.
   *
   * @returns The descriptor, or null if the plugin does not declare one (the
   *   caller then falls back to the existing per-org webhook behavior).
   */
  async getRoutingDescriptor(pluginId: string): Promise<WebhookRoutingDescriptor | null> {
    const plugin = await runAsSystem("webhook routing: read the plugin's declared routing", () =>
      pluginRegistryRepository.findByPluginId(pluginId),
    );
    if (!plugin) {
      return null;
    }
    if (plugin.metadataState === "fresh") {
      return plugin.metadata?.webhookRouting ?? null;
    }

    // Metadata is only (re)fetched when a worker starts, and a shared webhook
    // carries no org to start one for. Borrow any org that has the plugin
    // enabled: starting its worker refreshes the plugin-global metadata.
    const instances = await runAsSystem(
      "webhook routing: list the organizations that installed the plugin",
      () => pluginInstanceRepository.findByPlugin(plugin.id),
    );
    const enabled = instances.find((instance) => instance.enabled);
    if (enabled) {
      try {
        await runInOrganization(enabled.organizationId, () =>
          pluginManagerService.startPluginWorker(enabled.organizationId, pluginId),
        );
      } catch (err) {
        logger.warn({ err, pluginId }, "Metadata refresh for webhook routing failed");
      }
    }
    const refreshed = pluginManagerService.getPlugin(pluginId) ?? plugin;
    return refreshed.metadata?.webhookRouting ?? null;
  }

  /**
   * Handle a shared webhook request for a plugin that declares a routing
   * strategy. The caller has already confirmed the plugin declares
   * `webhookRouting` and that no org id is present in the request.
   */
  async handle(
    req: Request,
    res: Response,
    pluginId: string,
    routing: WebhookRoutingDescriptor,
  ): Promise<void> {
    // GET → verification handshake (no signature; echo the challenge).
    if (req.method === "GET") {
      await this.handleVerification(req, res, pluginId, routing);
      return;
    }

    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    // POST → verify HMAC once over the exact raw bytes, then fan out.
    const rawBody = this.getRawBody(req);
    if (!rawBody) {
      logger.warn({ pluginId }, "Shared webhook POST missing raw body; rejecting");
      res.status(400).json({ error: "Missing request body" });
      return;
    }

    const secret = await this.pluginEnvValue(pluginId, routing.signature.secretEnv);
    if (!secret) {
      logger.error(
        { pluginId, secretEnv: routing.signature.secretEnv },
        "Shared webhook signing secret not configured",
      );
      res.status(500).json({ error: "Webhook secret not configured" });
      return;
    }

    if (!this.verifySignature(req, rawBody, routing, secret)) {
      logger.warn(
        { pluginId, format: routing.signature.format },
        "Shared webhook signature verification failed",
      );
      res.status(401).json({ error: "Invalid signature" });
      return;
    }

    // Signature is valid → parse the body and resolve routing keys.
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    } catch {
      logger.warn({ pluginId }, "Shared webhook body is not valid JSON");
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }

    // Svix deliveries carry a unique id: process each one once. (Plain HMAC
    // formats have no delivery id or timestamp, and two legitimate events can
    // have identical bodies, so they are not deduplicated here.)
    const deliveryId = routing.signature.format === "svix" ? req.headers["svix-id"] : undefined;
    const claims: Array<{ namespace: string; id: string }> = [];
    let byOrg: Awaited<ReturnType<typeof this.groupByOrg>>;
    const dedupeKey = routing.dedupe ? extractDedupeKey(routing.dedupe, req, rawBody, body) : null;
    try {
      if (typeof deliveryId === "string") {
        const namespace = deliveryNamespace(pluginId);
        if (!(await claimWebhookDelivery(namespace, deliveryId))) {
          res.status(200).json({ received: true, duplicate: true });
          return;
        }
        claims.push({ namespace, id: deliveryId });
      }

      byOrg = await this.groupByOrg(pluginId, routing, body);

      // Plugin-declared dedupe: claim the key once per routed org. A delivery
      // every org has already seen is acknowledged without forwarding.
      if (dedupeKey !== null && byOrg.size > 0) {
        for (const organizationId of Array.from(byOrg.keys())) {
          const namespace = dedupeNamespace(pluginId, organizationId);
          const fresh = await claimWebhookDelivery(
            namespace,
            dedupeKey,
            routing.dedupe?.windowSeconds,
          );
          if (fresh) {
            claims.push({ namespace, id: dedupeKey });
          } else {
            byOrg.delete(organizationId);
          }
        }
        if (byOrg.size === 0) {
          res.status(200).json({ received: true, duplicate: true });
          return;
        }
      }
    } catch (error) {
      if (!(error instanceof WebhookReplayUnavailableError)) throw error;
      // The provider will retry; ids claimed so far must not make that retry a duplicate.
      await Promise.all(claims.map(({ namespace, id }) => releaseWebhookDelivery(namespace, id)));
      res.setHeader("Retry-After", String(WEBHOOK_RETRY_AFTER_SECONDS));
      res.status(503).json({ error: "Temporarily unavailable" });
      return;
    }

    // Opt-in: answer only once every routed worker has the delivery, so a
    // provider that retries a non-2xx answer re-sends what a worker failed to
    // take. Nothing routed means nothing to wait for.
    if (routing.ack === "after-forward" && byOrg.size > 0) {
      let failedOrgs: number;
      try {
        failedOrgs = await this.forwardAll(pluginId, routing, body, byOrg, req, dedupeKey);
      } catch (err) {
        logger.error({ err, pluginId }, "Unexpected error during shared webhook dispatch");
        failedOrgs = byOrg.size;
      }
      if (failedOrgs === 0) {
        res.status(200).json({ received: true });
        return;
      }
      // The delivery-id claim covers every org, so the retry needs it back.
      // Per-org dedupe claims of the failed orgs were released by forwardAll;
      // the orgs that took the delivery keep theirs and skip the retry.
      await Promise.all(
        claims
          .filter(({ namespace }) => namespace === deliveryNamespace(pluginId))
          .map(({ namespace, id }) => releaseWebhookDelivery(namespace, id)),
      );
      res.setHeader("Retry-After", String(WEBHOOK_RETRY_AFTER_SECONDS));
      res.status(503).json({ error: "Temporarily unavailable" });
      return;
    }

    // Respond 200 promptly; forwarding happens asynchronously so a slow or
    // failing worker never blocks the provider's delivery pipeline.
    res.status(200).json({ received: true });

    void this.forwardAll(pluginId, routing, body, byOrg, req, dedupeKey).catch((err) => {
      logger.error({ err, pluginId }, "Unexpected error during shared webhook dispatch");
    });
  }

  /**
   * Verify the shared-webhook signature with the declared format.
   */
  private verifySignature(
    req: Request,
    rawBody: Buffer,
    routing: WebhookRoutingDescriptor,
    secret: string,
  ): boolean {
    const header = (name: string): string | undefined => {
      const value = req.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    };

    if (routing.signature.format === "svix") {
      return verifySvixSignature(
        rawBody,
        {
          id: header("svix-id"),
          timestamp: header("svix-timestamp"),
          signature: header(routing.signature.header),
        },
        secret,
      );
    }

    if (routing.signature.format === "sha256-hmac-timestamped") {
      return verifyTimestampedHmacSha256(
        rawBody,
        header(routing.signature.header),
        secret,
        routing.signature.signatureKey,
      );
    }

    return verifyHmacSha256(
      rawBody,
      header(routing.signature.header),
      secret,
      routing.signature.format === "sha256-hmac-base64" ? "base64" : "hex",
    );
  }

  /**
   * Handle a provider deauthorize / data-deletion callback for a plugin that
   * declares `webhookRouting.deauthorization`. Verifies the signed request,
   * resolves the owning org from the routing key in its payload, and
   * disconnects that org's instance: clears its credentials and routing keys
   * and stops its worker so no cached token survives.
   *
   * Data deletion also erases, in every org with this plugin installed, the
   * customers whose channel identity is the payload's routing key (the
   * person's provider-scoped id), as background jobs. It answers
   * `{ url, confirmation_code }` as the provider requires; the code is stored
   * with those jobs and `url` is the status page served by
   * `handleDataDeletionStatus`.
   */
  async handleDeauthorization(
    req: Request,
    res: Response,
    pluginId: string,
    descriptor: WebhookDeauthorizationDescriptor,
    kind: "deauthorize" | "data-deletion",
  ): Promise<void> {
    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    const secret = await this.pluginEnvValue(pluginId, descriptor.secretEnv);
    if (!secret) {
      logger.error(
        { pluginId, secretEnv: descriptor.secretEnv },
        "Deauthorization signing secret not configured",
      );
      res.status(500).json({ error: "Signing secret not configured" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const payload = parseSignedRequest(body[descriptor.param], secret);
    if (!payload) {
      logger.warn({ pluginId, kind }, "Deauthorization signed request invalid");
      res.status(400).json({ error: "Invalid signed request" });
      return;
    }

    const keyValue = getPath(payload, descriptor.keyPath);
    if (keyValue === undefined || keyValue === null) {
      res.status(400).json({ error: "Signed request missing routing key" });
      return;
    }

    const owner = await findRouteOwner(pluginId, String(keyValue));
    if (owner) {
      await runInOrganization(owner.organizationId, async () => {
        await pluginInstanceRepository.clearAuthState(owner.pluginInstanceId, owner.organizationId);
        await pluginWebhookRouteRepository.clearForInstance(owner.pluginInstanceId);
        await pluginManagerService
          .stopPluginWorker(owner.organizationId, pluginId)
          .catch((err) => logger.warn({ err, pluginId }, "Failed to stop worker on deauthorize"));
      });
      logger.info(
        { pluginId, organizationId: owner.organizationId, kind },
        "Plugin instance disconnected by provider callback",
      );
    } else {
      // Nothing stored for this key (never connected, or already removed).
      logger.info({ pluginId, kind }, "Deauthorization for unknown routing key; nothing to remove");
    }

    if (kind === "deauthorize") {
      res.status(200).json({ success: true });
      return;
    }

    const confirmationCode = await runAsSystem(
      "provider data deletion: search every organization with this plugin",
      () => providerPrivacyService.eraseProviderIdentity(pluginId, String(keyValue)),
    );
    res.status(200).json({
      url: `${getApiUrl()}/v1/plugins/${encodeURIComponent(pluginId)}/data-deletion?code=${confirmationCode}`,
      confirmation_code: confirmationCode,
    });
  }

  /**
   * Public status page for a data-deletion confirmation code issued by
   * `handleDeauthorization`: in progress until every erasure job filed under
   * it has run.
   */
  async handleDataDeletionStatus(req: Request, res: Response, pluginId: string): Promise<void> {
    const code = req.query.code;
    if (typeof code !== "string" || !isValidUuid(code)) {
      res.status(400).send("Invalid confirmation code");
      return;
    }

    const status = await runAsSystem("provider data deletion: status by confirmation code", () =>
      providerPrivacyService.getConfirmationStatus(pluginId, code),
    );
    if (!status) {
      res.status(404).send("Unknown confirmation code");
      return;
    }

    const heading = {
      completed: "Data deletion completed",
      in_progress: "Data deletion in progress",
      failed: "Data deletion failed. Please submit the request again.",
    }[status];
    res
      .status(200)
      .type("html")
      .send(
        `<html><head><title>Data deletion status</title></head><body>` +
          `<h1>${heading}</h1>` +
          `<p>Confirmation code: <code>${code}</code></p>` +
          `<p>Hay.chat removes the access token and account identifiers it stored for this ` +
          `connection, and the conversations, messages and contact details it held for you.</p>` +
          `</body></html>`,
      );
  }

  /**
   * GET verification handshake. Echoes the challenge param when the mode is
   * "subscribe" and the supplied verify token matches the plugin's declared
   * token source (env var or — looked up per plugin — instance config field).
   */
  private async handleVerification(
    req: Request,
    res: Response,
    pluginId: string,
    routing: WebhookRoutingDescriptor,
  ): Promise<void> {
    const challenge = routing.verificationChallenge;
    if (!challenge) {
      res.status(200).send("OK");
      return;
    }

    const mode = req.query[challenge.modeParam];
    const token = req.query[challenge.verifyTokenParam];
    const challengeValue = req.query[challenge.challengeParam];

    if (mode !== "subscribe" || typeof token !== "string") {
      res.status(403).send("Verification failed");
      return;
    }

    const expectedToken = await this.pluginEnvValue(pluginId, challenge.verifyTokenEnv);
    if (
      expectedToken &&
      timingSafeCompare(token, expectedToken) &&
      typeof challengeValue === "string"
    ) {
      res.status(200).send(challengeValue);
      return;
    }

    res.status(403).send("Verification failed");
  }

  /**
   * The value of a host env var named by a plugin's webhook declaration. The
   * declaration comes from the running worker, so the name only resolves when
   * the plugin's static manifest may read it (see `configEnvAllowList`).
   */
  private async pluginEnvValue(
    pluginId: string,
    envName: string | undefined,
  ): Promise<string | undefined> {
    if (!envName) return undefined;
    const plugin = await runAsSystem("webhook routing: read the plugin's allowed env names", () =>
      pluginRegistryRepository.findByPluginId(pluginId),
    );
    return configEnvAllowList(plugin).has(envName) ? process.env[envName] : undefined;
  }

  /**
   * Resolve routing keys to orgs and group items per org.
   *
   * Without `routeKeyPath.nested`, every item goes whole to the org owning its
   * item-level key. With `nested`, each item's sub-array is split per sub-item
   * owner: known nested keys route to their org, unknown nested keys are
   * dropped (never falling back to the item owner), and sub-items without a
   * nested key go to the item-level owner. Each org receives one clone of the
   * item holding only its own sub-items.
   */
  private async groupByOrg(
    pluginId: string,
    routing: WebhookRoutingDescriptor,
    body: Record<string, unknown>,
  ): Promise<Map<string, unknown[]>> {
    const { itemsPath, keyPath, nested } = routing.routeKeyPath;
    const extractKey = (source: unknown, path: string): string | undefined =>
      routingKey(source, path, routing.routeKeyPath.keyTransform);

    // "." = the body is one event (no array); it is routed and forwarded whole.
    const items = itemsPath === "." ? [body] : getPath(body, itemsPath);
    const byOrg = new Map<string, unknown[]>();
    if (!Array.isArray(items)) {
      logger.warn({ pluginId, itemsPath }, "Shared webhook itemsPath did not resolve to an array");
      return byOrg;
    }

    // One repository lookup per distinct key within this delivery.
    const ownerCache = new Map<string, Promise<RouteOwner>>();
    const resolveOwner = (routingKey: string): Promise<RouteOwner> => {
      let pending = ownerCache.get(routingKey);
      if (!pending) {
        pending = findRouteOwner(pluginId, routingKey);
        ownerCache.set(routingKey, pending);
      }
      return pending;
    };

    // Group items by org, preserving the original top-level fields.
    const addToOrg = (organizationId: string, item: unknown): void => {
      const list = byOrg.get(organizationId) ?? [];
      list.push(item);
      byOrg.set(organizationId, list);
    };

    for (const rawItem of items) {
      const itemKey = extractKey(rawItem, keyPath);
      let itemOwner: RouteOwner = null;
      if (itemKey === undefined) {
        logger.debug({ pluginId, keyPath }, "Shared webhook item missing routing key");
      } else {
        itemOwner = await resolveOwner(itemKey);
        if (!itemOwner) {
          logger.info({ pluginId, routingKey: itemKey }, "Unknown routing key for shared webhook");
        }
      }

      const subItems = nested ? getPath(rawItem, nested.itemsPath) : undefined;
      if (!nested || !Array.isArray(subItems)) {
        // No nested routing: the whole item goes to its item-level owner.
        if (itemOwner) {
          addToOrg(itemOwner.organizationId, rawItem);
        } else {
          logger.debug({ pluginId }, "Shared webhook item has no owner; dropping");
        }
        continue;
      }

      // Nested routing: split the sub-array by sub-item owner.
      const subItemsByOrg = new Map<string, unknown[]>();
      for (const subItem of subItems) {
        const subKey = extractKey(subItem, nested.keyPath);
        let owner: RouteOwner;
        if (subKey === undefined) {
          // Account-level sub-item: belongs to the item-level owner.
          owner = itemOwner;
        } else {
          owner = await resolveOwner(subKey);
          if (!owner) {
            logger.info(
              { pluginId, routingKey: subKey },
              "Unknown nested routing key for shared webhook; dropping sub-item",
            );
          }
        }
        if (!owner) {
          continue;
        }
        const list = subItemsByOrg.get(owner.organizationId) ?? [];
        list.push(subItem);
        subItemsByOrg.set(owner.organizationId, list);
      }

      for (const [organizationId, orgSubItems] of subItemsByOrg) {
        addToOrg(organizationId, withPath(rawItem, nested.itemsPath, orgSubItems));
      }
    }

    return byOrg;
  }

  /**
   * Forward each org's items to its worker. When the delivery was claimed for
   * dedupe, a failed org's claim is released so the provider's retry of the
   * same delivery is accepted.
   *
   * @returns How many orgs' workers did not accept the delivery.
   */
  private async forwardAll(
    pluginId: string,
    routing: WebhookRoutingDescriptor,
    body: Record<string, unknown>,
    byOrg: Map<string, unknown[]>,
    req: Request,
    dedupeKey: string | null,
  ): Promise<number> {
    const entries = Array.from(byOrg.entries());
    const results = await Promise.allSettled(
      entries.map(([organizationId, orgItems]) =>
        this.forwardToOrg(
          pluginId,
          organizationId,
          routing.routeKeyPath.itemsPath,
          body,
          orgItems,
          req,
        ),
      ),
    );

    let failedOrgs = 0;
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") {
        continue;
      }
      failedOrgs++;
      const organizationId = entries[index][0];
      logger.error(
        { err: result.reason, pluginId, organizationId },
        "Failed to forward shared webhook to org worker",
      );
      if (dedupeKey !== null) {
        await releaseWebhookDelivery(dedupeNamespace(pluginId, organizationId), dedupeKey);
      }
    }
    return failedOrgs;
  }

  /**
   * Start the org's worker and POST the reconstructed body (only that org's
   * items under `itemsPath`; with nested routing those items are already
   * filtered to the org's sub-items) to the worker's `/webhook` route. Reuses the
   * header-forwarding rules from proxy.ts and marks the request as already
   * signature-verified via an internal header.
   */
  private async forwardToOrg(
    pluginId: string,
    organizationId: string,
    itemsPath: string,
    originalBody: Record<string, unknown>,
    orgItems: unknown[],
    req: Request,
  ): Promise<void> {
    const worker = await runInOrganization(organizationId, () =>
      pluginManagerService.startPluginWorker(organizationId, pluginId),
    );

    const reconstructedBody =
      itemsPath === "." ? originalBody : setPath({ ...originalBody }, itemsPath, orgItems);
    const serialized = JSON.stringify(reconstructedBody);

    const headers: Record<string, string> = {};
    Object.entries(req.headers).forEach(([key, value]) => {
      if (STRIPPED_HEADERS.has(key.toLowerCase())) return;
      if (typeof value === "string") {
        headers[key] = value;
      } else if (Array.isArray(value)) {
        headers[key] = value[0];
      }
    });
    headers.host = `${WORKER_HOST}:${worker.port}`;
    headers["content-type"] = "application/json";

    const externalProto = req.get("x-forwarded-proto") || req.protocol;
    headers["x-original-url"] = `${externalProto}://${req.get("host")}${req.originalUrl}`;

    // The worker still recomputes the per-org body, so its own signature would
    // not match. Core already verified the shared signature over the raw bytes,
    // so tell the worker to trust this request.
    headers["x-hay-webhook-verified"] = "true";

    const response = await workerFetch(worker.port, "/webhook", {
      method: "POST",
      headers,
      body: serialized,
      signal: AbortSignal.timeout(WORKER_WEBHOOK_TIMEOUT_MS),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`Worker returned ${response.status}: ${text}`);
    }
  }

  /**
   * Read the exact raw request bytes captured by the body-parser `verify`
   * hook in main.ts (`req.rawBody`).
   */
  private getRawBody(req: Request): Buffer | null {
    const rawBody = (req as Request & { rawBody?: string }).rawBody;
    if (typeof rawBody === "string" && rawBody.length > 0) {
      return Buffer.from(rawBody, "utf8");
    }
    return null;
  }
}

/**
 * Which organization and instance own a routing key. Routing keys are unique
 * across organizations and the row is what reveals the organization, so only
 * this lookup runs in a system context.
 */
function findRouteOwner(pluginId: string, routingKey: string): Promise<RouteOwner> {
  return runAsSystem("webhook routing: find the owner of a routing key", () =>
    pluginWebhookRouteRepository.findByKey(pluginId, routingKey),
  );
}

/** Redis namespace for provider delivery ids (Svix): one per plugin, across orgs. */
function deliveryNamespace(pluginId: string): string {
  return `webhook-router:${pluginId}`;
}

/** Redis namespace for plugin-declared dedupe keys: one per plugin and org. */
function dedupeNamespace(pluginId: string, organizationId: string): string {
  return `webhook-dedupe:${pluginId}:${organizationId}`;
}

/**
 * Read the plugin-declared dedupe key from a verified delivery, or null when
 * the delivery carries none (it is then processed without dedupe).
 */
function extractDedupeKey(
  dedupe: WebhookDedupeDescriptor,
  req: Request,
  rawBody: Buffer,
  body: Record<string, unknown>,
): string | null {
  if (dedupe.source === "raw-body") {
    return rawBody.toString("utf8");
  }
  if (dedupe.source === "header") {
    const value = req.headers[dedupe.header.toLowerCase()];
    const first = Array.isArray(value) ? value[0] : value;
    return first ? first : null;
  }
  const value = getPath(body, dedupe.path);
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

/**
 * Extract and normalise one routing key. `"."` selects the item itself (for
 * plain-string arrays); `keyTransform` normalises the value so plugins can
 * register keys in a canonical form.
 */
function routingKey(
  source: unknown,
  path: string,
  transform: WebhookRouteKeyPathDescriptor["keyTransform"],
): string | undefined {
  const value = path === "." ? source : getPath(source, path);
  if (value === undefined || value === null) {
    return undefined;
  }
  const key = String(value);
  return transform === "email-address" ? normalizeEmailAddressKey(key) : key;
}

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** A declared path must never name a prototype property: writing there would pollute Object.prototype. */
function assertSafeSegments(segments: string[]): void {
  const unsafe = segments.find((segment) => UNSAFE_PATH_SEGMENTS.has(segment));
  if (unsafe) throw new Error(`Unsafe path segment "${unsafe}" in a webhook routing path`);
}

/**
 * Minimal dot-path setter that mutates and returns `target`, creating plain
 * intermediate objects as needed. Used to reconstruct a per-org body with only
 * that org's items under the declared itemsPath.
 */
function setPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): Record<string, unknown> {
  const segments = path.split(".");
  assertSafeSegments(segments);
  let current: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    // Repeats assertSafeSegments inline so static analysis sees the guard on this write.
    if (segment === "__proto__" || segment === "constructor" || segment === "prototype") {
      throw new Error(`Unsafe path segment "${segment}" in a webhook routing path`);
    }
    const next = current[segment];
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      current[segment] = {};
    }
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]] = value;
  return target;
}

/**
 * Immutable dot-path setter: returns a copy of `source` with `value` placed at
 * `path`, cloning every object along the path. Neither `source` nor any of its
 * nested objects is mutated, so per-org copies of the same item never share
 * the array that was replaced. Non-object segments are replaced by a fresh
 * object.
 */
function withPath(source: unknown, path: string, value: unknown): Record<string, unknown> {
  const [head, ...rest] = path.split(".");
  assertSafeSegments([head]);
  const base: Record<string, unknown> =
    typeof source === "object" && source !== null && !Array.isArray(source)
      ? { ...(source as Record<string, unknown>) }
      : {};
  base[head] = rest.length === 0 ? value : withPath(base[head], rest.join("."), value);
  return base;
}

export const webhookRouterService = new WebhookRouterService();

// Exported for unit tests of the no-eval path extractor / body reconstruction.
export const __webhookRouterInternals = {
  getPath,
  setPath,
  withPath,
  routingKey,
  extractDedupeKey,
};
