import { v4 as uuidv4 } from "uuid";
import { AppDataSource } from "@server/database/data-source";
import {
  PendingAction,
  type PendingActionHoldReason,
  type PendingActionStatus,
} from "@server/database/entities/pending-action.entity";
import { hookManager } from "@server/services/hooks/hook-manager";
import type { AuthUser } from "@server/lib/auth/AuthUser";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import type { ActionApprovalConfig } from "@server/types/organization-settings.types";
import { createLogger } from "@server/lib/logger";
import { isTestConversation } from "@server/services/close-classification/outcome-rules";
import { reportTrialActivation } from "@server/services/trial-activation.service";
import { In, MoreThan, type QueryDeepPartialEntity } from "typeorm";
import {
  GRADUATION_CATEGORIES,
  GRADUATION_WINDOW_DAYS,
  suggestGraduation,
  type GraduationSuggestion,
} from "@server/services/core/approval-graduation";
import { Conversation } from "@server/database/entities/conversation.entity";
import {
  amountEditable,
  extractAmount,
  extractCurrency,
} from "@server/services/core/action-policy";

const logger = createLogger("pending-action");

/** Top-level args that name what a call acts on (order_id, orderId, id, name, number, ...). */
const TARGET_ARG = /^(id|name|number)$|_(id|name|number)$|[a-z](Id|Name|Number)$/;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(typeof value === "string" ? value.trim().toLowerCase() : value) ?? "null";
}

/**
 * What makes two calls of one tool the same request: the records they act on
 * and the money amount, not the wording around them (a reworded reason or
 * note is still the same refund). A call with neither ids nor an amount falls
 * back to all of its args.
 */
export function requestKey(args: Record<string, unknown>): string {
  const targets = Object.fromEntries(
    Object.entries(args).filter(
      ([key, value]) =>
        TARGET_ARG.test(key) && (typeof value === "string" || typeof value === "number"),
    ),
  );
  const amount = extractAmount(args);
  if (Object.keys(targets).length === 0 && amount === null) return canonical(args);
  return canonical({ targets, amount });
}

export type PendingActionEvent =
  "action_requested" | "action_approved" | "action_rejected" | "action_executed" | "action_expired";

export interface HoldInput {
  organizationId: string;
  conversationId: string;
  messageId?: string | null;
  pluginId: string | null;
  toolName: string;
  category: string;
  args: Record<string, unknown>;
  amount: number | null;
  holdReason: PendingActionHoldReason;
  expiryHours: number;
}

/**
 * decision_note on a request closed by "I'll reply myself": rejected so it
 * never runs, but handed to the team rather than declined.
 */
export const HANDLED_BY_TEAM_NOTE = "handled_by_team";

/** Result of a decision: the row as it is now, and whether this call moved it. */
export interface Transition {
  action: PendingAction | null;
  transitioned: boolean;
}

/**
 * May this user approve or reject held actions? The owner always can; other
 * roles per the org's `actionApproval.approverRoles` (owner + admin by
 * default); anyone else only with an explicit `actions:approve` permission.
 * API keys need the `actions:approve` scope.
 */
export function canApproveActions(
  user: AuthUser,
  config: Pick<ActionApprovalConfig, "approverRoles">,
): boolean {
  if (user.authMethod === "apikey") {
    return user.hasScope(RESOURCES.ACTIONS, ACTIONS.APPROVE);
  }
  const role = user.getRole();
  if (role === "owner") return true;
  if (role && config.approverRoles.includes(role)) return true;
  return (user.userOrganization?.permissions ?? []).includes(
    `${RESOURCES.ACTIONS}:${ACTIONS.APPROVE}`,
  );
}

/**
 * Who decided. `userId` is stored in `decided_by` (a users FK), so an API key
 * caller has no user id: its key id goes into the decision event instead.
 */
export interface Decider {
  userId: string | null;
  apiKeyId?: string | null;
}

/** The decider of a request: the signed-in user, or the API key that called. */
export function deciderOf(user: AuthUser): Decider {
  if (user.authMethod === "apikey") return { userId: null, apiKeyId: user.apiKeyId ?? null };
  return { userId: user.id };
}

/** The columns a status transition may set alongside the status. */
type DecisionFields = Partial<
  Pick<
    PendingAction,
    "decided_by" | "decided_at" | "decision_note" | "error_code" | "executed_at" | "args" | "amount"
  >
>;

/** An approver lowered the amount: the args to run and the new amount (D4-6). */
export interface AmountEdit {
  args: Record<string, unknown>;
  amount: number;
}

/** A pending action as the Approvals list shows it (D4-6). */
export interface ApprovalItem extends PendingAction {
  conversationTitle: string | null;
  customerName: string | null;
  amountEditable: boolean;
  currency: string | null;
}

export class PendingActionService {
  private get repo() {
    return AppDataSource.getRepository(PendingAction);
  }

  /** Hold a write call. The idempotency key is the one used if it is ever executed. */
  async hold(input: HoldInput): Promise<PendingAction> {
    const action = this.repo.create({
      organization_id: input.organizationId,
      conversation_id: input.conversationId,
      message_id: input.messageId ?? null,
      plugin_id: input.pluginId,
      tool_name: input.toolName,
      category: input.category,
      args: input.args,
      amount: input.amount,
      hold_reason: input.holdReason,
      status: "pending",
      idempotency_key: uuidv4(),
      expires_at: new Date(Date.now() + input.expiryHours * 3600_000),
    });
    const saved = await this.repo.save(action);
    await this.publish("action_requested", saved);
    return saved;
  }

  async findById(id: string, organizationId: string): Promise<PendingAction | null> {
    return this.repo.findOne({ where: { id, organization_id: organizationId } });
  }

  async listPending(organizationId: string, conversationId?: string): Promise<PendingAction[]> {
    return this.repo.find({
      where: {
        organization_id: organizationId,
        status: "pending",
        ...(conversationId ? { conversation_id: conversationId } : {}),
      },
      order: { created_at: "ASC" },
    });
  }

  /** Every pending action in the org, with what the Approvals list needs to show it. */
  async listApprovals(organizationId: string): Promise<ApprovalItem[]> {
    const actions = await this.listPending(organizationId);
    if (actions.length === 0) return [];
    const conversations = await AppDataSource.getRepository(Conversation).find({
      where: {
        id: In([...new Set(actions.map((a) => a.conversation_id))]),
        organization_id: organizationId,
      },
      relations: { customer: true },
    });
    const byId = new Map(conversations.map((c) => [c.id, c]));
    return actions.map((action) => {
      const conversation = byId.get(action.conversation_id);
      return Object.assign(action, {
        conversationTitle: conversation?.title ?? null,
        customerName:
          conversation?.customer?.name ??
          conversation?.customer?.email ??
          conversation?.customer?.phone ??
          null,
        amountEditable: amountEditable(action.args),
        currency: extractCurrency(action.args),
      });
    });
  }

  /** The graduation nudge for this org, if its recent decisions earn one (D4-11). */
  async graduationSuggestion(
    organizationId: string,
    currentThreshold: number,
  ): Promise<GraduationSuggestion | null> {
    const rows = await this.repo.find({
      where: {
        organization_id: organizationId,
        category: In([...GRADUATION_CATEGORIES]),
        hold_reason: "money_move",
        created_at: MoreThan(new Date(Date.now() - GRADUATION_WINDOW_DAYS * 86_400_000)),
      },
      select: { category: true, status: true, amount: true, args: true },
    });
    return suggestGraduation(
      rows.map((row) => ({ ...row, currency: extractCurrency(row.args) })),
      currentThreshold,
    );
  }

  async listForConversation(organizationId: string, conversationId: string) {
    return this.repo.find({
      where: { organization_id: organizationId, conversation_id: conversationId },
      order: { created_at: "ASC" },
    });
  }

  /** Is anything still waiting in this conversation? */
  async hasPending(conversationId: string): Promise<boolean> {
    return (
      (await this.repo.count({ where: { conversation_id: conversationId, status: "pending" } })) > 0
    );
  }

  /**
   * The latest request in this conversation for the same tool and the same
   * request (see requestKey) that is still waiting or was turned down, if
   * any. Lets the gate answer a repeated call without opening a second
   * request. A request handed to the team ("I'll reply myself") was not
   * declined, so it does not count.
   */
  async findEarlierRequest(
    conversationId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<PendingAction | null> {
    const candidates = await this.repo
      .createQueryBuilder("pa")
      .where("pa.conversation_id = :conversationId", { conversationId })
      .andWhere("pa.tool_name = :toolName", { toolName })
      .andWhere("pa.status IN (:...statuses)", { statuses: ["pending", "rejected"] })
      .andWhere("pa.decision_note IS DISTINCT FROM :handledByTeam", {
        handledByTeam: HANDLED_BY_TEAM_NOTE,
      })
      .orderBy("pa.created_at", "DESC")
      .getMany();
    const key = requestKey(args);
    return candidates.find((candidate) => requestKey(candidate.args) === key) ?? null;
  }

  /**
   * pending -> approved, once. Expired-but-unswept rows cannot be approved.
   * A second approve (double click, two people) gets `transitioned: false`.
   */
  async approve(
    id: string,
    organizationId: string,
    decider: Decider,
    edit?: AmountEdit,
  ): Promise<Transition> {
    const moved = await this.transition(
      id,
      organizationId,
      ["pending"],
      "approved",
      {
        decided_by: decider.userId,
        decided_at: new Date(),
        ...(edit && { args: edit.args, amount: edit.amount }),
      },
      true,
    );
    if (moved) {
      await this.publish("action_approved", moved, { ...decider });
      await this.reportActivation(moved, decider.userId);
    }
    return { action: moved ?? (await this.findById(id, organizationId)), transitioned: !!moved };
  }

  /** pending -> rejected, once. */
  async reject(
    id: string,
    organizationId: string,
    decider: Decider,
    reason: string | null,
  ): Promise<Transition> {
    const moved = await this.transition(id, organizationId, ["pending"], "rejected", {
      decided_by: decider.userId,
      decided_at: new Date(),
      decision_note: reason,
    });
    if (moved) await this.publish("action_rejected", moved, { ...decider, reason });
    return { action: moved ?? (await this.findById(id, organizationId)), transitioned: !!moved };
  }

  /** approved -> executed. */
  async markExecuted(action: PendingAction): Promise<PendingAction | null> {
    const moved = await this.transition(
      action.id,
      action.organization_id,
      ["approved"],
      "executed",
      {
        executed_at: new Date(),
      },
    );
    if (moved) await this.publish("action_executed", moved);
    return moved;
  }

  /** approved -> failed, with the reason (re-validation or tool error). */
  async markFailed(
    action: PendingAction,
    note: string,
    errorCode: string | null,
  ): Promise<PendingAction | null> {
    return this.transition(action.id, action.organization_id, ["approved"], "failed", {
      decision_note: note,
      error_code: errorCode,
    });
  }

  /** pending -> expired for every row past its deadline. Returns the rows it moved. */
  async expireDue(now: Date = new Date()): Promise<PendingAction[]> {
    const result = await this.repo
      .createQueryBuilder()
      .update(PendingAction)
      .set({ status: "expired" })
      .where("status = 'pending'")
      .andWhere("expires_at <= :now", { now })
      .returning("*")
      .execute();
    const rows = (result.raw ?? []) as PendingAction[];
    for (const row of rows) await this.publish("action_expired", row);
    return rows;
  }

  /**
   * An approved action in a conversation with a real shopper activates the workspace
   * (`trial_activated`, once per organization). Never throws.
   */
  private async reportActivation(action: PendingAction, approverId?: string | null): Promise<void> {
    try {
      const conversation = await AppDataSource.getRepository(Conversation).findOne({
        where: { id: action.conversation_id, organization_id: action.organization_id },
        select: { id: true, metadata: true },
      });
      if (!conversation || isTestConversation(conversation.metadata)) return;
      await reportTrialActivation(action.organization_id, "action_approved", approverId);
    } catch (error) {
      logger.warn({ err: error, pendingActionId: action.id }, "Could not report activation");
    }
  }

  /**
   * Conditional UPDATE: only moves a row that is still in one of `from`.
   * Returns the updated row, or null if someone else moved it first.
   */
  private async transition(
    id: string,
    organizationId: string,
    from: PendingActionStatus[],
    to: PendingActionStatus,
    fields: DecisionFields,
    requireNotExpired = false,
  ): Promise<PendingAction | null> {
    const qb = this.repo
      .createQueryBuilder()
      .update(PendingAction)
      .set({ ...fields, status: to } as QueryDeepPartialEntity<PendingAction>)
      .where("id = :id", { id })
      .andWhere("organization_id = :organizationId", { organizationId })
      .andWhere("status IN (:...from)", { from });
    if (requireNotExpired) qb.andWhere("expires_at > now()");
    const result = await qb.returning("*").execute();
    const row = (result.raw as PendingAction[] | undefined)?.[0];
    return row ? this.repo.create(row) : null;
  }

  /** Dashboard push (Redis websocket:events) and in-process hooks. Never throws. */
  private async publish(
    event: PendingActionEvent,
    action: PendingAction,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const payload = {
      pendingActionId: action.id,
      conversationId: action.conversation_id,
      toolName: action.tool_name,
      category: action.category,
      status: action.status,
      ...extra,
    };
    try {
      await hookManager.trigger(event, {
        organizationId: action.organization_id,
        conversationId: action.conversation_id,
        metadata: payload,
      });
      const { redisService } = await import("@server/services/redis.service");
      if (redisService.isConnected()) {
        await redisService.publish("websocket:events", {
          type: event,
          organizationId: action.organization_id,
          payload,
        });
      }
    } catch (err) {
      logger.warn({ err, event, pendingActionId: action.id }, "Failed to publish action event");
    }
  }
}

export const pendingActionService = new PendingActionService();
