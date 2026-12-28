import { In, QueryFailedError } from "typeorm";
import { AppDataSource } from "@server/database/data-source";
import { getDashboardUrl } from "@server/config/env";
import {
  Conversation,
  type ConversationStatus,
} from "@server/database/entities/conversation.entity";
import { Message, MessageType } from "@server/database/entities/message.entity";
import {
  NotificationDelivery,
  type NotificationChannel,
  type NotificationStatus,
  type NotificationStep,
} from "@server/database/entities/notification-delivery.entity";
import { stripMarkdown } from "@server/lib/channel-rendering";
import { createLogger } from "@server/lib/logger";
import { DeliveryState } from "@server/types/message-feedback.types";
import { initials } from "@server/utils/email-format";
import { pushNotificationService, type PushPayload } from "./push-notification.service";
import { isWithinBusinessHours } from "./business-hours.service";
import {
  organizationNotificationLocale,
  recipientNotificationLocale,
  type NotificationLocale,
} from "./notification-locale";
import { isSimulationConversation } from "./simulation/simulation-kind";
import { orgDashboardPath } from "@server/lib/dashboard-links";

const logger = createLogger("conversation-alerts");

/**
 * Alerts for conversations that need a human (D11-8).
 *
 * Ladder per hand-off ("cycle", starting when the conversation enters
 * pending-human):
 *  1. initial push to every Available member's devices, at once;
 *  2. after ESCALATION_DELAY_MS unanswered, within business hours: re-push;
 *  3. ESCALATION_DELAY_MS after that (or right away when the re-push reached
 *     no device): email the Available members.
 * The ladder stops as soon as a human replies, takes over or is assigned, or
 * the conversation leaves pending-human (closed, back to the AI).
 *
 * Shopper-message alerts (D11-7), through the same recorded, claim-first path:
 *  - customer_reply: the shopper wrote in a conversation a person holds (taken
 *    over or assigned): pushed at once to the assignee, or to every Available
 *    member when the assignee is away;
 *  - followup: another shopper message on a conversation already waiting for a
 *    person, within business hours (outside them the AI answers);
 *  - unanswered: a held conversation's last shopper message got no reply from
 *    a person for ESCALATION_DELAY_MS, within business hours: push, then email
 *    a recipient whose push reached no device.
 * Shopper-message pushes reuse the conversation's notification tag, so a
 * device shows one notification per conversation, and at most one push per
 * recipient per COLLAPSE_WINDOW_MS goes out.
 *
 * Every step is recorded per recipient in `notification_deliveries`; the row
 * is inserted (claimed) before sending, so a step never goes out twice.
 */

export const ESCALATION_DELAY_MS = 10 * 60 * 1000;
/** Cycles older than this are left alone (covers a long weekend outside hours). */
const MAX_CYCLE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Shopper-message pushes about one conversation: at most one per recipient per window. */
export const COLLAPSE_WINDOW_MS = 2 * 60 * 1000;
const EXCERPT_LENGTH = 120;
/** How much of the conversation an email shows. */
const EMAIL_MESSAGE_COUNT = 4;
const EMAIL_EXCERPT_LENGTH = 280;

export type EscalationStep = "repush" | "email";

export interface EscalationState {
  status: ConversationStatus;
  assignedUserId: string | null;
  cycleStartedAt: Date;
  /** A HumanAgent message was saved since the cycle started. */
  humanReplied: boolean;
  withinBusinessHours: boolean;
  /** When the re-push step was claimed, or null if not yet. */
  repushAt: Date | null;
  /** The re-push reached at least one device. */
  repushDelivered: boolean;
  emailed: boolean;
  now: Date;
}

/** The ladder's decision for one conversation; null = nothing to do now. */
export function nextEscalationStep(state: EscalationState): EscalationStep | null {
  if (state.status !== "pending-human") return null;
  if (state.assignedUserId || state.humanReplied) return null;
  if (!state.withinBusinessHours) return null;
  if (state.emailed) return null;

  const now = state.now.getTime();
  if (!state.repushAt) {
    return now - state.cycleStartedAt.getTime() >= ESCALATION_DELAY_MS ? "repush" : null;
  }
  if (!state.repushDelivered) return "email";
  return now - state.repushAt.getTime() >= ESCALATION_DELAY_MS ? "email" : null;
}

export interface MemberCandidate {
  id: string;
  email: string;
  membershipActive: boolean;
  userActive: boolean;
  status: string;
  /** Lock-screen privacy: send this person a generic alert with no customer details. */
  hideAlertPreview: boolean;
  /** Dashboard language; null reads alerts in the organization's language. */
  interfaceLanguage: string | null;
}

export type CustomerMessageAlert = "customer_reply" | "followup";

/**
 * Which alert a new shopper message raises, from the conversation's status
 * before the message. A person holds it (taken over or assigned): tell them.
 * Already waiting for a person: tell the team again, within business hours
 * only (outside them the AI keeps answering). Otherwise the AI answers.
 */
export async function customerMessageAlert(input: {
  previousStatus: ConversationStatus;
  assignedUserId: string | null;
  isWithinBusinessHours: () => Promise<boolean>;
}): Promise<CustomerMessageAlert | null> {
  if (input.previousStatus === "human-took-over" || input.assignedUserId) return "customer_reply";
  if (input.previousStatus !== "pending-human") return null;
  return (await input.isWithinBusinessHours()) ? "followup" : null;
}

/** Start of the collapse window a shopper message falls in. */
export function collapseWindowStart(at: Date): Date {
  return new Date(Math.floor(at.getTime() / COLLAPSE_WINDOW_MS) * COLLAPSE_WINDOW_MS);
}

/** Alerts go only to active members of the organization who are set to Available. */
export function isAlertRecipient(member: MemberCandidate): boolean {
  return member.membershipActive && member.userActive && member.status === "available";
}

const COPY: Record<
  NotificationLocale,
  {
    pushTitle: string;
    repushTitle: string;
    untitled: string;
    summaryPending: string;
    emailSubject: (who: string) => string;
    emailTitle: (who: string) => string;
    emailMessage: (who: string) => string;
    emailStatus: string;
    waited: (minutes: number) => string;
    aiLabel: string;
    teamLabel: string;
    emailButton: string;
    emailFooter: string;
    replyTitle: string;
    followupTitle: string;
    unansweredTitle: string;
    unansweredBody: (who: string, minutes: number) => string;
    unansweredEmailTitle: (who: string) => string;
    unansweredEmailMessage: string;
    unansweredEmailStatus: string;
  }
> = {
  en: {
    pushTitle: "A customer needs a human",
    repushTitle: "A customer is still waiting for a human",
    untitled: "New conversation",
    summaryPending: "Tap to open the conversation and take over.",
    emailSubject: (who) => `${who} is still waiting for a reply`,
    emailTitle: (who) => `${who} is still waiting`,
    emailMessage: (who) => `${who} asked for a person and nobody on your team has answered yet.`,
    emailStatus: "Asked for a person",
    waited: (minutes) => `${minutes} min`,
    aiLabel: "AI agent",
    teamLabel: "Your team",
    emailButton: "Open the conversation",
    emailFooter:
      "You get this email because you are set to Available in Hay.chat. Set yourself to Away to stop these alerts.",
    replyTitle: "A customer replied",
    followupTitle: "New message from a waiting customer",
    unansweredTitle: "A customer is waiting for your reply",
    unansweredBody: (who, minutes) => `${who} has waited ${minutes} minutes for a reply.`,
    unansweredEmailTitle: (who) => `${who} is waiting for your reply`,
    unansweredEmailMessage:
      "Your team took this conversation over, and the last message has had no reply.",
    unansweredEmailStatus: "Waiting for your team",
  },
  "pt-BR": {
    pushTitle: "Um cliente precisa de um humano",
    repushTitle: "Um cliente ainda está esperando um humano",
    untitled: "Nova conversa",
    summaryPending: "Toque para abrir a conversa e assumir.",
    emailSubject: (who) => `${who} ainda está esperando uma resposta`,
    emailTitle: (who) => `${who} ainda está esperando`,
    emailMessage: (who) =>
      `${who} pediu para falar com uma pessoa e ninguém da sua equipe respondeu ainda.`,
    emailStatus: "Pediu para falar com uma pessoa",
    waited: (minutes) => `${minutes} min`,
    aiLabel: "Agente de IA",
    teamLabel: "Sua equipe",
    emailButton: "Abrir a conversa",
    emailFooter:
      "Você recebe este e-mail porque está como Disponível no Hay.chat. Mude para Ausente para parar estes alertas.",
    replyTitle: "Um cliente respondeu",
    followupTitle: "Nova mensagem de um cliente que está esperando",
    unansweredTitle: "Um cliente está esperando sua resposta",
    unansweredBody: (who, minutes) => `${who} está esperando uma resposta há ${minutes} minutos.`,
    unansweredEmailTitle: (who) => `${who} está esperando sua resposta`,
    unansweredEmailMessage:
      "Sua equipe assumiu esta conversa, e a última mensagem ficou sem resposta.",
    unansweredEmailStatus: "Esperando sua equipe",
  },
  es: {
    pushTitle: "Un cliente necesita a una persona",
    repushTitle: "Un cliente sigue esperando a una persona",
    untitled: "Nueva conversación",
    summaryPending: "Toca para abrir la conversación y atenderla.",
    emailSubject: (who) => `${who} sigue esperando una respuesta`,
    emailTitle: (who) => `${who} sigue esperando`,
    emailMessage: (who) =>
      `${who} pidió hablar con una persona y nadie de tu equipo ha respondido todavía.`,
    emailStatus: "Pidió hablar con una persona",
    waited: (minutes) => `${minutes} min`,
    aiLabel: "Agente de IA",
    teamLabel: "Tu equipo",
    emailButton: "Abrir la conversación",
    emailFooter:
      "Recibes este correo porque tu estado en Hay.chat es Disponible. Cambia a Ausente para dejar de recibir estas alertas.",
    replyTitle: "Un cliente respondió",
    followupTitle: "Nuevo mensaje de un cliente que está esperando",
    unansweredTitle: "Un cliente está esperando tu respuesta",
    unansweredBody: (who, minutes) => `${who} lleva ${minutes} minutos esperando una respuesta.`,
    unansweredEmailTitle: (who) => `${who} espera tu respuesta`,
    unansweredEmailMessage:
      "Tu equipo tomó esta conversación y el último mensaje no ha tenido respuesta.",
    unansweredEmailStatus: "Esperando a tu equipo",
  },
  nl: {
    pushTitle: "Een klant heeft een mens nodig",
    repushTitle: "Een klant wacht nog steeds op een mens",
    untitled: "Nieuw gesprek",
    summaryPending: "Tik om het gesprek te openen en over te nemen.",
    emailSubject: (who) => `${who} wacht nog steeds op een antwoord`,
    emailTitle: (who) => `${who} wacht nog steeds`,
    emailMessage: (who) =>
      `${who} heeft om een mens gevraagd en nog niemand van je team heeft gereageerd.`,
    emailStatus: "Vroeg om een mens",
    waited: (minutes) => `${minutes} min`,
    aiLabel: "AI-agent",
    teamLabel: "Je team",
    emailButton: "Gesprek openen",
    emailFooter:
      "Je ontvangt deze e-mail omdat je in Hay.chat op Beschikbaar staat. Zet jezelf op Afwezig om deze meldingen niet meer te krijgen.",
    replyTitle: "Een klant heeft gereageerd",
    followupTitle: "Nieuw bericht van een wachtende klant",
    unansweredTitle: "Een klant wacht op je antwoord",
    unansweredBody: (who, minutes) => `${who} wacht al ${minutes} minuten op een antwoord.`,
    unansweredEmailTitle: (who) => `${who} wacht op je antwoord`,
    unansweredEmailMessage:
      "Je team heeft dit gesprek overgenomen en het laatste bericht is nog niet beantwoord.",
    unansweredEmailStatus: "Wacht op je team",
  },
};

/** Quick check with the team (D19): push and email copy. */
const QUESTION_COPY: Record<
  NotificationLocale,
  {
    pushTitle: string;
    emailSubject: (who: string) => string;
    emailTitle: string;
    emailMessage: (who: string) => string;
    questionLabel: string;
    customerMessageLabel: string;
    emailButton: string;
    emailFooter: string;
  }
> = {
  en: {
    pushTitle: "A customer is waiting on a question",
    emailSubject: (who) => `${who} asked something the AI couldn't answer`,
    emailTitle: "Can you answer this one?",
    emailMessage: (who) =>
      `${who} asked something the AI couldn't answer, so it is checking with your team. Answer it and the AI passes it on to the customer in their language.`,
    questionLabel: "The AI is asking",
    customerMessageLabel: "Customer's message",
    emailButton: "Answer the question",
    emailFooter:
      "The link needs no login, works once and expires in 24 hours. You can also answer from the Inbox in Hay.chat.",
  },
  "pt-BR": {
    pushTitle: "Um cliente está esperando uma resposta",
    emailSubject: (who) => `${who} perguntou algo que a IA não soube responder`,
    emailTitle: "Você sabe responder esta?",
    emailMessage: (who) =>
      `${who} perguntou algo que a IA não soube responder, então ela está verificando com a sua equipe. Responda e a IA repassa a resposta ao cliente no idioma dele.`,
    questionLabel: "A IA está perguntando",
    customerMessageLabel: "Mensagem do cliente",
    emailButton: "Responder a pergunta",
    emailFooter:
      "O link não precisa de login, funciona uma vez e expira em 24 horas. Você também pode responder pela Caixa de entrada do Hay.chat.",
  },
  es: {
    pushTitle: "Un cliente espera una respuesta",
    emailSubject: (who) => `${who} preguntó algo que la IA no supo responder`,
    emailTitle: "¿Puedes responder a esta?",
    emailMessage: (who) =>
      `${who} preguntó algo que la IA no supo responder, así que lo está consultando con tu equipo. Respóndelo y la IA se lo pasa al cliente en su idioma.`,
    questionLabel: "La IA pregunta",
    customerMessageLabel: "Mensaje del cliente",
    emailButton: "Responder la pregunta",
    emailFooter:
      "El enlace no necesita inicio de sesión, funciona una vez y caduca en 24 horas. También puedes responder desde la Bandeja de entrada de Hay.chat.",
  },
  nl: {
    pushTitle: "Een klant wacht op een antwoord op een vraag",
    emailSubject: (who) => `${who} vroeg iets waar de AI geen antwoord op had`,
    emailTitle: "Weet jij het antwoord?",
    emailMessage: (who) =>
      `${who} vroeg iets waar de AI geen antwoord op had, dus de AI legt het voor aan je team. Beantwoord de vraag en de AI stuurt je antwoord door naar de klant, in de taal van de klant.`,
    questionLabel: "De AI vraagt",
    customerMessageLabel: "Bericht van de klant",
    emailButton: "Vraag beantwoorden",
    emailFooter:
      "Voor de link hoef je niet in te loggen. Hij werkt één keer en verloopt na 24 uur. Je kunt ook antwoorden vanuit de Inbox in Hay.chat.",
  },
};

function conversationPath(conversation: Pick<Conversation, "id" | "organization_id">): string {
  return orgDashboardPath(conversation.organization_id, `/conversations/${conversation.id}`);
}

/**
 * The lock-screen-safe version of an alert: no customer name, summary or
 * message text. Same link and tag, so tapping it still opens the conversation.
 */
export function privateAlertPayload(payload: PushPayload, locale: NotificationLocale): PushPayload {
  return { ...payload, title: "Hay.chat", body: COPY[locale].pushTitle };
}

/** Notifications about one conversation replace each other on a device. */
function conversationTag(conversation: Pick<Conversation, "id">): string {
  return `conversation:${conversation.id}`;
}

function customerLabel(conversation: Conversation, locale: NotificationLocale): string {
  return conversation.customer?.name || conversation.title || COPY[locale].untitled;
}

/** One line of a shopper message for a notification body. */
function excerpt(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > EXCERPT_LENGTH ? `${line.slice(0, EXCERPT_LENGTH - 1)}…` : line;
}

/** A message as it reads in an email bubble: no markdown, cut at a sensible length. */
function emailExcerpt(text: string): string {
  const plain = stripMarkdown(text.slice(0, 4000)).replace(/\s+/g, " ").trim();
  return plain.length > EMAIL_EXCERPT_LENGTH
    ? `${plain.slice(0, EMAIL_EXCERPT_LENGTH - 1).trimEnd()}…`
    : plain;
}

function minutesSince(since: Date, now: Date): number {
  return Math.max(1, Math.round((now.getTime() - since.getTime()) / 60000));
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error as QueryFailedError & { code?: string }).code === "23505"
  );
}

class ConversationAlertService {
  private deliveries() {
    return AppDataSource.getRepository(NotificationDelivery);
  }

  /** Active, Available members of the organization (with their email). */
  async findRecipients(organizationId: string): Promise<MemberCandidate[]> {
    const rows: Array<{
      id: string;
      email: string;
      membership_active: boolean;
      user_active: boolean;
      status: string;
      hide_alert_preview: boolean;
      interface_language: string | null;
    }> = await AppDataSource.query(
      `SELECT u.id, u.email, uo.is_active AS membership_active,
              u.is_active AS user_active, u.status, u.hide_alert_preview, u.interface_language
         FROM user_organizations uo
         JOIN users u ON u.id = uo.user_id
        WHERE uo.organization_id = $1
          AND uo.is_active = true
          AND u.is_active = true
          AND u.status = 'available'`,
      [organizationId],
    );
    return rows
      .map((row) => ({
        id: row.id,
        email: row.email,
        membershipActive: row.membership_active,
        userActive: row.user_active,
        status: row.status,
        hideAlertPreview: row.hide_alert_preview === true,
        interfaceLanguage: row.interface_language,
      }))
      .filter(isAlertRecipient);
  }

  /** Every active member of the organization, whatever their status (quick checks ask everyone). */
  async findActiveMembers(organizationId: string): Promise<MemberCandidate[]> {
    const rows: Array<{
      id: string;
      email: string;
      status: string;
      hide_alert_preview: boolean;
      interface_language: string | null;
    }> = await AppDataSource.query(
      `SELECT u.id, u.email, u.status, u.hide_alert_preview, u.interface_language
         FROM user_organizations uo
         JOIN users u ON u.id = uo.user_id
        WHERE uo.organization_id = $1
          AND uo.is_active = true
          AND u.is_active = true`,
      [organizationId],
    );
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      membershipActive: true,
      userActive: true,
      status: row.status,
      hideAlertPreview: row.hide_alert_preview === true,
      interfaceLanguage: row.interface_language,
    }));
  }

  /**
   * A quick check with the team (D19-3, D19-5): every active member (Roger,
   * D19 answer 5) gets a push (unless the hand-off alert already covers the
   * conversation) and an email with a one-field answer link (no login, single
   * use, 24 h). Recorded and claim-first per recipient like the other steps.
   * The question is the shopper's (or the AI's) text: plain text only.
   */
  async onTeamQuestion(
    conversation: Conversation,
    question: { id: string; askedAt: Date; question: string; customerMessage: string | null },
    options: { push: boolean; answerLink: (userId: string) => string },
  ): Promise<{ pushed: number; emailed: number }> {
    if (isSimulationConversation(conversation.metadata)) return { pushed: 0, emailed: 0 };
    const recipients = await this.findActiveMembers(conversation.organization_id);
    if (recipients.length === 0) return { pushed: 0, emailed: 0 };

    const organizationLocale = await organizationNotificationLocale(conversation.organization_id);
    let pushed = 0;
    if (options.push) {
      const results = await this.pushTo(
        conversation,
        question.askedAt,
        "question",
        recipients,
        organizationLocale,
        (locale) => ({
          kind: "team_question",
          title: QUESTION_COPY[locale].pushTitle,
          body: `${customerLabel(conversation, locale)}: ${excerpt(question.question)}`,
          url: orgDashboardPath(conversation.organization_id, `/inbox?question=${question.id}`),
          tag: `team_question:${question.id}`,
        }),
        (locale) => ({ title: "Hay.chat", body: QUESTION_COPY[locale].pushTitle }),
      );
      pushed = [...results.values()].filter((status) => status === "sent").length;
    }

    const { emailService } = await import("./email.service");
    let emailed = 0;
    await Promise.all(
      recipients.map(async (recipient) => {
        const row = await this.claim(
          conversation,
          question.askedAt,
          "question_email",
          "email",
          recipient.id,
        );
        if (!row) return;
        const locale = recipientNotificationLocale(recipient.interfaceLanguage, organizationLocale);
        const copy = QUESTION_COPY[locale];
        const who = customerLabel(conversation, locale);
        try {
          const result = await emailService.sendTemplateEmail({
            to: recipient.email,
            subject: copy.emailSubject(who),
            template: "notification",
            locale,
            variables: {
              notificationTitle: copy.emailTitle,
              notificationMessage: copy.emailMessage(who),
              // Someone who hides customer details in their alerts gets none of what was said.
              quotes: recipient.hideAlertPreview
                ? []
                : [
                    ...(question.customerMessage && question.customerMessage !== question.question
                      ? [{ label: copy.customerMessageLabel, value: question.customerMessage }]
                      : []),
                    { label: copy.questionLabel, value: question.question },
                  ],
              actionButton: { url: options.answerLink(recipient.id), text: copy.emailButton },
              additionalInfo: copy.emailFooter,
            },
          });
          await this.finish(row, result.success ? "sent" : "failed", result.error ?? null);
          if (result.success) emailed++;
        } catch (error) {
          await this.finish(row, "failed", error instanceof Error ? error.message : String(error));
        }
      }),
    );
    return { pushed, emailed };
  }

  /** Called by the conversation repository on every status transition. */
  async onConversationStatusChanged(conversation: Conversation): Promise<void> {
    if (conversation.status !== "pending-human") return;
    if (isSimulationConversation(conversation.metadata)) return;
    await this.pushStep(conversation, new Date(), "initial");
  }

  /**
   * Claim the step for one recipient. Returns the row, or null when this step
   * was already claimed (another sweep, or a retry).
   */
  private async claim(
    conversation: Conversation,
    cycleStartedAt: Date,
    step: NotificationStep,
    channel: NotificationChannel,
    userId: string,
  ): Promise<NotificationDelivery | null> {
    try {
      return await this.deliveries().save(
        this.deliveries().create({
          organization_id: conversation.organization_id,
          conversation_id: conversation.id,
          user_id: userId,
          cycle_started_at: cycleStartedAt,
          step,
          channel,
          status: "pending",
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  private async finish(
    row: NotificationDelivery,
    status: NotificationStatus,
    detail: string | null,
  ): Promise<void> {
    await this.deliveries().update(
      { id: row.id },
      { status, detail, sent_at: status === "sent" ? new Date() : null },
    );
  }

  /**
   * Push one step to each recipient's devices, recording the result per
   * recipient, in their own language (the organization's when they have
   * none). Returns the status of each recipient this call claimed
   * (recipients already claimed by an earlier call are left out). A recipient
   * with lock-screen privacy on gets the generic alert instead.
   */
  private async pushTo(
    conversation: Conversation,
    cycleStartedAt: Date,
    step: NotificationStep,
    recipients: MemberCandidate[],
    organizationLocale: NotificationLocale,
    payloadFor: (locale: NotificationLocale) => PushPayload,
    privateCopyFor?: (locale: NotificationLocale) => { title: string; body: string },
  ): Promise<Map<string, NotificationStatus>> {
    const results = new Map<string, NotificationStatus>();
    await Promise.all(
      recipients.map(async (recipient) => {
        const row = await this.claim(conversation, cycleStartedAt, step, "push", recipient.id);
        if (!row) return;
        const locale = recipientNotificationLocale(recipient.interfaceLanguage, organizationLocale);
        const payload = payloadFor(locale);
        let status: NotificationStatus;
        try {
          const result = await pushNotificationService.sendToUser(
            recipient.id,
            !recipient.hideAlertPreview
              ? payload
              : privateCopyFor
                ? { ...payload, ...privateCopyFor(locale) }
                : privateAlertPayload(payload, locale),
          );
          status =
            result.sent > 0 ? "sent" : result.devices - result.removed > 0 ? "failed" : "no_device";
          await this.finish(row, status, `devices=${result.devices} sent=${result.sent}`);
        } catch (error) {
          status = "failed";
          await this.finish(row, status, error instanceof Error ? error.message : String(error));
        }
        results.set(recipient.id, status);
      }),
    );
    return results;
  }

  /** Initial push or re-push to every recipient's devices. Recorded even with push off. */
  private async pushStep(
    conversation: Conversation,
    cycleStartedAt: Date,
    step: "initial" | "repush",
  ): Promise<void> {
    const recipients = await this.findRecipients(conversation.organization_id);
    if (recipients.length === 0) {
      logger.info(
        { conversationId: conversation.id, step },
        "No Available member to alert for a conversation waiting for a human",
      );
      return;
    }

    const organizationLocale = await organizationNotificationLocale(conversation.organization_id);
    await this.pushTo(
      conversation,
      cycleStartedAt,
      step,
      recipients,
      organizationLocale,
      (locale) => {
        const copy = COPY[locale];
        const who = customerLabel(conversation, locale);
        return {
          kind: "conversation_needs_attention",
          title: step === "initial" ? copy.pushTitle : copy.repushTitle,
          body: conversation.summary
            ? `${who}: ${conversation.summary}`
            : `${who}. ${copy.summaryPending}`,
          url: conversationPath(conversation),
          tag: conversationTag(conversation),
        };
      },
    );
  }

  /**
   * The end of the conversation for an email: the last messages the shopper
   * could see, oldest first, as plain text and cut short.
   */
  private async recentMessages(conversationId: string): Promise<Message[]> {
    const messages = await AppDataSource.getRepository(Message).find({
      where: {
        conversation_id: conversationId,
        type: In([MessageType.CUSTOMER, MessageType.BOT_AGENT, MessageType.HUMAN_AGENT]),
        deliveryState: DeliveryState.SENT,
      },
      order: { created_at: "DESC" },
      take: EMAIL_MESSAGE_COUNT,
    });
    return messages.filter((message) => message.content?.trim()).reverse();
  }

  /** Email one step to each recipient in their language, recording the result per recipient. */
  private async emailTo(
    conversation: Conversation,
    cycleStartedAt: Date,
    step: "email" | "unanswered_email",
    recipients: MemberCandidate[],
    minutes: number,
  ): Promise<void> {
    if (recipients.length === 0) return;

    const { emailService } = await import("./email.service");
    const organizationLocale = await organizationNotificationLocale(conversation.organization_id);
    const url = `${getDashboardUrl()}${conversationPath(conversation)}`;
    const messages = await this.recentMessages(conversation.id);

    await Promise.all(
      recipients.map(async (recipient) => {
        const row = await this.claim(conversation, cycleStartedAt, step, "email", recipient.id);
        if (!row) return;
        const locale = recipientNotificationLocale(recipient.interfaceLanguage, organizationLocale);
        const copy = COPY[locale];
        const who = customerLabel(conversation, locale);
        const unanswered = step === "unanswered_email";
        try {
          const result = await emailService.sendTemplateEmail({
            to: recipient.email,
            subject: copy.emailSubject(who),
            template: "conversation-waiting",
            locale,
            variables: {
              title: unanswered ? copy.unansweredEmailTitle(who) : copy.emailTitle(who),
              message: unanswered ? copy.unansweredEmailMessage : copy.emailMessage(who),
              customerName: who,
              initials: initials(who),
              status: unanswered ? copy.unansweredEmailStatus : copy.emailStatus,
              waited: copy.waited(minutes),
              // Someone who hides customer details in their alerts gets none of what was said.
              messages: recipient.hideAlertPreview
                ? []
                : messages.map((message) => ({
                    fromCustomer: message.type === MessageType.CUSTOMER,
                    sender: message.type === MessageType.BOT_AGENT ? copy.aiLabel : copy.teamLabel,
                    text: emailExcerpt(message.content),
                  })),
              actionButton: { url, text: copy.emailButton },
              footerNote: copy.emailFooter,
            },
          });
          await this.finish(row, result.success ? "sent" : "failed", result.error ?? null);
        } catch (error) {
          await this.finish(row, "failed", error instanceof Error ? error.message : String(error));
        }
      }),
    );
  }

  private async emailStep(
    conversation: Conversation,
    cycleStartedAt: Date,
    now: Date,
  ): Promise<void> {
    const recipients = await this.findRecipients(conversation.organization_id);
    const minutes = minutesSince(cycleStartedAt, now);
    await this.emailTo(conversation, cycleStartedAt, "email", recipients, minutes);
  }

  /**
   * Who hears about a conversation a person holds: the assignee when they are
   * Available, otherwise every Available member (the assignee stepped away).
   */
  private async heldRecipients(conversation: Conversation): Promise<MemberCandidate[]> {
    const recipients = await this.findRecipients(conversation.organization_id);
    const assignee = recipients.find((member) => member.id === conversation.assigned_user_id);
    return assignee ? [assignee] : recipients;
  }

  /**
   * A shopper message was saved (D11-7). `previousStatus` is the
   * conversation's status before the message changed it. Never throws into
   * message intake; callers run it without waiting.
   */
  async onCustomerMessage(
    conversation: Conversation,
    previousStatus: ConversationStatus,
    message: { content: string; created_at: Date },
  ): Promise<void> {
    if (isSimulationConversation(conversation.metadata)) return;
    const alert = await customerMessageAlert({
      previousStatus,
      assignedUserId: conversation.assigned_user_id,
      isWithinBusinessHours: () =>
        isWithinBusinessHours({
          organizationId: conversation.organization_id,
          channel: conversation.channel,
        }),
    });
    if (!alert) return;

    // The caller's instance may not carry the customer (for the name)
    const target = conversation.customer
      ? conversation
      : ((await AppDataSource.getRepository(Conversation).findOne({
          where: { id: conversation.id },
          relations: { customer: true },
        })) ?? conversation);

    const recipients =
      alert === "customer_reply"
        ? await this.heldRecipients(target)
        : await this.findRecipients(target.organization_id);
    if (recipients.length === 0) return;

    const organizationLocale = await organizationNotificationLocale(target.organization_id);
    const text = excerpt(message.content);
    await this.pushTo(
      target,
      collapseWindowStart(message.created_at),
      alert,
      recipients,
      organizationLocale,
      (locale) => {
        const copy = COPY[locale];
        const who = customerLabel(target, locale);
        return {
          kind: "conversation_needs_attention",
          title: alert === "customer_reply" ? copy.replyTitle : copy.followupTitle,
          body: text ? `${who}: ${text}` : `${who}. ${copy.summaryPending}`,
          url: conversationPath(target),
          tag: conversationTag(target),
        };
      },
    );
  }

  /**
   * Scheduled sweep (D11-7): conversations a person holds (taken over or
   * assigned) whose last shopper message has had no reply from a person for
   * ESCALATION_DELAY_MS, within business hours. One alert per unanswered
   * message: push, then email whoever the push reached on no device.
   */
  async runUnansweredSweep(now: Date = new Date()): Promise<void> {
    const waiting: Array<{ conversation_id: string; waiting_since: Date }> =
      await AppDataSource.query(
        `SELECT c.id AS conversation_id, last.created_at AS waiting_since
           FROM conversations c
           JOIN LATERAL (
                  SELECT m.created_at
                    FROM messages m
                   WHERE m.conversation_id = c.id AND m.type = $1
                   ORDER BY m.created_at DESC
                   LIMIT 1
                ) last ON true
          WHERE c.deleted_at IS NULL
            AND c.status IN ('open', 'human-took-over', 'pending-human')
            AND (c.status = 'human-took-over' OR c.assigned_user_id IS NOT NULL)
            AND last.created_at <= $3
            AND last.created_at > $4
            AND NOT EXISTS (
                  SELECT 1 FROM messages h
                   WHERE h.conversation_id = c.id AND h.type = $2
                     AND h.created_at > last.created_at
                )
            AND NOT EXISTS (
                  SELECT 1 FROM notification_deliveries d
                   WHERE d.conversation_id = c.id AND d.step = 'unanswered'
                     AND d.cycle_started_at = last.created_at
                )`,
        [
          MessageType.CUSTOMER,
          MessageType.HUMAN_AGENT,
          new Date(now.getTime() - ESCALATION_DELAY_MS),
          new Date(now.getTime() - MAX_CYCLE_AGE_MS),
        ],
      );

    for (const row of waiting) {
      try {
        await this.alertUnanswered(row.conversation_id, new Date(row.waiting_since), now);
      } catch (error) {
        logger.error(
          { err: error, conversationId: row.conversation_id },
          "Unanswered-conversation alert failed",
        );
      }
    }
  }

  private async alertUnanswered(
    conversationId: string,
    waitingSince: Date,
    now: Date,
  ): Promise<void> {
    const conversation = await AppDataSource.getRepository(Conversation).findOne({
      where: { id: conversationId },
      relations: { customer: true },
    });
    if (!conversation) return;
    const withinHours = await isWithinBusinessHours(
      { organizationId: conversation.organization_id, channel: conversation.channel },
      now,
    );
    if (!withinHours) return;

    const recipients = await this.heldRecipients(conversation);
    if (recipients.length === 0) return;

    const organizationLocale = await organizationNotificationLocale(conversation.organization_id);
    const minutes = minutesSince(waitingSince, now);
    const results = await this.pushTo(
      conversation,
      waitingSince,
      "unanswered",
      recipients,
      organizationLocale,
      (locale) => ({
        kind: "conversation_needs_attention",
        title: COPY[locale].unansweredTitle,
        body: COPY[locale].unansweredBody(customerLabel(conversation, locale), minutes),
        url: conversationPath(conversation),
        tag: conversationTag(conversation),
      }),
    );

    const unreached = recipients.filter((recipient) => {
      const status = results.get(recipient.id);
      return status !== undefined && status !== "sent";
    });
    await this.emailTo(conversation, waitingSince, "unanswered_email", unreached, minutes);
  }

  /**
   * Scheduled sweep: advance the ladder of every conversation whose current
   * cycle is still waiting for a human.
   */
  async runEscalationSweep(now: Date = new Date()): Promise<void> {
    const cycles: Array<{ conversation_id: string; cycle_started_at: Date }> =
      await AppDataSource.query(
        `SELECT d.conversation_id, MAX(d.cycle_started_at) AS cycle_started_at
           FROM notification_deliveries d
           JOIN conversations c ON c.id = d.conversation_id
          WHERE d.step = 'initial'
            AND d.cycle_started_at > $1
            AND c.status = 'pending-human'
            AND c.assigned_user_id IS NULL
            AND c.deleted_at IS NULL
          GROUP BY d.conversation_id`,
        [new Date(now.getTime() - MAX_CYCLE_AGE_MS)],
      );

    for (const cycle of cycles) {
      try {
        await this.escalate(cycle.conversation_id, new Date(cycle.cycle_started_at), now);
      } catch (error) {
        logger.error(
          { err: error, conversationId: cycle.conversation_id },
          "Alert escalation failed",
        );
      }
    }

    await this.runUnansweredSweep(now);
  }

  private async escalate(conversationId: string, cycleStartedAt: Date, now: Date): Promise<void> {
    const conversation = await AppDataSource.getRepository(Conversation).findOne({
      where: { id: conversationId },
      relations: { customer: true },
    });
    if (!conversation) return;

    const steps = await this.deliveries().find({
      where: { conversation_id: conversationId, cycle_started_at: cycleStartedAt },
    });
    const repushRows = steps.filter((row) => row.step === "repush");
    const humanReplies = await AppDataSource.getRepository(Message)
      .createQueryBuilder("m")
      .where("m.conversation_id = :conversationId", { conversationId })
      .andWhere("m.type = :type", { type: MessageType.HUMAN_AGENT })
      .andWhere("m.created_at >= :cycleStartedAt", { cycleStartedAt })
      .getCount();

    const step = nextEscalationStep({
      status: conversation.status,
      assignedUserId: conversation.assigned_user_id,
      cycleStartedAt,
      humanReplied: humanReplies > 0,
      withinBusinessHours: await isWithinBusinessHours(
        { organizationId: conversation.organization_id, channel: conversation.channel },
        now,
      ),
      repushAt: repushRows.length
        ? new Date(Math.min(...repushRows.map((row) => row.created_at.getTime())))
        : null,
      repushDelivered: repushRows.some((row) => row.status === "sent"),
      emailed: steps.some((row) => row.step === "email"),
      now,
    });

    if (step === "repush") await this.pushStep(conversation, cycleStartedAt, "repush");
    if (step === "email") await this.emailStep(conversation, cycleStartedAt, now);
  }
}

export const conversationAlertService = new ConversationAlertService();
