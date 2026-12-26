import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { PluginAPIService } from "../../../services/plugin-api/plugin-api.service";
import type {
  PluginAPITokenPayload,
  PluginAPIHttpResponse,
  SendEmailHttpResponse,
} from "../../../types/plugin-api.types";
import { createLogger } from "@server/lib/logger";
import { isOrganizationOpenToPlugins } from "@server/lib/plugin-api-token";
import { PLUGIN_API_ROUTE_CAPABILITIES } from "@server/lib/plugin-capabilities";
import { runInOrganization } from "@server/database/organization-context";
import { organizationRepository } from "../../../repositories/organization.repository";

const logger = createLogger("plugin-api");

const router = Router();
const pluginAPIService = PluginAPIService.getInstance();

/**
 * Authentication middleware for Plugin API
 * Validates JWT token and attaches decoded payload to request
 */
interface AuthenticatedRequest extends Request {
  pluginAuth?: PluginAPITokenPayload;
}

const authenticatePlugin = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({
      success: false,
      error: "Missing or invalid authorization header",
    } as PluginAPIHttpResponse);
    return;
  }

  const token = authHeader.substring(7); // Remove "Bearer " prefix
  let payload;
  try {
    payload = await pluginAPIService.validateToken(token);
  } catch (error) {
    next(error);
    return;
  }

  if (!payload) {
    res.status(401).json({
      success: false,
      error: "Invalid or expired token",
    } as PluginAPIHttpResponse);
    return;
  }

  try {
    const organization = await organizationRepository.findById(payload.organizationId);
    if (!isOrganizationOpenToPlugins(organization)) {
      res.status(403).json({
        success: false,
        error: "Organization is not available",
      } as PluginAPIHttpResponse);
      return;
    }
  } catch (error) {
    next(error);
    return;
  }

  req.pluginAuth = payload;
  logger.debug(
    { pluginId: payload.pluginId, organizationId: payload.organizationId },
    "Plugin API auth token validated",
  );
  // Declares the token's organization for the rest of the request's handlers.
  runInOrganization(payload.organizationId, next);
};

/**
 * Refuse a request whose token lacks one of the capabilities the route needs.
 */
const requireRouteCapability =
  (route: keyof typeof PLUGIN_API_ROUTE_CAPABILITIES) =>
  (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const needed: readonly string[] = PLUGIN_API_ROUTE_CAPABILITIES[route];
    const granted = req.pluginAuth?.capabilities ?? [];
    if (!needed.some((capability) => granted.includes(capability))) {
      res.status(403).json({
        success: false,
        error: `Plugin does not have the '${needed.join("' or '")}' capability`,
      } as PluginAPIHttpResponse);
      return;
    }
    next();
  };

/**
 * One bare mailbox. Not `.email()`, which refuses the internationalised addresses the email
 * channel receives mail from and has to reply to.
 */
const recipientAddress = z
  .string()
  .min(3)
  .max(320)
  .regex(/^[^@\s\p{Cc}<>",;:]+@[^@\s\p{Cc}<>",;:]+$/u, "Invalid email");

const recipients = z.array(recipientAddress).max(50).optional();

/** Plain strings only: the mail library also accepts objects naming a file or URL to load. */
const sendEmailSchema = z
  .object({
    to: recipients,
    cc: recipients,
    bcc: recipients,
    subject: z.string().min(1).max(998),
    body: z.string().max(1_000_000).optional(),
    html: z.string().max(1_000_000).optional(),
    from: z.object({ email: z.string().email(), name: z.string().max(200).optional() }).optional(),
    replyTo: z.string().email().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    messageId: z.string().max(998).optional(),
    attachments: z
      .array(
        z.object({
          filename: z.string().max(255),
          contentBase64: z.string(),
          contentType: z.string().max(255).optional(),
        }),
      )
      .max(20)
      .optional(),
    retry: z.boolean().optional(),
  })
  .refine((request) => request.body || request.html, {
    message: "Must provide either body (text) or html",
  });

/**
 * POST /v1/plugin-api/send-email
 * Send email using platform's email service
 *
 * Requires:
 * - Valid JWT token in Authorization header
 * - Plugin must have "email" capability
 */
router.post(
  "/send-email",
  authenticatePlugin,
  requireRouteCapability("/send-email"),
  async (req: AuthenticatedRequest, res: Response) => {
    const pluginAuth = req.pluginAuth!; // Safe because authenticatePlugin middleware guarantees this
    const parsed = sendEmailSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues
          .map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(": "))
          .join("; "),
      } as PluginAPIHttpResponse);
    }
    const emailRequest = parsed.data;

    try {
      logger.debug(
        {
          pluginId: pluginAuth.pluginId,
          organizationId: pluginAuth.organizationId,
          hasTo: !!emailRequest.to,
          hasText: !!emailRequest.body,
          hasHtml: !!emailRequest.html,
        },
        "Received send-email request",
      );

      // Call service to send email
      const result = await pluginAPIService.sendEmail(pluginAuth, {
        to: emailRequest.to,
        subject: emailRequest.subject,
        text: emailRequest.body,
        html: emailRequest.html,
        cc: emailRequest.cc,
        bcc: emailRequest.bcc,
        from: emailRequest.from,
        replyTo: emailRequest.replyTo,
        headers: emailRequest.headers,
        messageId: emailRequest.messageId,
        attachments: emailRequest.attachments,
        retry: emailRequest.retry,
      });

      if (!result.success) {
        return res.status(500).json({
          success: false,
          error: result.error || "Failed to send email",
        } as PluginAPIHttpResponse);
      }

      return res.status(200).json({
        success: true,
        data: {
          messageId: result.messageId,
          recipients: emailRequest.to ?? [],
        } as SendEmailHttpResponse,
      } as PluginAPIHttpResponse<SendEmailHttpResponse>);
    } catch (error) {
      logger.error(
        {
          err: error,
          pluginId: pluginAuth.pluginId,
          organizationId: pluginAuth.organizationId,
        },
        "Error in send-email endpoint",
      );

      return res.status(500).json({
        success: false,
        error: "Internal server error",
      } as PluginAPIHttpResponse);
    }
  },
);

/**
 * GET /v1/plugin-api/health
 * Health check endpoint for plugins to verify API connectivity
 */
router.get("/health", authenticatePlugin, (req: AuthenticatedRequest, res: Response) => {
  res.status(200).json({
    success: true,
    data: {
      pluginId: req.pluginAuth!.pluginId,
      organizationId: req.pluginAuth!.organizationId,
      capabilities: req.pluginAuth!.capabilities,
    },
  } as PluginAPIHttpResponse);
});

export default router;
