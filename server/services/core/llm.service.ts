import { withSpan } from "@server/lib/tracing";
import { Message, MessageType } from "@server/database/entities/message.entity";
import { config } from "@server/config/env";
import { createLogger } from "@server/lib/logger";
import { llmProviderFactory } from "@server/services/llm/llm-provider.factory";
import { currentTurnSignal } from "@server/services/llm/turn-deadline";
import { emitUsage } from "@server/services/llm/usage-sink";
import { modelFlags } from "@server/services/llm/model-catalog";
import { describeAttachmentsForAgent } from "@server/services/media-analysis/agent-view";
import {
  escapeDataTags,
  renderToolResult,
  splitToolReference,
} from "@server/services/core/prompt-data";
import {
  buildRepairMessages,
  StructuredOutputError,
  validateJsonString,
} from "@server/services/llm/structured-output";
import type {
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ChatResult,
  EmbeddingRequest,
  ModelTier,
  UsageRecord,
} from "@server/services/llm/provider.types";

function sumUsage(a: UsageRecord, b: UsageRecord): UsageRecord {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    cachedPromptTokens: a.cachedPromptTokens + b.cachedPromptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    estimated: a.estimated || b.estimated,
  };
}

/** Result of a chat call with its normalized usage + provenance, for callers that need it. */
export interface ChatMeta<T> {
  content: T;
  usage: ChatResult["usage"];
  model: string;
  provider: string;
}

const logger = createLogger("llm");

/** One extra attempt for a non-streaming chat call that hung or hit an overloaded vendor. */
const CHAT_ATTEMPTS = 2;
const CHAT_RETRY_DELAY_MS = 1000;
const CHAT_TIMEOUT_MS = 30000;

type LlmBundle = Awaited<ReturnType<typeof llmProviderFactory.forOrganization>>;

interface ChatLimits {
  attempts: number;
  timeoutMs: number;
  /** Whether a call that ran into our timeout is tried again. */
  retryTimeouts: boolean;
}

/**
 * Attempts and per-call timeout of a non-streaming chat call. An organization's own
 * endpoint is tried again when the vendor answers that it is busy, but not after it
 * hung past the timeout, so a slow one cannot hold a worker slot twice as long.
 */
function chatLimits(bundle: LlmBundle): ChatLimits {
  return bundle.managed
    ? { attempts: CHAT_ATTEMPTS, timeoutMs: CHAT_TIMEOUT_MS, retryTimeouts: true }
    : {
        attempts: CHAT_ATTEMPTS,
        timeoutMs: config.llm.ownEndpointTimeoutMs,
        retryTimeouts: false,
      };
}

/** A vendor's own answer (an HTTP status), as opposed to a call we gave up on. */
const isVendorAnswer = (error: unknown): boolean =>
  typeof (error as { status?: unknown } | null)?.status === "number";

/**
 * Provider failures worth another attempt: a call that hung past our timeout, or
 * a vendor answering 408/409/429/5xx (DigitalOcean's "529 Platform overloaded").
 * The SDK's own retries all run inside one timeout window, so they cannot help a
 * call that hangs. Bad requests, auth errors and schema failures are not retried.
 */
export function isTransientLlmError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") {
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }
  return /timeout|overloaded|ECONNRESET|ETIMEDOUT|ECONNREFUSED|fetch failed|socket hang up/i.test(
    error.message,
  );
}

export interface ChatOptions {
  history?: string | Message[];
  prompt?: string;
  jsonSchema?: object;
  strictSchema?: boolean; // Whether to enforce strict schema adherence (default: true for reliability)
  /**
   * Task-complexity tier; resolves to a concrete model via the org's provider config.
   * Primary selector — prefer this over `model`. Defaults to "hard".
   */
  tier?: ModelTier;
  /** Escape hatch: a concrete model id, bypassing tier resolution. */
  model?: string;
  /** Organization whose provider config to use. Falls back to the env default bundle. */
  organizationId?: string;
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  signal?: AbortSignal;
  /** Short name of the call site ("planner", "perception"), logged with each call's duration. */
  caller?: string;
}

export interface EmbeddingOptions {
  text: string;
  model?: string;
  /** Organization whose AI region to use. Falls back to the env default bundle. */
  organizationId?: string;
}

/**
 * A user turn that core built from fenced data blocks. Not a message column, so
 * nothing loaded from the database carries it.
 */
export type PromptDataMessage = Message & { isPromptData: true };

/**
 * Internal notes are kept in full for the inbox. The ones carrying staff names
 * or raw error text reach the model as fixed wording.
 */
function systemNoteForModel(message: Message): string {
  const metadata = message.metadata as Record<string, unknown> | null | undefined;
  if (metadata?.isTakeoverMessage || metadata?.isReleaseMessage || metadata?.isCloseMessage) {
    return "A team member handled part of this conversation.";
  }
  if (metadata?.isEscalation) return "The conversation was escalated to the team.";
  if (metadata?.isHandoffTicket && metadata.ok === false) return "The ticket could not be created.";
  return message.content;
}

export class LLMService {
  /** Resolve the org's provider bundle and build the provider-neutral request. */
  private async resolveChat(options: ChatOptions): Promise<{
    bundle: LlmBundle;
    request: ChatRequest;
    organizationId?: string;
    tier: ModelTier;
  }> {
    const {
      history,
      prompt,
      jsonSchema,
      strictSchema = true, // Default to strict mode for guaranteed schema compliance
      tier = "hard",
      model,
      organizationId,
      temperature = 0.7,
      max_tokens = 2000,
      signal,
    } = options;

    const bundle = await llmProviderFactory.forOrganization(organizationId);
    const resolvedModel = model ?? bundle.tiers[tier];
    // Inside a queued turn, every call also ends at the turn's deadline.
    const turnSignal = currentTurnSignal();

    const request: ChatRequest = {
      model: resolvedModel,
      messages: this.prepareMessages(history || "", prompt),
      temperature,
      maxTokens: max_tokens,
      flags: modelFlags(resolvedModel),
      signal: signal && turnSignal ? AbortSignal.any([signal, turnSignal]) : (signal ?? turnSignal),
      ...(jsonSchema && {
        structured: {
          schema: jsonSchema as Record<string, unknown>,
          strict: strictSchema,
        },
      }),
    };

    return { bundle, request, organizationId, tier };
  }

  /**
   * Chat completion. Returns the raw string content (callers JSON.parse structured
   * responses). When `stream` is set, returns the async iterable of content chunks.
   */
  async invoke<T = string>(options: ChatOptions): Promise<T> {
    if (options.stream) {
      const { bundle, request, organizationId, tier } = await this.resolveChat(options);
      try {
        const streamResponse = await this.runWithTimeout(60000, request, (req) =>
          bundle.chat.chatStream(req),
        );
        // Meter once the stream is fully consumed.
        streamResponse.completion
          .then((meta) =>
            emitUsage({
              kind: "chat",
              usage: meta.usage,
              model: meta.model,
              provider: meta.provider,
              organizationId,
              tier,
              region: bundle.region,
            }),
          )
          .catch(() => undefined);
        return streamResponse.stream as T;
      } catch (error) {
        throw this.turnDeadlineError() ?? this.wrapError(error, "chat response");
      }
    }

    return (await this.invokeWithMeta<T>(options)).content;
  }

  /**
   * Like `invoke`, but also returns normalized usage + provider/model provenance.
   * Non-streaming only. Every call fires the usage seam.
   */
  async invokeWithMeta<T = string>(options: ChatOptions): Promise<ChatMeta<T>> {
    const { bundle, request, organizationId, tier } = await this.resolveChat(options);
    const { caller } = options;
    const startedAt = Date.now();

    let result: ChatResult;
    let repaired: boolean;
    try {
      const limits = chatLimits(bundle);
      const first = await this.chatWithRetry(bundle.chat, request, limits);
      result = await this.coerceStructured(bundle.chat, request, first, limits.timeoutMs);
      repaired = result !== first;
    } catch (error) {
      logger.warn(
        { err: error, caller, tier, model: request.model, durationMs: Date.now() - startedAt },
        "LLM chat failed",
      );
      if (error instanceof StructuredOutputError) throw error;
      throw this.turnDeadlineError() ?? this.wrapError(error, "chat response");
    }

    emitUsage({
      kind: "chat",
      usage: result.usage,
      model: result.model,
      provider: result.provider,
      organizationId,
      tier,
      region: bundle.region,
    });
    // Info level on purpose: it is the only per-call timing a production log has.
    logger.info(
      {
        caller,
        tier,
        durationMs: Date.now() - startedAt,
        repaired,
        provider: result.provider,
        model: result.model,
        finishReason: result.finishReason,
        promptTokens: result.usage.promptTokens,
        cachedPromptTokens: result.usage.cachedPromptTokens,
        completionTokens: result.usage.completionTokens,
        responseLength: result.content?.length ?? 0,
      },
      "LLM chat completed",
    );

    if (!result.content) {
      throw new Error("No content received from LLM provider");
    }
    return {
      content: result.content as T,
      usage: result.usage,
      model: result.model,
      provider: result.provider,
    };
  }

  /**
   * Guarantee `result.content` is schema-valid JSON when a structured spec was
   * requested. Strict-capable providers (rung 1) are trusted verbatim; others are
   * validated and given exactly one repair round-trip (its tokens summed into the
   * returned usage). Refusals and truncated responses are surfaced as errors.
   */
  private async coerceStructured(
    provider: ChatProvider,
    request: ChatRequest,
    result: ChatResult,
    timeoutMs: number,
  ): Promise<ChatResult> {
    if (!request.structured) return result;
    const name = request.structured.name ?? "structured_response";

    if (result.finishReason === "content_filter") {
      throw new StructuredOutputError(
        "Provider refused or filtered the response",
        result.content,
        name,
      );
    }
    if (result.finishReason === "length") {
      throw new StructuredOutputError(
        "Response truncated before valid JSON (max tokens)",
        result.content,
        name,
      );
    }
    // Strict-capable providers constrain decoding — trust verbatim (preserves the
    // legacy OpenAI path, including the loose json_object mode, with zero validation).
    if (provider.capabilities.strictJsonSchema) return result;

    const schema = request.structured.schema;
    const first = validateJsonString(schema, result.content);
    if (first.valid) return result;

    // One bounded repair round-trip.
    const repairReq: ChatRequest = {
      ...request,
      messages: buildRepairMessages(request.messages, result.content, first.errors),
    };
    const repaired = await this.runWithTimeout(timeoutMs, repairReq, (req) => provider.chat(req));
    const summedUsage = sumUsage(result.usage, repaired.usage);

    const second = validateJsonString(schema, repaired.content);
    if (second.valid) {
      return { ...repaired, usage: summedUsage };
    }
    throw new StructuredOutputError(
      `Structured output failed schema validation after repair: ${second.errors}`,
      repaired.content,
      name,
    );
  }

  async embedding(options: EmbeddingOptions): Promise<number[]> {
    const { text, model = config.openai.models.embedding.model, organizationId } = options;
    const bundle = await llmProviderFactory.forOrganization(organizationId);

    try {
      const embedRequest: EmbeddingRequest = { model, input: text };
      const startedAt = Date.now();
      const result = await this.runWithTimeout(30000, embedRequest, (req) =>
        bundle.embedding.embed(req),
      );

      emitUsage({
        kind: "embedding",
        usage: result.usage,
        model: result.model,
        provider: result.provider,
        organizationId,
        region: bundle.region,
      });
      logger.info(
        {
          durationMs: Date.now() - startedAt,
          provider: result.provider,
          model: result.model,
          promptTokens: result.usage.promptTokens,
        },
        "LLM embedding completed",
      );

      return result.embeddings[0] ?? [];
    } catch (error) {
      throw this.wrapError(error, "embedding", "LLM embedding timeout");
    }
  }

  private async chatWithRetry(
    provider: ChatProvider,
    request: ChatRequest,
    { attempts, timeoutMs, retryTimeouts }: ChatLimits,
  ): Promise<ChatResult> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withSpan(
          "llm chat",
          { "llm.provider": provider.id, "llm.model": request.model, "llm.operation": "chat" },
          () => this.runWithTimeout(timeoutMs, request, (req) => provider.chat(req)),
        );
      } catch (error) {
        const retry =
          attempt < attempts &&
          !request.signal?.aborted &&
          isTransientLlmError(error) &&
          (retryTimeouts || isVendorAnswer(error));
        if (!retry) throw error;
        logger.warn(
          { err: error, attempt, model: request.model },
          "LLM call failed transiently, retrying once",
        );
        await new Promise((resolve) => setTimeout(resolve, CHAT_RETRY_DELAY_MS));
      }
    }
  }

  /** The reason a call failed when the turn it belongs to has passed its deadline. */
  private turnDeadlineError(): Error | undefined {
    const turnSignal = currentTurnSignal();
    return turnSignal?.aborted && turnSignal.reason instanceof Error
      ? turnSignal.reason
      : undefined;
  }

  private wrapError(error: unknown, what: string, timeoutLabel = "LLM provider timeout"): Error {
    if (error instanceof Error && error.message.includes("timeout")) {
      return new Error(`${timeoutLabel}: ${error.message}`);
    }
    return new Error(`Failed to generate ${what}: ${error}`);
  }

  /**
   * Run a provider call with a timeout that actually CANCELS the in-flight request
   * (via AbortSignal) rather than just abandoning the promise. Any caller-supplied
   * signal is combined with the timeout signal. For streaming, `run` resolves once
   * the stream is established, so the timer only bounds establishment, not the
   * lifetime of the stream.
   */
  private async runWithTimeout<TReq extends { signal?: AbortSignal }, TRes>(
    timeoutMs: number,
    request: TReq,
    run: (req: TReq) => Promise<TRes>,
  ): Promise<TRes> {
    const controller = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([request.signal, controller.signal])
      : controller.signal;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      return await run({ ...request, signal });
    } catch (err) {
      if (timedOut) throw new Error(`Operation timeout after ${timeoutMs}ms`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private prepareMessages(history: string | Message[], systemPrompt?: string): ChatMessage[] {
    // A prompt-only call (perception, playbook selection, guardrails) is one user
    // message. Sending it as a system message plus an empty user turn makes some
    // providers (DeepSeek V4, GLM on DigitalOcean) reject the request outright.
    if (systemPrompt && history === "") {
      return [{ role: "user", content: systemPrompt }];
    }

    const messages: ChatMessage[] = [];

    if (systemPrompt) {
      messages.push({ role: "system", content: systemPrompt });
    }

    if (typeof history === "string") {
      messages.push({ role: "user", content: history });
    } else {
      messages.push(...this.serializeMessages(history));
    }

    return messages;
  }

  /**
   * Conversation messages as chat turns. Only what the customer and the agents
   * said keeps its speaker's role. Tool results are data from outside systems:
   * they go in a user turn fenced as <tool_result>, never as something the
   * assistant said. Document messages are skipped: their content (and source
   * URL) reaches the planner once, in the prompt's <knowledge> block. They stay
   * stored in full for the inbox, the link check and the fact check. The active playbook is
   * the business's own instructions, so it is a system turn; the details of its tools come
   * from their publishers, so those go in a user turn.
   */
  private serializeMessages(messages: Array<Message | PromptDataMessage>): ChatMessage[] {
    const turns: ChatMessage[] = [];
    for (const message of messages) {
      switch (message.type) {
        case MessageType.DOCUMENT:
          continue;
        case MessageType.CUSTOMER: {
          // What the vision pass read from the customer's photos and PDFs (D8-11).
          const files = message.attachments?.length
            ? describeAttachmentsForAgent(message.attachments)
            : "";
          const content = files
            ? message.content
              ? `${message.content}\n${files}`
              : files
            : message.content;
          // The customer's words can't open or close a data block; core's own blocks can.
          turns.push({
            role: "user",
            content: "isPromptData" in message ? content : escapeDataTags(content),
          });
          continue;
        }
        case MessageType.SYSTEM:
          turns.push({ role: "system", content: systemNoteForModel(message) });
          continue;
        case MessageType.PLAYBOOK: {
          const { instructions, toolReference } = splitToolReference(message.content);
          turns.push({ role: "system", content: instructions });
          if (toolReference) turns.push({ role: "user", content: toolReference });
          continue;
        }
        case MessageType.TOOL:
          turns.push({ role: "user", content: this.serializeToolMessage(message) });
          continue;
        case MessageType.FORM:
          // Once submitted, the content is what the customer typed.
          turns.push(
            message.metadata?.ui?.status === "SUBMITTED"
              ? { role: "user", content: escapeDataTags(message.content) }
              : { role: "assistant", content: message.content },
          );
          continue;
        default:
          turns.push({ role: "assistant", content: message.content });
      }
    }
    return turns;
  }

  private serializeToolMessage(message: Message): string {
    const toolOutput = message.metadata?.toolOutput;
    if (toolOutput === undefined || toolOutput === null) {
      return renderToolResult({
        toolName: String(message.metadata?.toolName || "unknown"),
        status: String(message.metadata?.toolStatus || "unknown"),
        output: message.content,
      });
    }

    // Extract the actual data from MCP format if present
    let formattedOutput: unknown = toolOutput;
    if (
      typeof toolOutput === "object" &&
      "content" in toolOutput &&
      Array.isArray(toolOutput.content)
    ) {
      const mcpContent = toolOutput.content as Array<{ text?: string; type?: string }>;
      if (mcpContent.length > 0 && mcpContent[0].text) {
        try {
          formattedOutput = JSON.parse(mcpContent[0].text);
        } catch {
          formattedOutput = mcpContent[0].text;
        }
      }
    }

    // Include the arguments that were sent so the planner can see exactly
    // what it submitted — essential for correcting a failed call (e.g. it
    // sent `product_id` when the tool's schema requires `id`).
    return renderToolResult({
      toolName: String(message.metadata?.toolName || "unknown"),
      status: String(message.metadata?.toolStatus || "unknown"),
      input: message.metadata?.toolInput,
      output: formattedOutput,
    });
  }
}
