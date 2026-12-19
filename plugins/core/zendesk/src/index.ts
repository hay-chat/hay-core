import {
  defineHayPlugin,
  TICKET_CREATE_ROUTE,
  TICKET_FORM_ROUTE,
  type TicketCreateRequest,
} from "@hay/plugin-sdk";
import { zendesk, type ZendeskCredentials } from "./client.js";
import { channelWebhookUrl, ensureChannel, removeChannel } from "./channel-setup.js";
import { deliver } from "./deliver.js";
import { createTicket, readTicketForm } from "./tickets.js";
import { PluginApiClient } from "./plugin-api.js";
import { handleWebhook, type ChannelRuntime } from "./webhook.js";

const NOT_CONNECTED = { ok: false, code: "NOT_CONNECTED", message: "Zendesk is not connected" };

/**
 * Zendesk Plugin
 *
 * Connect your Zendesk account to manage tickets, customers, and support workflows.
 *
 * The MCP tools are always on. With "Answer tickets with the AI" (channelMode)
 * on, Zendesk is also a channel: the worker registers a webhook and a trigger
 * in Zendesk, public ticket comments become Hay.chat conversations, and the
 * AI's replies go back as public comments on the ticket.
 */
export default defineHayPlugin((globalCtx) => {
  /** Set by onStart for this org's worker once credentials are configured. */
  let credentials: ZendeskCredentials | null = null;
  /** Set by onStart when channel mode is on and the webhook is registered. */
  let channel: ChannelRuntime | null = null;
  /** This org's webhook URL, kept so a disable can find what onStart registered. */
  let webhookUrl: string | null = null;

  return {
    name: "Zendesk",

    /**
     * Global initialization - register config, auth, and UI
     */
    onInitialize(ctx) {
      globalCtx.logger.info("Initializing Zendesk plugin");

      // Register config schema for API token authentication
      ctx.register.config({
        subdomain: {
          type: "string",
          label: "Zendesk Subdomain",
          description: 'Your Zendesk subdomain (e.g., "mycompany" from mycompany.zendesk.com)',
          required: true,
          encrypted: false,
        },
        email: {
          type: "string",
          label: "Admin Email",
          description: "Email address of the Zendesk admin user",
          required: true,
          encrypted: false,
        },
        apiToken: {
          type: "string",
          label: "API Token",
          description: "Zendesk API token (generated in Admin Center → APIs → API Tokens)",
          required: true,
          encrypted: true, // Encrypt sensitive token
        },
        channelMode: {
          type: "boolean",
          label: "Answer tickets with the AI",
          description:
            "Make Zendesk a channel: Hay.chat adds a webhook and a trigger to your Zendesk account, answers new tickets and customer replies as a public comment, and stops when an agent replies. Off: the AI only looks things up in Zendesk.",
          required: false,
          default: false,
        },
      });

      // Register API key authentication (uses apiToken field)
      ctx.register.auth.apiKey({
        id: "apiToken",
        label: "Zendesk API Token",
        configField: "apiToken",
      });

      // Register UI page for setup tutorial
      ctx.register.ui.page({
        id: "setup-guide",
        title: "Setup Guide",
        component: "./components/settings/AfterSettings.vue",
        slot: "after-settings",
        icon: "book",
      });

      // Hand-off tickets (core-only routes): the prefill form and raising a ticket
      // when nobody on the team can take a conversation.
      ctx.register.route("POST", TICKET_FORM_ROUTE, async (_req, res) => {
        res.status(200).json(credentials ? await readTicketForm(credentials) : NOT_CONNECTED);
      });
      ctx.register.route("POST", TICKET_CREATE_ROUTE, async (req, res) => {
        if (!credentials) {
          res.status(200).json(NOT_CONNECTED);
          return;
        }
        const result = await createTicket(credentials, req.body as TicketCreateRequest);
        if (!result.ok) {
          globalCtx.logger.warn("Zendesk hand-off ticket failed", {
            code: result.code,
            message: result.message,
          });
        }
        res.status(200).json(result);
      });

      // Channel mode, inbound: Zendesk's trigger calls this on every public comment.
      ctx.register.route("POST", "/webhook", { public: true }, async (req, res) => {
        try {
          const reply = await handleWebhook(
            { rawBody: req.rawBody, headers: req.headers, body: req.body },
            {
              getChannel: () => channel,
              receive: (input) =>
                new PluginApiClient(globalCtx.logger).mutation("messages.receive", { ...input }),
            },
          );
          if (reply.status !== 200) {
            globalCtx.logger.warn("Zendesk webhook refused", {
              status: reply.status,
              ...reply.body,
            });
          }
          res.status(reply.status).json(reply.body);
        } catch (error) {
          // Zendesk or core did not answer: Zendesk retries the call.
          globalCtx.logger.error("Zendesk webhook failed", { error: String(error) });
          res.status(503).json({ error: "Could not process the ticket" });
        }
      });

      // Channel mode, outbound: core sends each AI reply for a Zendesk conversation here.
      ctx.register.route("POST", "/deliver", async (req, res) => {
        const reply = await deliver(channel ? channel.creds : null, req.body ?? {});
        if (!reply.body.success) {
          globalCtx.logger.warn("Zendesk delivery failed", {
            status: reply.status,
            error: reply.body.error,
            messageId: req.body?.messageId,
          });
        }
        if (reply.retryAfter) res.set("Retry-After", String(reply.retryAfter));
        res.status(reply.status).json(reply.body);
      });

      globalCtx.logger.info("Zendesk plugin config, auth, and UI registered");
    },

    /**
     * Validate authentication credentials
     */
    async onValidateAuth(ctx) {
      ctx.logger.info("Validating Zendesk credentials");

      const subdomain = ctx.config.get<string>("subdomain");
      const email = ctx.config.get<string>("email");
      const apiToken = ctx.config.get<string>("apiToken");

      // Basic validation
      if (!subdomain || !email || !apiToken) {
        throw new Error("Subdomain, email, and API token are required");
      }

      // Validate email format
      const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
      if (!emailRegex.test(email)) {
        throw new Error("Invalid email format");
      }

      // Validate subdomain format (alphanumeric and hyphens only)
      const subdomainRegex = /^[a-zA-Z0-9-]+$/;
      if (!subdomainRegex.test(subdomain)) {
        throw new Error("Invalid subdomain format (use alphanumeric and hyphens only)");
      }

      // Test actual API connection
      try {
        const authString = Buffer.from(`${email}/token:${apiToken}`).toString("base64");
        const response = await fetch(`https://${subdomain}.zendesk.com/api/v2/users/me.json`, {
          method: "GET",
          headers: {
            Authorization: `Basic ${authString}`,
            "Content-Type": "application/json",
          },
        });

        if (!response.ok) {
          const errorText = await response.text();
          ctx.logger.error("Zendesk API authentication failed", {
            status: response.status,
            error: errorText,
          });

          if (response.status === 401) {
            throw new Error("Invalid credentials - please check your email and API token");
          } else if (response.status === 404) {
            throw new Error("Invalid subdomain - please check your Zendesk subdomain");
          } else {
            throw new Error(`API request failed with status ${response.status}: ${errorText}`);
          }
        }

        const data: any = await response.json();
        ctx.logger.info("Zendesk credentials validated successfully", {
          user: data.user?.email,
        });

        return true;
      } catch (error: any) {
        ctx.logger.error("Failed to validate Zendesk credentials", { error: error.message });

        // Re-throw validation errors as-is
        if (
          error.message.includes("credentials") ||
          error.message.includes("subdomain") ||
          error.message.includes("API request failed")
        ) {
          throw error;
        }

        // Network or other errors
        throw new Error(`Failed to connect to Zendesk: ${error.message}`);
      }
    },

    /**
     * Org runtime initialization - start MCP server
     */
    async onStart(ctx) {
      ctx.logger.info("Starting Zendesk plugin for org", { orgId: ctx.org.id });

      // Check if credentials are configured before starting MCP server
      const subdomain = ctx.config.getOptional<string>("subdomain");
      const email = ctx.config.getOptional<string>("email");
      const apiToken = ctx.config.getOptional<string>("apiToken");

      if (!subdomain || !email || !apiToken) {
        ctx.logger.info(
          "Zendesk credentials not configured - plugin is enabled but MCP tools are not available. " +
            "Please configure your Zendesk credentials in the plugin settings.",
        );
        // Exit early - worker will run but MCP won't be available
        // This is expected behavior: plugin is enabled but waiting for configuration
        return;
      }

      ctx.logger.info("Zendesk config loaded", { subdomain, email });
      credentials = { subdomain, email, apiToken };
      webhookUrl = channelWebhookUrl(
        process.env.HAY_PUBLIC_URL,
        process.env.HAY_PLUGIN_ID,
        ctx.org.id,
      );
      await setUpChannel(ctx.config.getOptional<boolean>("channelMode") === true, ctx.logger);

      // Start the Zendesk MCP server using SDK's stdio client
      await ctx.mcp.startLocalStdio({
        id: "zendesk-mcp",
        command: "node",
        args: ["index.js"],
        cwd: "./mcp",
        env: {
          ZENDESK_SUBDOMAIN: subdomain,
          ZENDESK_EMAIL: email,
          ZENDESK_API_TOKEN: apiToken,
        },
      });

      ctx.logger.info("Zendesk MCP server started successfully");
    },

    /**
     * Config update handler
     */
    async onConfigUpdate(ctx) {
      ctx.logger.info("Zendesk plugin config updated");
      // Config changes will take effect on next restart
    },

    /**
     * Disable handler - cleanup
     */
    async onDisable(ctx) {
      ctx.logger.info("Zendesk plugin stopping for org", { orgId: ctx.org.id, reason: ctx.reason });
      // MCP servers are stopped automatically by the SDK. The webhook and
      // trigger stay on a restart (they wake the worker); a disable removes them.
      if (ctx.reason === "disabled" && credentials && webhookUrl) {
        try {
          const removed = await removeChannel(credentials, webhookUrl);
          ctx.logger.info("Zendesk channel removed", removed);
        } catch (error) {
          ctx.logger.warn("Could not remove the Zendesk webhook and trigger", {
            error: String(error),
          });
        }
      }
      channel = null;
      credentials = null;
      webhookUrl = null;
    },

    /**
     * Enable handler - called by core when plugin is enabled
     */
    async onEnable(ctx) {
      ctx.logger.info("Zendesk plugin enabled");
      // Plugin will be restarted via onStart automatically for each org
    },
  };

  /**
   * Channel mode on: make sure the webhook and trigger exist and keep what the
   * inbound route needs. Off: remove them if an earlier setting left them.
   * Never throws: the MCP tools work whatever happens here.
   */
  async function setUpChannel(
    enabled: boolean,
    logger: { info: (m: string, c?: any) => void; warn: (m: string, c?: any) => void },
  ): Promise<void> {
    channel = null;
    if (!credentials) return;
    if (!webhookUrl) {
      if (enabled) {
        logger.warn(
          "Zendesk channel mode is on but this server has no public https URL Zendesk can call",
        );
      }
      return;
    }
    const creds = credentials;
    try {
      if (!enabled) {
        const removed = await removeChannel(creds, webhookUrl);
        if (removed.webhooks || removed.triggers)
          logger.info("Zendesk channel turned off", removed);
        return;
      }
      const setup = await ensureChannel(creds, webhookUrl);
      const me = await zendesk(creds, fetch, "GET", "/users/me.json");
      const apiUserId = Number((me.user as { id?: unknown } | undefined)?.id);
      if (!Number.isSafeInteger(apiUserId) || apiUserId <= 0) {
        throw new Error("Zendesk did not say which user the API token belongs to");
      }
      channel = { creds, signingSecret: setup.signingSecret, apiUserId };
      logger.info("Zendesk channel ready", {
        webhookId: setup.webhookId,
        triggerId: setup.triggerId,
      });
    } catch (error) {
      logger.warn("Could not set up the Zendesk channel", { error: String(error) });
    }
  }
});
