import type { Conversation } from "@server/database/entities/conversation.entity";
import { createLogger } from "@server/lib/logger";
import { config } from "@server/config/env";
import { initials } from "@server/utils/email-format";
import { notificationLocale, type NotificationLocale } from "./notification-locale";
import { matchesAllowedDomains } from "./webchat/webchat-settings.service";

const logger = createLogger("web-follow-up");

/** One follow-up email per conversation in this window, however many replies the team sends. */
export const FOLLOW_UP_THROTTLE_SECONDS = 30 * 60;

/** Query parameter the widget reads to reopen the conversation (webchat/src/utils/resume.ts). */
export const RESUME_PARAM = "hay_conversation";

const COPY: Record<
  NotificationLocale,
  {
    subject: (company: string) => string;
    title: string;
    button: string;
    footer: string;
    footerNoLink: string;
    why: string;
  }
> = {
  en: {
    subject: (company) => `${company} replied to your message`,
    title: "You have a reply",
    button: "Continue the conversation",
    footer:
      "Replies to this email don't reach the team. Open the chat to keep talking. The link only works in the browser where you started the chat.",
    footerNoLink:
      "Replies to this email don't reach the team. Open the chat on our website to keep talking.",
    why: "You left this address in our chat.",
  },
  "pt-BR": {
    subject: (company) => `${company} respondeu à sua mensagem`,
    title: "Você recebeu uma resposta",
    button: "Continuar a conversa",
    footer:
      "Respostas a este e-mail não chegam à equipe. Abra o chat para continuar a conversa. O link só funciona no navegador onde você iniciou o chat.",
    footerNoLink:
      "Respostas a este e-mail não chegam à equipe. Abra o chat no nosso site para continuar a conversa.",
    why: "Você deixou este endereço no nosso chat.",
  },
  es: {
    subject: (company) => `${company} respondió a tu mensaje`,
    title: "Tienes una respuesta",
    button: "Continuar la conversación",
    footer:
      "Las respuestas a este correo no llegan al equipo. Abre el chat para seguir hablando. El enlace solo funciona en el navegador donde iniciaste el chat.",
    footerNoLink:
      "Las respuestas a este correo no llegan al equipo. Abre el chat en nuestro sitio web para seguir hablando.",
    why: "Dejaste esta dirección en nuestro chat.",
  },
  nl: {
    subject: (company) => `${company} heeft je bericht beantwoord`,
    title: "Je hebt een antwoord",
    button: "Verder met het gesprek",
    footer:
      "Antwoorden op deze e-mail komen niet bij het team aan. Open de chat om verder te praten. De link werkt alleen in de browser waarin je de chat bent begonnen.",
    footerNoLink:
      "Antwoorden op deze e-mail komen niet bij het team aan. Open de chat op onze website om verder te praten.",
    why: "Je hebt dit adres in onze chat achtergelaten.",
  },
};

/**
 * The page the shopper chatted on, with the resume parameter. The URL comes
 * from the widget, so it is only used when its host is one of the org's
 * explicitly allowed domains ("*" does not count): the email goes out from the
 * platform address and must never link to a page the org does not own.
 */
export function resumeUrl(
  pageUrl: unknown,
  allowedDomains: string[],
  conversationId: string,
): string | null {
  if (typeof pageUrl !== "string" || !pageUrl) return null;
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const explicit = allowedDomains.filter((entry) => entry.trim() !== "*");
  if (!matchesAllowedDomains(explicit, url.hostname)) return null;
  url.hash = "";
  url.searchParams.set(RESUME_PARAM, conversationId);
  return url.toString();
}

/**
 * D5-8: the shopper left an email at hand-off. It belongs to this conversation
 * and is what the follow-up uses. The typed email is the shopper's claim, not
 * a verified address (a store customer is linked only by a signed
 * customerExternalId, see webchat-identity.service), so it only fills the
 * customer's email when the customer has none, never overwrites it.
 */
export async function saveHandoffEmail(conversation: Conversation, email: string): Promise<void> {
  const { conversationRepository } = await import("@server/repositories/conversation.repository");
  const { CustomerRepository } = await import("@server/repositories/customer.repository");
  const customerRepository = new CustomerRepository();
  const organizationId = conversation.organization_id;
  const consent = { emailConsentAt: new Date().toISOString(), emailConsentSource: "handoff" };

  await conversationRepository.updateById(conversation.id, {
    metadata: {
      ...(conversation.metadata ?? {}),
      contactEmail: email,
      contactEmailConsentAt: consent.emailConsentAt,
    },
  });

  const customer = conversation.customer_id
    ? await customerRepository.findByIdAndOrganization(conversation.customer_id, organizationId)
    : null;
  if (customer) {
    if (customer.email) return;
    await customerRepository.update(customer.id, organizationId, {
      email,
      external_metadata: {
        ...(customer.external_metadata ?? {}),
        web: {
          ...((customer.external_metadata?.web as Record<string, unknown>) ?? {}),
          ...consent,
        },
      },
    });
    return;
  }
  const created = await customerRepository.create({
    organization_id: organizationId,
    email,
    external_metadata: { web: consent },
  });
  await conversationRepository.updateById(conversation.id, { customer_id: created.id });
}

/** Atomically claim the follow-up slot; true when this caller may send. */
async function claimFollowUp(conversationId: string): Promise<boolean> {
  const { redisService } = await import("./redis.service");
  const client = redisService.getClient();
  // Without Redis there is no cross-instance throttle; don't risk flooding the shopper.
  if (!client) return false;
  const result = await client.set(
    `webchat:follow-up:${conversationId}`,
    "1",
    "EX",
    FOLLOW_UP_THROTTLE_SECONDS,
    "NX",
  );
  return result === "OK";
}

/**
 * D5-9: a human answered a web conversation and the shopper is gone (no widget
 * connected). Email the reply from the platform address with a link back to the
 * chat, if the shopper left an email address.
 */
export async function emailHumanReplyIfAway(
  conversation: Conversation,
  message: { content?: string | null; sender?: string | null },
): Promise<boolean> {
  if (conversation.channel !== "web" || conversation.metadata?.isPlayground === true) return false;
  // The address the shopper left in this chat first; the customer's own as a fallback.
  const contactEmail = conversation.metadata?.contactEmail;
  const email = (typeof contactEmail === "string" && contactEmail) || conversation.customer?.email;
  if (!email || !message.content) return false;

  const { websocketService } = await import("./websocket.service");
  if (websocketService.getConversationCount(conversation.id) > 0) return false;
  if (!(await claimFollowUp(conversation.id))) return false;

  const { webchatSettingsService } = await import("./webchat/webchat-settings.service");
  const settings = await webchatSettingsService.getSettings(conversation.organization_id);
  const company = conversation.organization?.name || "Support";
  const locale = notificationLocale(conversation.language);
  const copy = COPY[locale];
  const link = resumeUrl(
    conversation.metadata?.url,
    settings?.allowedDomains ?? [],
    conversation.id,
  );

  try {
    const { emailService } = await import("./email.service");
    const result = await emailService.sendTemplateEmail({
      to: email,
      subject: copy.subject(company),
      template: "shopper-reply",
      locale,
      from: { name: company, email: config.smtp.from.email },
      variables: {
        // The shopper knows the store, not Hay.chat: the email carries the store's name.
        brandName: company,
        title: copy.title,
        sender: message.sender || company,
        initials: initials(message.sender || company),
        reply: message.content,
        actionButton: link ? { url: link, text: copy.button } : undefined,
        note: link ? copy.footer : copy.footerNoLink,
        footerNote: copy.why,
      },
    });
    if (!result.success) {
      logger.warn({ conversationId: conversation.id, error: result.error }, "Follow-up not sent");
    }
    return result.success;
  } catch (error) {
    logger.error({ err: error, conversationId: conversation.id }, "Follow-up email failed");
    return false;
  }
}
