import { v4 as uuidv4 } from "uuid";
import { rabbitmqService } from "./rabbitmq.service";
import { createLogger } from "@server/lib/logger";

const logger = createLogger("orchestrator-queue");

/**
 * Queue names for orchestrator processing
 */
export const ORCHESTRATOR_QUEUES = {
  PROCESS: "orchestrator.process",
  RETRY: "orchestrator.process.retry",
  DEAD: "orchestrator.process.dead",
} as const;

export const MAX_RETRY_ATTEMPTS = 3;

export type OrchestratorTrigger =
  | "customer_message"
  | "ai_return"
  | "recovery"
  | "inactivity"
  | "creation"
  | "sweep"
  // A person approved or rejected a held action (D4-5): one follow-up AI turn.
  | "approval_decided"
  // One simulated conversation of an offline run (D7-7), answered once.
  | "simulation"
  // The shopper submitted an in-conversation form; the AI turn resumes with its answers.
  | "form_submission";

export interface OrchestratorMessage {
  messageId: string;
  conversationId: string;
  organizationId: string;
  trigger: OrchestratorTrigger;
  timestamp: string;
  attempt: number;
}

export interface OrchestratorDeadLetterMessage extends OrchestratorMessage {
  failedAt: string;
  error: string;
}

/**
 * Orchestrator Queue Service
 * Thin wrapper for orchestrator queue operations.
 * Single place to change queue logic without touching entities or routes.
 */
class OrchestratorQueueService {
  /**
   * Declare all orchestrator queues. Called once at startup.
   */
  async declareQueues(): Promise<void> {
    if (!rabbitmqService.isConnected()) {
      logger.debug("RabbitMQ not connected, skipping queue declaration");
      return;
    }

    // Dead-letter queue (no further routing)
    await rabbitmqService.assertQueue(ORCHESTRATOR_QUEUES.DEAD, {
      durable: true,
    });

    // Retry queue — messages here get dead-lettered back to the main queue after TTL
    await rabbitmqService.assertQueue(ORCHESTRATOR_QUEUES.RETRY, {
      durable: true,
      deadLetterExchange: "",
      deadLetterRoutingKey: ORCHESTRATOR_QUEUES.PROCESS,
      messageTtl: 10000, // 10s retry delay
    });

    // Main processing queue — any unhandled consumer nacks route to dead queue.
    // Retries are explicit and bounded in the worker.
    await rabbitmqService.assertQueue(ORCHESTRATOR_QUEUES.PROCESS, {
      durable: true,
      deadLetterExchange: "",
      deadLetterRoutingKey: ORCHESTRATOR_QUEUES.DEAD,
    });

    logger.debug("All orchestrator queues declared");
  }

  /**
   * Enqueue a conversation for processing.
   * If RabbitMQ is unavailable, logs a warning — the sweep job will catch it.
   */
  async enqueue(
    conversationId: string,
    organizationId: string,
    trigger: OrchestratorTrigger,
  ): Promise<boolean> {
    if (!rabbitmqService.isConnected()) {
      logger.debug(
        { conversationId, trigger },
        `RabbitMQ unavailable, skipping enqueue (sweep will catch it)`,
      );
      return false;
    }

    const message: OrchestratorMessage = {
      messageId: uuidv4(),
      conversationId,
      organizationId,
      trigger,
      timestamp: new Date().toISOString(),
      attempt: 1,
    };

    const sent = await rabbitmqService.publish(ORCHESTRATOR_QUEUES.PROCESS, message);

    logger.debug({ conversationId, trigger, sent }, `Enqueued conversation for processing`);

    return sent;
  }

  async enqueueRetry(message: OrchestratorMessage): Promise<boolean> {
    if (!rabbitmqService.isConnected()) {
      return false;
    }

    const retryMessage: OrchestratorMessage = {
      ...message,
      attempt: message.attempt + 1,
      timestamp: new Date().toISOString(),
    };

    return rabbitmqService.publish(ORCHESTRATOR_QUEUES.RETRY, retryMessage);
  }

  /**
   * Put a message back for later without counting an attempt: it returns to the
   * main queue after the retry delay. For a message that could not start yet.
   */
  async enqueueDeferred(message: OrchestratorMessage): Promise<boolean> {
    if (!rabbitmqService.isConnected()) {
      return false;
    }

    return rabbitmqService.publish(ORCHESTRATOR_QUEUES.RETRY, message);
  }

  async enqueueDead(message: OrchestratorMessage, error: string): Promise<boolean> {
    if (!rabbitmqService.isConnected()) {
      return false;
    }

    const deadLetterMessage: OrchestratorDeadLetterMessage = {
      ...message,
      failedAt: new Date().toISOString(),
      error,
    };

    return rabbitmqService.publish(ORCHESTRATOR_QUEUES.DEAD, deadLetterMessage);
  }
}

export const orchestratorQueueService = new OrchestratorQueueService();
