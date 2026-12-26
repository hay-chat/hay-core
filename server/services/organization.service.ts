import { AppDataSource } from "@server/database/data-source";
import { Organization } from "@server/entities/organization.entity";
import type { DeepPartial, QueryDeepPartialEntity } from "typeorm";
import type { OrganizationSettings } from "@server/types/organization-settings.types";
import { StorageService } from "./storage.service";
import { vectorStoreService } from "./vector-store.service";
import { createLogger } from "@server/lib/logger";
import { AuditLog } from "@server/entities/audit-log.entity";
import { queueOrganizationUploadsForPurge } from "./storage-purge.service";
import { recordErasure } from "./erasure-ledger";
import { withLongStatementTimeout } from "@server/database/session-limits";

const logger = createLogger("organization-service");

class OrganizationService {
  private repository = AppDataSource.getRepository(Organization);
  private storageService = new StorageService();

  async findOne(id: string): Promise<Organization | null> {
    return this.repository.findOne({
      where: { id },
      relations: { logoUpload: true },
    });
  }

  async findOneWithUrls(id: string): Promise<(Organization & { logoUrl?: string }) | null> {
    const org = await this.findOne(id);
    if (!org) return null;

    const result: Organization & { logoUrl?: string } = org;

    if (org.logoUpload) {
      result.logoUrl = this.storageService.getUrl(org.logoUpload);
    }

    return result;
  }

  async findBySlug(slug: string): Promise<Organization | null> {
    return this.repository.findOne({ where: { slug } });
  }

  /**
   * Generate a unique slug from organization name
   * If slug already exists, append a random 3-character suffix
   */
  async generateUniqueSlug(name: string): Promise<string> {
    // Base slug generation
    const baseSlug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)+/g, "");

    // Check if base slug is available
    const existingOrg = await this.findBySlug(baseSlug);
    if (!existingOrg) {
      return baseSlug;
    }

    // Generate random suffix and retry
    const generateRandomSuffix = () => {
      const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
      let suffix = "";
      for (let i = 0; i < 3; i++) {
        suffix += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      return suffix;
    };

    // Try up to 10 times to find a unique slug
    for (let attempt = 0; attempt < 10; attempt++) {
      const suffix = generateRandomSuffix();
      const uniqueSlug = `${baseSlug}-${suffix}`;
      const conflictingOrg = await this.findBySlug(uniqueSlug);
      if (!conflictingOrg) {
        return uniqueSlug;
      }
    }

    // Fallback to timestamp-based suffix if all random attempts fail
    return `${baseSlug}-${Date.now().toString(36)}`;
  }

  async create(data: DeepPartial<Organization>): Promise<Organization> {
    const organization = this.repository.create(data);
    return this.repository.save(organization);
  }

  async update(id: string, data: DeepPartial<Organization>): Promise<Organization> {
    await this.repository.update(id, data as QueryDeepPartialEntity<Organization>);
    const updated = await this.findOne(id);
    if (!updated) {
      throw new Error("Organization not found after update");
    }
    return updated;
  }

  /**
   * Set top-level settings keys in the database, leaving the other keys as they
   * are. Settings are never written back as a whole object, so a write cannot
   * undo a change made since the caller read them.
   */
  async patchSettings(id: string, patch: DeepPartial<OrganizationSettings>): Promise<void> {
    await this.repository.query(
      `UPDATE organizations
          SET settings = COALESCE(settings, '{}'::jsonb) || $2::jsonb, updated_at = now()
        WHERE id = $1`,
      [id, JSON.stringify(patch)],
    );
  }

  /**
   * Delete an organization and every piece of data that belongs to it.
   * Shared by the owner-facing `organizations.delete` procedure and the
   * operator-facing `internal.organizations.delete`.
   *
   * The `organization.delete` audit row is written in the same transaction;
   * the organization FK on audit_logs is SET NULL, so it (and the rest of the
   * org's audit trail) survives, attributable via `originalOrganizationId`.
   *
   * Large organizations: embeddings are the bulk of one (tens of thousands of
   * vector rows). Deleting them in one statement inside the transaction ran
   * past the connection's statement timeout and the whole deletion was
   * cancelled. They are deleted first, in short batches, each its own
   * statement; the transaction then only removes what was added meanwhile.
   * Embeddings are derived data (from the org's documents, messages and
   * products), so the one cost of a transaction that still fails afterwards is
   * an organization left without its search index until the delete is retried.
   * The transaction itself runs with the long-job statement limit, because the
   * cascade from `organizations` still reaches every conversation, message and
   * document the organization has.
   */
  async deleteWithData(
    organization: Organization,
    actor: { userId?: string; source: "owner" | "operator" },
  ): Promise<void> {
    const orgId = organization.id;

    const { productVectorStoreService } =
      await import("@server/services/product-vector-store.service");
    const embeddings = await vectorStoreService.deleteByOrganizationIdInBatches(orgId);
    const productEmbeddings =
      await productVectorStoreService.deleteByOrganizationIdInBatches(orgId);
    if (embeddings + productEmbeddings > 0) {
      logger.info({ orgId, embeddings, productEmbeddings }, "Deleted organization embeddings");
    }

    // Use transaction to ensure all related data is deleted
    await withLongStatementTimeout(async (manager) => {
      await manager.getRepository(AuditLog).save(
        AuditLog.createLog({
          userId: actor.userId,
          organizationId: orgId,
          action: "organization.delete",
          resource: "organization",
          metadata: { source: actor.source },
          status: "success",
        }),
      );

      // Every stored file goes in the same transaction as the rows that name it.
      await queueOrganizationUploadsForPurge(manager, orgId);
      // Requests survive as the record that they were answered.
      await manager.query(
        `UPDATE privacy_requests SET original_organization_id = organization_id
         WHERE organization_id = $1`,
        [orgId],
      );

      await recordErasure(manager, {
        subjectType: "organization",
        subjectId: orgId,
        organizationId: orgId,
      });

      // Delete organization logo from storage if exists
      if (organization.logoUploadId) {
        try {
          await this.storageService.delete(organization.logoUploadId);
        } catch (error) {
          logger.error({ err: error, orgId }, "Failed to delete organization logo");
          // Continue with deletion even if logo deletion fails
        }
      }

      // Embeddings written since the batched delete above, within the transaction.
      await vectorStoreService.deleteByOrganizationId(orgId, manager);

      // Product embeddings live in a separate table (product_embeddings) and
      // are NOT FK-cascaded onto organizations through the entity layer, so
      // delete them explicitly here in the same transaction.
      await productVectorStoreService.deleteByOrganizationId(orgId, manager);

      // Delete organization - CASCADE will handle most related entities:
      // - Agents (onDelete: CASCADE)
      // - Conversations (onDelete: CASCADE) -> Messages (onDelete: CASCADE)
      // - Documents (onDelete: CASCADE) -> Embeddings (onDelete: CASCADE)
      // - Customers (onDelete: CASCADE)
      // - Playbooks (onDelete: CASCADE)
      // - Sources (onDelete: CASCADE)
      // - WebchatSettings (onDelete: CASCADE)
      // - UserOrganizations (onDelete: CASCADE)
      // - OrganizationInvitations (onDelete: CASCADE)
      // - ApiKeys (onDelete: CASCADE)
      // - Jobs (onDelete: CASCADE)
      // - Uploads (onDelete: CASCADE)
      // - PluginInstances (onDelete: CASCADE)
      // - ScheduledJobs (onDelete: CASCADE)
      // - AuditLogs (onDelete: SET NULL, kept)
      // - PrivacyRequests (onDelete: SET NULL, kept)
      // - Products / ProductVariants (onDelete: CASCADE; product_embeddings
      //   handled above because it's a raw-SQL table without an entity FK)
      await manager.getRepository(Organization).delete({ id: orgId });
    });

    logger.info({ orgName: organization.name, orgId }, "Organization deleted");
  }

  async list(options?: {
    limit?: number;
    offset?: number;
    isActive?: boolean;
  }): Promise<[Organization[], number]> {
    const query = this.repository.createQueryBuilder("organization");

    if (options?.isActive !== undefined) {
      query.andWhere("organization.isActive = :isActive", {
        isActive: options.isActive,
      });
    }

    if (options?.limit) {
      query.limit(options.limit);
    }

    if (options?.offset) {
      query.offset(options.offset);
    }

    return query.getManyAndCount();
  }
}

export const organizationService = new OrganizationService();
