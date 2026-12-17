import { AppDataSource } from "@server/database/data-source";
import type { ChannelHealth, ChannelHealthReason } from "@server/entities/plugin-instance.entity";
import { pluginInstanceRepository } from "@server/repositories/plugin-instance.repository";
import { getDashboardUrl } from "@server/config/env";
import { createLogger } from "@server/lib/logger";
import {
  organizationNotificationLocale,
  recipientNotificationLocale,
  type NotificationLocale,
} from "./notification-locale";
import { orgDashboardPath } from "@server/lib/dashboard-links";

/**
 * Channel health (D13-11): one generic "channel failing" signal per channel
 * plugin instance, stored on `plugin_instances.channel_health`.
 *
 * Sources, all plugin-agnostic:
 *   - repeated failed deliveries: FAILURE_THRESHOLD replies on the channel
 *     ended `providerStatus: failed` within FAILURE_WINDOW (core delivery,
 *     plugin status webhooks, email bounces),
 *   - a revoked connection (`connection.revoke`),
 *   - an OAuth token about to expire that the refresh job could not renew,
 *   - the plugin's own report (`channel.reportHealth`, e.g. a WhatsApp
 *     number's quality rating dropping).
 *
 * Turning failing alerts every active owner and admin: an email and a push.
 * Repeat alerts for the same instance wait ALERT_COOLDOWN, unless the reason
 * changed (an expiring token that then gets revoked alerts again). A
 * successful delivery clears delivery/revocation failures; a successful token
 * refresh clears an expiry warning; a reconnect clears all; a plugin clears
 * its own report with status "ok".
 */

const logger = createLogger("channel-health");

export const FAILURE_THRESHOLD = 3;
const FAILURE_WINDOW_MS = 60 * 60 * 1000;
const ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Failures that say nothing about the channel itself: a closed reply window,
 * an empty message, or one recipient's mailbox bouncing or reporting spam.
 */
const IGNORED_FAILURE_CODES = ["24h_window_expired", "empty_message", "bounced", "complained"];

/** Reasons a successful delivery proves resolved. */
const CLEARED_BY_DELIVERY: ChannelHealthReason[] = ["delivery_failures", "token_revoked"];

/** Formats a `token_expiring` detail (ISO timestamp) as a long date. */
function formatExpiry(detail: string, locale: NotificationLocale): string {
  const date = new Date(detail);
  if (Number.isNaN(date.getTime())) return detail;
  return date.toLocaleDateString(locale, { dateStyle: "long", timeZone: "UTC" });
}

type Copy = {
  /** Per reason, so the ones that need a reconnect say so in the inbox. */
  subjects: Record<ChannelHealthReason, (channel: string) => string>;
  title: Record<"disconnected" | "attention", (channel: string) => string>;
  reasons: Record<ChannelHealthReason, (detail: string) => string>;
  detailLabel: string;
  button: string;
  reconnectButton: (channel: string) => string;
  footer: string;
};

const COPY: Record<NotificationLocale, Copy> = {
  en: {
    subjects: {
      delivery_failures: (channel) => `${channel} is failing on Hay.chat`,
      token_revoked: (channel) =>
        `Action needed: reconnect ${channel} to keep replying to customers`,
      token_expiring: (channel) => `Action needed: reconnect ${channel} before it stops working`,
      quality_drop: (channel) => `${channel} is failing on Hay.chat`,
    },
    title: {
      disconnected: (channel) => `${channel} is disconnected`,
      attention: (channel) => `${channel} needs attention`,
    },
    reasons: {
      delivery_failures: () =>
        "Several replies to customers could not be delivered in the last hour. Customers on this channel may not be getting answers.",
      token_revoked: () =>
        "The connection was revoked or expired. Hay.chat cannot receive or send messages on this channel until you reconnect it.",
      token_expiring: (detail) =>
        `The connection expires on ${formatExpiry(detail, "en")}. Hay.chat tried to renew it automatically, but the provider refused. Reconnect it before then, or Hay.chat will stop receiving and sending messages on this channel.`,
      quality_drop: () =>
        "The provider lowered this channel's quality rating. Messaging limits may drop if it keeps falling.",
    },
    detailLabel: "Detail",
    button: "Open channel settings",
    reconnectButton: (channel) => `Reconnect ${channel}`,
    footer: "Sent to every owner and admin of this organization.",
  },
  "pt-BR": {
    subjects: {
      delivery_failures: (channel) => `${channel} está com falhas no Hay.chat`,
      token_revoked: (channel) =>
        `Ação necessária: reconecte o ${channel} para continuar respondendo clientes`,
      token_expiring: (channel) =>
        `Ação necessária: reconecte o ${channel} antes que ele pare de funcionar`,
      quality_drop: (channel) => `${channel} está com falhas no Hay.chat`,
    },
    title: {
      disconnected: (channel) => `${channel} está desconectado`,
      attention: (channel) => `${channel} precisa de atenção`,
    },
    reasons: {
      delivery_failures: () =>
        "Várias respostas a clientes não puderam ser entregues na última hora. Clientes neste canal podem estar sem resposta.",
      token_revoked: () =>
        "A conexão foi revogada ou expirou. O Hay.chat não consegue receber nem enviar mensagens neste canal até você reconectá-lo.",
      token_expiring: (detail) =>
        `A conexão expira em ${formatExpiry(detail, "pt-BR")}. O Hay.chat tentou renová-la automaticamente, mas o provedor recusou. Reconecte antes dessa data para não deixar de receber e enviar mensagens neste canal.`,
      quality_drop: () =>
        "O provedor reduziu a classificação de qualidade deste canal. Os limites de mensagens podem cair se ela continuar baixando.",
    },
    detailLabel: "Detalhe",
    button: "Abrir configurações do canal",
    reconnectButton: (channel) => `Reconectar o ${channel}`,
    footer: "Enviado a todos os proprietários e administradores desta organização.",
  },
  es: {
    subjects: {
      delivery_failures: (channel) => `${channel} está fallando en Hay.chat`,
      token_revoked: (channel) =>
        `Acción necesaria: vuelve a conectar ${channel} para seguir respondiendo a clientes`,
      token_expiring: (channel) =>
        `Acción necesaria: vuelve a conectar ${channel} antes de que deje de funcionar`,
      quality_drop: (channel) => `${channel} está fallando en Hay.chat`,
    },
    title: {
      disconnected: (channel) => `${channel} está desconectado`,
      attention: (channel) => `${channel} necesita atención`,
    },
    reasons: {
      delivery_failures: () =>
        "Varias respuestas a clientes no se pudieron entregar en la última hora. Los clientes de este canal pueden estar sin respuesta.",
      token_revoked: () =>
        "La conexión fue revocada o expiró. Hay.chat no puede recibir ni enviar mensajes en este canal hasta que lo vuelvas a conectar.",
      token_expiring: (detail) =>
        `La conexión expira el ${formatExpiry(detail, "es")}. Hay.chat intentó renovarla automáticamente, pero el proveedor lo rechazó. Vuelve a conectarla antes de esa fecha para no dejar de recibir y enviar mensajes en este canal.`,
      quality_drop: () =>
        "El proveedor bajó la calificación de calidad de este canal. Los límites de mensajes pueden bajar si sigue cayendo.",
    },
    detailLabel: "Detalle",
    button: "Abrir la configuración del canal",
    reconnectButton: (channel) => `Volver a conectar ${channel}`,
    footer: "Enviado a todos los propietarios y administradores de esta organización.",
  },
  nl: {
    subjects: {
      delivery_failures: (channel) => `${channel} werkt niet goed op Hay.chat`,
      token_revoked: (channel) =>
        `Actie nodig: koppel ${channel} opnieuw om klanten te blijven antwoorden`,
      token_expiring: (channel) =>
        `Actie nodig: koppel ${channel} opnieuw voordat het stopt met werken`,
      quality_drop: (channel) => `${channel} werkt niet goed op Hay.chat`,
    },
    title: {
      disconnected: (channel) => `${channel} is niet meer gekoppeld`,
      attention: (channel) => `${channel} heeft aandacht nodig`,
    },
    reasons: {
      delivery_failures: () =>
        "Het afgelopen uur konden meerdere antwoorden aan klanten niet worden afgeleverd. Klanten op dit kanaal krijgen mogelijk geen antwoord.",
      token_revoked: () =>
        "De koppeling is ingetrokken of verlopen. Hay.chat kan op dit kanaal geen berichten ontvangen of versturen tot je het opnieuw koppelt.",
      token_expiring: (detail) =>
        `De koppeling verloopt op ${formatExpiry(detail, "nl")}. Hay.chat probeerde die automatisch te verlengen, maar de provider weigerde. Koppel opnieuw vóór die datum, anders kan Hay.chat op dit kanaal geen berichten meer ontvangen of versturen.`,
      quality_drop: () =>
        "De provider heeft de kwaliteitsbeoordeling van dit kanaal verlaagd. Als die blijft dalen, kunnen de berichtlimieten omlaag gaan.",
    },
    detailLabel: "Detail",
    button: "Kanaalinstellingen openen",
    reconnectButton: (channel) => `${channel} opnieuw koppelen`,
    footer: "Verzonden naar alle eigenaren en beheerders van deze organisatie.",
  },
};

interface Recipient {
  id: string;
  email: string;
  interface_language: string | null;
}

async function adminRecipients(organizationId: string): Promise<Recipient[]> {
  return AppDataSource.query(
    `SELECT u.id, u.email, u.interface_language
       FROM user_organizations uo
       JOIN users u ON u.id = uo.user_id
      WHERE uo.organization_id = $1
        AND uo.is_active = true
        AND uo.role IN ('owner', 'admin')
        AND u.is_active = true`,
    [organizationId],
  );
}

export const channelHealthService = {
  async get(organizationId: string, pluginId: string): Promise<ChannelHealth | null> {
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
    return instance?.channelHealth ?? null;
  },

  /** A reply on `channel` ended failed: mark the channel failing past the threshold. */
  async recordDeliveryFailure(organizationId: string, channel: string): Promise<void> {
    try {
      const [{ count }]: Array<{ count: string }> = await AppDataSource.query(
        `SELECT COUNT(*)::int AS count
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
          WHERE c.organization_id = $1
            AND c.channel = $2
            AND m.provider_status = 'failed'
            AND m.updated_at > $3
            AND COALESCE(m.provider_error->>'code', '') <> ALL($4)`,
        [organizationId, channel, new Date(Date.now() - FAILURE_WINDOW_MS), IGNORED_FAILURE_CODES],
      );
      const failures = Number(count);
      if (failures < FAILURE_THRESHOLD) return;
      const { pluginManagerService } = await import("./plugin-manager.service");
      const pluginId = await pluginManagerService.findPluginIdByChannel(organizationId, channel);
      if (!pluginId) return;
      await this.markFailing(organizationId, pluginId, "delivery_failures", `${failures}`);
    } catch (error) {
      logger.error({ err: error, organizationId, channel }, "Channel failure check failed");
    }
  },

  /** A reply was delivered: delivery and revocation failures are over. */
  async recordDeliverySuccess(organizationId: string, pluginId: string): Promise<void> {
    try {
      await this.markOk(organizationId, pluginId, CLEARED_BY_DELIVERY);
    } catch (error) {
      logger.error({ err: error, organizationId, pluginId }, "Channel health clear failed");
    }
  },

  async markFailing(
    organizationId: string,
    pluginId: string,
    reason: ChannelHealthReason,
    detail?: string,
  ): Promise<void> {
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
    if (!instance) return;
    const previous = instance.channelHealth ?? null;
    const now = new Date();
    const sameFailure = previous?.status === "failing" && previous.reason === reason;
    const recentlyAlerted =
      !!previous?.lastAlertAt &&
      now.getTime() - new Date(previous.lastAlertAt).getTime() < ALERT_COOLDOWN_MS;
    // A new reason is news (e.g. an expiring token that then got revoked).
    const reasonChanged = previous?.status === "failing" && previous.reason !== reason;
    const alert = !recentlyAlerted || reasonChanged;

    const next: ChannelHealth = {
      status: "failing",
      reason,
      detail: detail?.slice(0, 200),
      since: sameFailure ? previous.since : now.toISOString(),
      lastAlertAt: alert ? now.toISOString() : previous?.lastAlertAt,
    };
    await pluginInstanceRepository.updateChannelHealth(instance.id, next);
    logger.warn({ organizationId, pluginId, reason, detail, alert }, "Channel marked failing");

    if (alert) {
      await this.alertAdmins(organizationId, pluginId, instance.plugin?.name ?? pluginId, next);
    }
  },

  /** Back to ok, optionally only when failing for one of `reasons`. */
  async markOk(
    organizationId: string,
    pluginId: string,
    reasons?: ChannelHealthReason[],
  ): Promise<void> {
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
    const previous = instance?.channelHealth;
    if (!instance || previous?.status !== "failing") return;
    if (reasons && (!previous.reason || !reasons.includes(previous.reason))) return;
    const next: ChannelHealth = {
      status: "ok",
      since: new Date().toISOString(),
      lastAlertAt: previous.lastAlertAt,
    };
    await pluginInstanceRepository.updateChannelHealth(instance.id, next);
    logger.info({ organizationId, pluginId, reason: previous.reason }, "Channel healthy again");
  },

  /** Email + push to every active owner and admin. Best effort. */
  async alertAdmins(
    organizationId: string,
    pluginId: string,
    channelName: string,
    health: ChannelHealth,
  ): Promise<void> {
    const organizationLocale = await organizationNotificationLocale(organizationId);
    const reason = health.reason ?? "delivery_failures";
    const path = orgDashboardPath(
      organizationId,
      `/integrations/plugins/${encodeURIComponent(pluginId)}`,
    );
    const message = (copy: Copy) => copy.reasons[reason](health.detail ?? "");
    const needsReconnect = reason === "token_revoked" || reason === "token_expiring";
    const title = (copy: Copy) =>
      copy.title[reason === "token_revoked" ? "disconnected" : "attention"](channelName);

    try {
      const { emailService } = await import("./email.service");
      const recipients = await adminRecipients(organizationId);
      await Promise.all(
        recipients.map((recipient) => {
          const locale = recipientNotificationLocale(
            recipient.interface_language,
            organizationLocale,
          );
          const copy = COPY[locale];
          return emailService
            .sendTemplateEmail({
              to: recipient.email,
              subject: copy.subjects[reason](channelName),
              template: "notification",
              locale,
              variables: {
                notificationTitle: title(copy),
                notificationMessage: message(copy),
                details:
                  // A failure count adds nothing; the expiry date is already in the message.
                  health.detail && reason !== "delivery_failures" && reason !== "token_expiring"
                    ? [{ label: copy.detailLabel, value: health.detail }]
                    : undefined,
                actionButton: {
                  url: `${getDashboardUrl()}${path}`,
                  text: needsReconnect ? copy.reconnectButton(channelName) : copy.button,
                },
                footerNote: copy.footer,
              },
            })
            .catch((error: unknown) => {
              logger.error({ err: error, organizationId }, "Channel failing email failed");
            });
        }),
      );
    } catch (error) {
      logger.error({ err: error, organizationId }, "Channel failing emails failed");
    }

    try {
      const { pushNotificationService } = await import("./push-notification.service");
      await pushNotificationService.onChannelFailing({
        organizationId,
        copy: (locale) => ({ title: title(COPY[locale]), body: message(COPY[locale]) }),
        url: path,
        tag: `channel-failing:${pluginId}`,
      });
    } catch (error) {
      logger.error({ err: error, organizationId }, "Channel failing push failed");
    }
  },
};
