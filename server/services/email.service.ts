import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import { config, getEmailAssetsUrl } from "../config/env";
import { TemplateService } from "./template.service";
import type {
  EmailOptions,
  EmailTemplateOptions,
  EmailResult,
  EmailQueueItem,
  EmailStatus,
} from "../types/email.types";
import { v4 as uuidv4 } from "uuid";
import { createLogger } from "@server/lib/logger";
import { AppDataSource } from "@server/database/data-source";
import { Organization } from "@server/entities/organization.entity";
import { DEFAULT_LANGUAGE } from "@server/types/language.types";

const logger = createLogger("email");

/** The retry queue is held in memory, so it has a ceiling. */
const MAX_QUEUE_SIZE = 500;

/** Display names come from merchant config; keep them from breaking the quoted From phrase. */
function sanitizeDisplayName(name: string): string {
  return name.replace(/["\\\r\n]/g, "").trim() || "Support";
}

/** A header value stays on one line, whatever a name or title it was built from holds. */
export function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export class EmailService {
  private transporter: Transporter | null = null;
  private templateService: TemplateService;
  private emailQueue: Map<string, EmailQueueItem> = new Map();
  private retryTimeout: NodeJS.Timeout | null = null;
  private isInitialized = false;
  private initializing: Promise<void> | null = null;

  constructor() {
    this.templateService = new TemplateService();
  }

  /**
   * Initialize the email service
   */
  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    // Concurrent first sends share one initialization (one transporter, one retry loop).
    this.initializing ??= this.initializeOnce().finally(() => {
      this.initializing = null;
    });
    return this.initializing;
  }

  private async initializeOnce(): Promise<void> {
    try {
      // Initialize template service
      await this.templateService.initialize();

      // Create transporter if SMTP is enabled
      if (config.smtp.enabled) {
        this.transporter = nodemailer.createTransport({
          host: config.smtp.host,
          port: config.smtp.port,
          secure: config.smtp.secure,
          auth: {
            user: config.smtp.auth.user,
            pass: config.smtp.auth.pass,
          },
          pool: true,
          maxConnections: 5,
          maxMessages: 100,
          rateLimit: 10, // 10 messages per second
          // Message content is data: never a path to read or a URL to fetch.
          disableFileAccess: true,
          disableUrlAccess: true,
        });

        // Verify connection
        await this.verifyConnection();

        // Start retry queue processor
        this.startRetryProcessor();
      } else {
        logger.warn("SMTP is disabled. Emails will not be sent.");
      }

      this.isInitialized = true;
    } catch (error) {
      logger.error({ err: error }, "Failed to initialize email service");
      throw new Error("Email service initialization failed");
    }
  }

  /**
   * Verify SMTP connection
   */
  private async verifyConnection(): Promise<void> {
    if (!this.transporter) {
      throw new Error("Transporter not initialized");
    }

    try {
      await this.transporter.verify();
      logger.info("SMTP connection verified successfully");
    } catch (error) {
      logger.error({ err: error }, "SMTP connection verification failed");
      throw error;
    }
  }

  /**
   * Send an email
   */
  async sendEmail(options: EmailOptions): Promise<EmailResult> {
    logger.debug(
      {
        to: options.to,
        hasFromProperty: "from" in options,
        smtpEnabled: config.smtp.enabled,
      },
      "sendEmail called",
    );

    if (!config.smtp.enabled) {
      logger.debug(
        {
          to: options.to,
          preview: options.html?.substring(0, 200),
        },
        "SMTP disabled, email not sent",
      );
      return {
        success: true,
        messageId: `mock-${uuidv4()}`,
        response: "Email logged (SMTP disabled)",
      };
    }

    if (!this.transporter) {
      logger.error("Email service not initialized");
      throw new Error("Email service not initialized");
    }

    // Build the 'from' address with fallback
    const fromAddress = options.from
      ? `"${sanitizeDisplayName(options.from.name || options.from.email)}" <${options.from.email.replace(/[\r\n<>]/g, "")}>`
      : `"${config.smtp.from.name}" <${config.smtp.from.email}>`;

    logger.debug(
      {
        hasOptionsFrom: !!options.from,
        finalFromAddress: fromAddress,
      },
      "Building from address",
    );

    const mailOptions = {
      from: fromAddress,
      to: Array.isArray(options.to) ? options.to.join(", ") : options.to,
      subject: singleLine(options.subject),
      html: options.html,
      text: options.text,
      cc: options.cc ? (Array.isArray(options.cc) ? options.cc.join(", ") : options.cc) : undefined,
      bcc: options.bcc
        ? Array.isArray(options.bcc)
          ? options.bcc.join(", ")
          : options.bcc
        : undefined,
      replyTo: options.replyTo,
      attachments: options.attachments,
      headers: options.headers,
      priority: options.priority,
      messageId: options.messageId,
    };

    try {
      logger.debug(
        {
          from: mailOptions.from,
          to: mailOptions.to,
        },
        "Sending email via SMTP",
      );
      const info = await this.transporter.sendMail(mailOptions);
      logger.info(
        {
          messageId: info.messageId,
          to: options.to,
        },
        "Email sent successfully",
      );
      return {
        success: true,
        messageId: info.messageId,
        response: info.response,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      logger.error(
        {
          err: error,
          to: options.to,
        },
        "Failed to send email",
      );

      // Add to retry queue unless the caller handles failures itself.
      if (options.retry !== false) {
        const queueItem = this.addToQueue(options);
        if (queueItem) {
          logger.debug({ queueItemId: queueItem.id }, "Added to retry queue");
        }
      }

      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Send an email using a template
   */
  async sendTemplateEmail(options: EmailTemplateOptions): Promise<EmailResult> {
    logger.debug(
      {
        template: options.template,
        to: options.to,
      },
      "sendTemplateEmail called",
    );

    try {
      // Notification senders (alerts, digests, disputes...) call this without
      // initializing first; without it no templates or translations are loaded.
      await this.initialize();

      logger.debug({ template: options.template }, "Rendering template");

      // Inject default variables for all templates
      const defaultVariables: Record<string, string> = {
        assetsUrl: getEmailAssetsUrl(),
        fontUrl: config.smtp.headlineFontUrl,
        supportEmail: "support@hay.chat",
        companyName: "Hay.chat",
        currentYear: new Date().getFullYear().toString(),
        recipientEmail: Array.isArray(options.to) ? options.to[0] : options.to,
      };

      // Resolve subject early so we can inject emailTitle/emailPreview before rendering
      let subject = options.subject;
      if (!subject) {
        subject =
          this.templateService.getTranslatedSubject(options.template, options.locale) ?? undefined;
        if (subject && options.variables) {
          for (const [key, value] of Object.entries(options.variables)) {
            subject = subject!.replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, "g"), () =>
              String(value),
            );
          }
        }
      }
      const finalSubject = subject || "No Subject";

      // Add emailTitle and emailPreview defaults (used in base.mjml)
      defaultVariables.emailTitle = finalSubject;
      defaultVariables.emailPreview = finalSubject;

      // Merge with provided variables (provided variables take precedence)
      const mergedVariables: Record<string, unknown> = {
        ...defaultVariables,
        ...(options.variables || {}),
      };

      const { html, text } = await this.templateService.render({
        template: options.template,
        variables: mergedVariables,
        locale: options.locale,
        useCache: true,
        stripComments: true,
        minify: true,
      });
      logger.debug("Template rendered successfully");

      // Build email options, excluding undefined 'from' to allow default fallback
      const emailOptions: EmailOptions = {
        to: options.to,
        subject: finalSubject,
        html,
        text,
        ...(options.from && { from: options.from }),
        ...(options.cc && { cc: options.cc }),
        ...(options.bcc && { bcc: options.bcc }),
        ...(options.replyTo && { replyTo: options.replyTo }),
        ...(options.attachments && { attachments: options.attachments }),
        ...(options.headers && { headers: options.headers }),
        ...(options.priority && { priority: options.priority }),
      };

      logger.debug(
        {
          to: emailOptions.to,
          template: options.template,
          hasFrom: !!emailOptions.from,
        },
        "Built emailOptions",
      );

      return await this.sendEmail(emailOptions);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      logger.error(
        {
          err: error,
          template: options.template,
        },
        "Template email failed",
      );
      return {
        success: false,
        error: `Template email failed: ${errorMessage}`,
      };
    }
  }

  /**
   * Add email to retry queue
   */
  private addToQueue(options: EmailOptions): EmailQueueItem | null {
    if (this.emailQueue.size >= MAX_QUEUE_SIZE) {
      logger.warn({ queueSize: this.emailQueue.size }, "Retry queue is full, email not queued");
      return null;
    }

    const id = uuidv4();
    const queueItem: EmailQueueItem = {
      id,
      options,
      status: "retry" as EmailStatus,
      attempts: 0,
      maxAttempts: 3,
      createdAt: new Date(),
    };

    this.emailQueue.set(id, queueItem);
    return queueItem;
  }

  /**
   * Start retry processor
   */
  private startRetryProcessor(): void {
    if (this.retryTimeout) {
      return;
    }

    const processRetries = async () => {
      // A snapshot: mail queued during this pass waits for the next one.
      for (const [id, item] of [...this.emailQueue.entries()]) {
        if (item.status === "retry" && item.attempts < item.maxAttempts) {
          item.attempts++;

          try {
            // The queued item tracks its own attempts; a failed retry must not queue a copy.
            const result = await this.sendEmail({ ...item.options, retry: false });
            if (result.success) {
              item.status = "sent" as EmailStatus;
              item.sentAt = new Date();
              this.emailQueue.delete(id);
            } else {
              item.error = result.error;
              if (item.attempts >= item.maxAttempts) {
                item.status = "failed" as EmailStatus;
              }
            }
          } catch (error) {
            item.error = error instanceof Error ? error.message : "Unknown error";
            if (item.attempts >= item.maxAttempts) {
              item.status = "failed" as EmailStatus;
            }
          }
        } else if (item.status === "failed") {
          // Keep failed emails for 24 hours for debugging
          const hoursSinceCreation = (Date.now() - item.createdAt.getTime()) / (1000 * 60 * 60);
          if (hoursSinceCreation > 24) {
            this.emailQueue.delete(id);
          }
        }
      }

      // Schedule next retry check
      this.retryTimeout = setTimeout(processRetries, 60000); // Check every minute
    };

    // Start the processor
    processRetries();
  }

  /**
   * Stop retry processor
   */
  private stopRetryProcessor(): void {
    if (this.retryTimeout) {
      clearTimeout(this.retryTimeout);
      this.retryTimeout = null;
    }
  }

  /**
   * Get queue status
   */
  getQueueStatus(): {
    pending: number;
    retry: number;
    failed: number;
    items: EmailQueueItem[];
  } {
    const items = Array.from(this.emailQueue.values());
    return {
      pending: items.filter((i) => i.status === "pending").length,
      retry: items.filter((i) => i.status === "retry").length,
      failed: items.filter((i) => i.status === "failed").length,
      items,
    };
  }

  /**
   * Clear failed emails from queue
   */
  clearFailedEmails(): void {
    for (const [id, item] of this.emailQueue.entries()) {
      if (item.status === "failed") {
        this.emailQueue.delete(id);
      }
    }
  }

  /**
   * Retry a specific failed email
   */
  retryEmail(emailId: string): boolean {
    const item = this.emailQueue.get(emailId);
    if (item && item.status === "failed") {
      item.status = "retry" as EmailStatus;
      item.attempts = 0;
      return true;
    }
    return false;
  }

  /**
   * Get available templates
   */
  getAvailableTemplates() {
    return this.templateService.getTemplates();
  }

  /**
   * Reload templates
   */
  async reloadTemplates(): Promise<void> {
    await this.templateService.reloadTemplates();
  }

  /**
   * Cleanup and close connections
   */
  async cleanup(): Promise<void> {
    this.stopRetryProcessor();
    if (this.transporter) {
      this.transporter.close();
      this.transporter = null;
    }
    this.isInitialized = false;
  }
}

// Export singleton instance
export const emailService = new EmailService();

/**
 * Resolve the organization's default language for email localization.
 * Falls back to English if the organization is not found or has no language set.
 */
export async function getOrganizationLocale(organizationId?: string | null): Promise<string> {
  if (!organizationId) return DEFAULT_LANGUAGE;
  try {
    const orgRepo = AppDataSource.getRepository(Organization);
    const org = await orgRepo.findOne({
      where: { id: organizationId },
      select: { id: true, defaultLanguage: true },
      loadEagerRelations: false,
    });
    return org?.defaultLanguage || DEFAULT_LANGUAGE;
  } catch {
    return DEFAULT_LANGUAGE;
  }
}
