import { PlaybookRepository } from "../repositories/playbook.repository";
import { PlaybookVersionRepository } from "../repositories/playbook-version.repository";
import { Playbook, PlaybookStatus } from "../database/entities/playbook.entity";
import {
  PlaybookVersion,
  PlaybookVersionStatus,
} from "../database/entities/playbook-version.entity";
import type { PlaybookInstructions } from "../database/entities/playbook.entity";
import type { PlaybookListInput } from "../types/entity-list-inputs";
import type { PaginatedResponse } from "../types/list-input";
import { AppDataSource } from "../database/data-source";
import { analyzeTiptapInstructions } from "../utils/tiptap-formatter";
import { createLogger } from "@server/lib/logger";
import { captureEvent, isTelemetryEnabled } from "@server/lib/telemetry";
import {
  asTiptapDocument,
  instructionsToMarkdown,
  collectMentionReferences,
  type MentionReferences,
} from "./playbook-instructions-text";

export interface VersionComparison {
  active: { id: string; versionNumber: number; status: PlaybookVersionStatus } | null;
  version: { id: string; versionNumber: number; status: PlaybookVersionStatus };
  currentMarkdown: string;
  revisedMarkdown: string;
  references: MentionReferences;
}

const logger = createLogger("playbook-service");

/** Where a playbook was turned on: the setup board, or the playbook pages and API. */
export type PlaybookActivationSource = "setup" | "dashboard";

/** Who turned a playbook on, for the `first_playbook_published` activation event. */
export interface PlaybookActor {
  userId: string;
  source: PlaybookActivationSource;
}

type TiptapInstructionInput = Parameters<typeof analyzeTiptapInstructions>[0];

/** Narrow dynamic jsonb instructions to the Tiptap doc shape the analyzer consumes. */
function toTiptapInstructions(value: unknown): TiptapInstructionInput {
  return asTiptapDocument(value as PlaybookInstructions) as unknown as TiptapInstructionInput;
}

export class PlaybookService {
  private playbookRepository: PlaybookRepository;
  private playbookVersionRepository: PlaybookVersionRepository;

  constructor() {
    this.playbookRepository = new PlaybookRepository();
    this.playbookVersionRepository = new PlaybookVersionRepository();
  }

  async createPlaybook(
    organizationId: string,
    data: {
      title: string;
      trigger: string;
      description?: string;
      instructions?: PlaybookInstructions;
      status?: PlaybookStatus;
    } & Partial<
      Pick<Playbook, "kind" | "required_fields" | "prompt_template" | "approval_categories">
    >,
    actor?: PlaybookActor,
  ): Promise<Playbook> {
    if (data.status === PlaybookStatus.ACTIVE) {
      return this.reportingFirstPublished(organizationId, actor, () =>
        this.createPlaybookRecord(organizationId, data),
      );
    }
    return this.createPlaybookRecord(organizationId, data);
  }

  private async createPlaybookRecord(
    organizationId: string,
    data: Parameters<PlaybookService["createPlaybook"]>[1],
  ): Promise<Playbook> {
    // Store plain-text instructions as a Tiptap document so the editor can show them.
    const playbookData =
      typeof data.instructions === "string"
        ? { ...data, instructions: asTiptapDocument(data.instructions) ?? null }
        : data;

    const playbook = await this.playbookRepository.create({
      ...playbookData,
      organization_id: organizationId,
    });

    // Create initial version (v1) with the playbook's instructions
    const versionStatus =
      playbook.status === PlaybookStatus.ACTIVE
        ? PlaybookVersionStatus.ACTIVE
        : PlaybookVersionStatus.DRAFT;

    const version = await this.playbookVersionRepository.create({
      playbook_id: playbook.id,
      version_number: 1,
      status: versionStatus,
      instructions: playbook.instructions,
      prompt_template: playbook.prompt_template,
      required_fields: playbook.required_fields,
    });

    // Set the version pointer on the playbook
    const pointerUpdate: Partial<Playbook> =
      versionStatus === PlaybookVersionStatus.ACTIVE
        ? { active_version_id: version.id }
        : { draft_version_id: version.id };

    await this.playbookRepository.update(playbook.id, organizationId, pointerUpdate);

    return playbook;
  }

  /**
   * Validate the `[action](pluginId:tool)` references in a playbook's
   * instructions against the organization's actually-available tools.
   *
   * A referenced action that resolves to nothing renders as "Action not found
   * in available tools" in the conversation prompt and silently never lands in
   * enabled_tools — the agent then cannot call it at runtime. Returns one
   * human-readable warning per unresolvable action (empty when all resolve).
   * Uses the same matching rules as the conversation playbook renderer:
   * exact name, bare tool name, and `:toolName` suffix.
   */
  async validateReferencedActions(
    organizationId: string,
    instructions: PlaybookInstructions | null | undefined,
  ): Promise<string[]> {
    const unresolved = await this.findUnresolvedActions(organizationId, instructions);
    const warnings = (unresolved ?? []).map(
      (action) =>
        `Referenced action "${action}" does not match any available tool — the agent will not be able to call it.`,
    );
    if (warnings.length > 0) {
      logger.warn({ organizationId, warnings }, "Playbook references unavailable actions");
    }
    return warnings;
  }

  /**
   * The referenced actions that resolve to no available tool. Returns null when
   * the tool registry cannot be loaded: then we cannot tell valid from invalid,
   * so callers report nothing (no false alarms).
   */
  async findUnresolvedActions(
    organizationId: string,
    instructions: PlaybookInstructions | null | undefined,
  ): Promise<string[] | null> {
    const analysis = analyzeTiptapInstructions(toTiptapInstructions(instructions));
    if (analysis.actions.length === 0) {
      return [];
    }

    let toolNames: string[] = [];
    try {
      const { mcpRegistryService } = await import("./mcp-registry.service");
      const tools = await mcpRegistryService.getToolsForOrg(organizationId);
      toolNames = tools.map((t) => `${t.pluginId}:${t.name}`);
    } catch (error) {
      // Validation must never block a save — without the registry we cannot
      // tell valid from invalid, so report nothing rather than false alarms.
      logger.warn({ err: error, organizationId }, "Could not load tools for action validation");
      return null;
    }

    return analysis.actions.filter((action) => {
      const bareName = action.includes(":") ? action.slice(action.lastIndexOf(":") + 1) : action;
      return !toolNames.some(
        (name) => name === action || name === bareName || name.endsWith(`:${bareName}`),
      );
    });
  }

  async listPlaybooks(
    organizationId: string,
    input: PlaybookListInput,
  ): Promise<PaginatedResponse<Playbook>> {
    return await this.playbookRepository.list(organizationId, input);
  }

  async countPlaybooksByStatus(organizationId: string): Promise<Record<PlaybookStatus, number>> {
    return await this.playbookRepository.countByStatus(organizationId);
  }

  async getPlaybook(organizationId: string, playbookId: string): Promise<Playbook | null> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      return null;
    }
    return playbook;
  }

  async updatePlaybook(
    organizationId: string,
    playbookId: string,
    data: {
      title?: string;
      trigger?: string;
      description?: string;
      instructions?: PlaybookInstructions;
      status?: PlaybookStatus;
      approvalCategories?: string[];
    },
    actor?: PlaybookActor,
  ): Promise<Playbook | null> {
    const { approvalCategories, ...updateData } = data;

    const update = () =>
      this.playbookRepository.update(playbookId, organizationId, {
        ...updateData,
        ...(approvalCategories !== undefined && {
          approval_categories:
            approvalCategories.length > 0 ? [...new Set(approvalCategories)] : null,
        }),
      });

    if (data.status === PlaybookStatus.ACTIVE) {
      return this.reportingFirstPublished(organizationId, actor, update);
    }
    return await update();
  }

  /**
   * Runs a change that turns a playbook on and, when the organization had no active
   * playbook before it, reports `first_playbook_published`. Costs nothing without
   * telemetry: the extra lookup only happens when POSTHOG_KEY is set.
   */
  private async reportingFirstPublished<T>(
    organizationId: string,
    actor: PlaybookActor | undefined,
    activate: () => Promise<T>,
  ): Promise<T> {
    if (!actor || !isTelemetryEnabled()) {
      return await activate();
    }

    let hadActivePlaybook = true;
    try {
      const active = await this.playbookRepository.findByStatus(
        organizationId,
        PlaybookStatus.ACTIVE,
      );
      hadActivePlaybook = active.length > 0;
    } catch (error) {
      logger.warn({ err: error }, "Could not check for active playbooks before publishing");
    }

    const result = await activate();

    // A null result is an update that found no playbook: nothing was turned on.
    if (!hadActivePlaybook && result !== null) {
      captureEvent("first_playbook_published", {
        userId: actor.userId,
        organizationId,
        properties: { activation_source: actor.source },
      });
    }
    return result;
  }

  /**
   * Copy a playbook as a new draft. Copies the latest edits (the draft when there is one)
   * and the approval override, so a copy never asks for less approval than its source.
   */
  async duplicatePlaybook(
    organizationId: string,
    playbookId: string,
    title: string,
  ): Promise<Playbook | null> {
    const source = await this.playbookRepository.findByIdAndOrganization(
      playbookId,
      organizationId,
    );
    if (!source) return null;

    const draft = await this.playbookVersionRepository.findDraftByPlaybookId(playbookId);
    const content = draft ?? source;

    return await this.createPlaybook(organizationId, {
      title,
      trigger: source.trigger,
      description: source.description ?? undefined,
      instructions: content.instructions as PlaybookInstructions,
      status: PlaybookStatus.DRAFT,
      kind: source.kind,
      required_fields: content.required_fields,
      prompt_template: content.prompt_template,
      approval_categories: source.approval_categories,
    });
  }

  async deletePlaybook(organizationId: string, playbookId: string): Promise<boolean> {
    return await this.playbookRepository.delete(playbookId, organizationId);
  }

  async getActivePlaybook(
    kind: string,
    organizationId: string,
    trigger?: string,
  ): Promise<Playbook | null> {
    const playbooks = await this.playbookRepository.findByOrganization(organizationId);

    // First try org-specific playbook
    const playbook = playbooks.find(
      (p) =>
        p.kind === kind &&
        p.status === PlaybookStatus.ACTIVE &&
        (!trigger || p.trigger === trigger),
    );

    if (!playbook) {
      // TODO: Fallback to system playbooks
      // For now, return null
      return null;
    }

    return playbook;
  }

  // --- Version management methods ---

  async getVersions(organizationId: string, playbookId: string): Promise<PlaybookVersion[]> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }
    return await this.playbookVersionRepository.findByPlaybookId(playbookId);
  }

  async getVersion(
    organizationId: string,
    playbookId: string,
    versionId: string,
  ): Promise<PlaybookVersion | null> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }
    const version = await this.playbookVersionRepository.findById(versionId);
    if (!version || version.playbook_id !== playbookId) {
      return null;
    }
    return version;
  }

  /**
   * A version next to the live one, as markdown for InstructionsDiff (D7-6).
   * `versionId` defaults to the draft. The base is always the active version
   * (empty when the playbook was never published).
   */
  async compareWithActive(
    organizationId: string,
    playbookId: string,
    versionId?: string,
  ): Promise<VersionComparison> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }
    const target = versionId
      ? await this.playbookVersionRepository.findById(versionId)
      : await this.playbookVersionRepository.findDraftByPlaybookId(playbookId);
    if (!target || target.playbook_id !== playbookId) {
      throw new Error("Version not found");
    }
    const active = await this.playbookVersionRepository.findActiveByPlaybookId(playbookId);
    const summary = (v: PlaybookVersion) => ({
      id: v.id,
      versionNumber: v.version_number,
      status: v.status,
    });
    return {
      active: active ? summary(active) : null,
      version: summary(target),
      currentMarkdown: instructionsToMarkdown(active?.instructions ?? null),
      revisedMarkdown: instructionsToMarkdown(target.instructions),
      references: collectMentionReferences(active?.instructions ?? null, target.instructions),
    };
  }

  async getDraft(organizationId: string, playbookId: string): Promise<PlaybookVersion | null> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }
    return await this.playbookVersionRepository.findDraftByPlaybookId(playbookId);
  }

  async createDraft(
    organizationId: string,
    playbookId: string,
    userId: string,
  ): Promise<PlaybookVersion> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }

    // Check if a draft already exists
    const existingDraft = await this.playbookVersionRepository.findDraftByPlaybookId(playbookId);
    if (existingDraft) {
      return existingDraft;
    }

    // Create draft from active version's data (or empty if no active version)
    const activeVersion = await this.playbookVersionRepository.findActiveByPlaybookId(playbookId);
    const nextNumber = await this.playbookVersionRepository.getNextVersionNumber(playbookId);

    const draft = await this.playbookVersionRepository.create({
      playbook_id: playbookId,
      version_number: nextNumber,
      status: PlaybookVersionStatus.DRAFT,
      instructions: activeVersion?.instructions ?? playbook.instructions,
      prompt_template: activeVersion?.prompt_template ?? playbook.prompt_template,
      required_fields: activeVersion?.required_fields ?? playbook.required_fields,
      created_by_id: userId,
    });

    await this.playbookRepository.update(playbookId, organizationId, {
      draft_version_id: draft.id,
    } as Partial<Playbook>);

    return draft;
  }

  async saveDraft(
    organizationId: string,
    playbookId: string,
    data: {
      instructions?: PlaybookInstructions;
      promptTemplate?: string;
      requiredFields?: string[];
    },
    userId: string,
  ): Promise<PlaybookVersion> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }

    // Get or create draft
    let draft = await this.playbookVersionRepository.findDraftByPlaybookId(playbookId);
    if (!draft) {
      draft = await this.createDraft(organizationId, playbookId, userId);
    }

    // Update draft with new data
    const updateData: Partial<PlaybookVersion> = {};
    if (data.instructions !== undefined) {
      updateData.instructions =
        typeof data.instructions === "string"
          ? (asTiptapDocument(data.instructions) ?? null)
          : data.instructions;
    }
    if (data.promptTemplate !== undefined) updateData.prompt_template = data.promptTemplate;
    if (data.requiredFields !== undefined) updateData.required_fields = data.requiredFields;

    const updated = await this.playbookVersionRepository.update(draft.id, updateData);
    if (!updated) {
      throw new Error("Failed to update draft");
    }
    return updated;
  }

  async discardDraft(organizationId: string, playbookId: string): Promise<boolean> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }

    const draft = await this.playbookVersionRepository.findDraftByPlaybookId(playbookId);
    if (!draft) {
      return false;
    }

    await this.playbookVersionRepository.deleteDraftByPlaybookId(playbookId);
    await this.playbookRepository.update(playbookId, organizationId, {
      draft_version_id: null,
    } as Partial<Playbook>);

    return true;
  }

  async publishDraft(
    organizationId: string,
    playbookId: string,
    userId: string,
    note?: string,
    source: PlaybookActivationSource = "dashboard",
  ): Promise<PlaybookVersion> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }

    const draft = await this.playbookVersionRepository.findDraftByPlaybookId(playbookId);
    if (!draft) {
      throw new Error("No draft to publish");
    }

    return await this.reportingFirstPublished(organizationId, { userId, source }, () =>
      this.publishDraftVersion(organizationId, playbookId, userId, draft, note),
    );
  }

  private async publishDraftVersion(
    organizationId: string,
    playbookId: string,
    userId: string,
    draft: PlaybookVersion,
    note?: string,
  ): Promise<PlaybookVersion> {
    return await AppDataSource.transaction(async () => {
      // 1. Archive current active version
      await this.playbookVersionRepository.archiveActiveByPlaybookId(playbookId);

      // 2. Create new active version from draft data
      const nextNumber = await this.playbookVersionRepository.getNextVersionNumber(playbookId);
      const newActive = await this.playbookVersionRepository.create({
        playbook_id: playbookId,
        version_number: nextNumber,
        status: PlaybookVersionStatus.ACTIVE,
        instructions: draft.instructions,
        prompt_template: draft.prompt_template,
        required_fields: draft.required_fields,
        publish_note: note || null,
        created_by_id: draft.created_by_id,
        published_by_id: userId,
        published_at: new Date(),
      });

      // 3. Delete the draft
      await this.playbookVersionRepository.deleteDraftByPlaybookId(playbookId);

      // 4. Sync versioned fields to playbook row (materialized view)
      await this.playbookRepository.update(playbookId, organizationId, {
        instructions: draft.instructions,
        prompt_template: draft.prompt_template,
        required_fields: draft.required_fields,
        active_version_id: newActive.id,
        draft_version_id: null,
        status: PlaybookStatus.ACTIVE,
      } as Partial<Playbook>);

      return newActive;
    });
  }

  async rollbackToVersion(
    organizationId: string,
    playbookId: string,
    versionId: string,
    userId: string,
    reason?: string,
  ): Promise<PlaybookVersion> {
    const playbook = await this.playbookRepository.findById(playbookId);
    if (!playbook || playbook.organization_id !== organizationId) {
      throw new Error("Playbook not found");
    }

    const targetVersion = await this.playbookVersionRepository.findById(versionId);
    if (!targetVersion || targetVersion.playbook_id !== playbookId) {
      throw new Error("Version not found");
    }

    return await AppDataSource.transaction(async () => {
      // 1. Archive current active version
      await this.playbookVersionRepository.archiveActiveByPlaybookId(playbookId);

      // 2. Delete existing draft (rollback invalidates it)
      await this.playbookVersionRepository.deleteDraftByPlaybookId(playbookId);

      // 3. Create new active version cloned from target
      const nextNumber = await this.playbookVersionRepository.getNextVersionNumber(playbookId);
      const newActive = await this.playbookVersionRepository.create({
        playbook_id: playbookId,
        version_number: nextNumber,
        status: PlaybookVersionStatus.ACTIVE,
        instructions: targetVersion.instructions,
        prompt_template: targetVersion.prompt_template,
        required_fields: targetVersion.required_fields,
        publish_note: reason || `Rolled back to version ${targetVersion.version_number}`,
        created_by_id: userId,
        published_by_id: userId,
        published_at: new Date(),
      });

      // 4. Sync versioned fields to playbook row
      await this.playbookRepository.update(playbookId, organizationId, {
        instructions: targetVersion.instructions,
        prompt_template: targetVersion.prompt_template,
        required_fields: targetVersion.required_fields,
        active_version_id: newActive.id,
        draft_version_id: null,
        status: PlaybookStatus.ACTIVE,
      } as Partial<Playbook>);

      return newActive;
    });
  }
}
