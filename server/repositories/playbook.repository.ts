import { Repository } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm";
import { Playbook, PlaybookStatus } from "../database/entities/playbook.entity";
import { AppDataSource } from "../database/data-source";
import type { PlaybookListInput } from "../types/entity-list-inputs";
import { calculateOffset, createPaginatedResponse } from "../types/list-input";
import type { PaginatedResponse } from "../types/list-input";
import { escapeLike } from "../lib/sql-like";

export class PlaybookRepository {
  private repository!: Repository<Playbook>;

  constructor() {
    // Lazy initialization
  }

  private getRepository(): Repository<Playbook> {
    if (!this.repository) {
      if (!AppDataSource?.isInitialized) {
        throw new Error(`Database not initialized. Cannot access Playbook repository.`);
      }
      this.repository = AppDataSource.getRepository(Playbook);
    }
    return this.repository;
  }

  async create(data: Partial<Playbook>): Promise<Playbook> {
    const playbook = this.getRepository().create(data);
    return await this.getRepository().save(playbook);
  }

  /**
   * @deprecated Use findByIdAndOrganization instead to ensure proper organization scoping
   */
  async findById(id: string): Promise<Playbook | null> {
    return await this.getRepository().findOne({
      where: { id },
    });
  }

  /**
   * Find playbook by ID and organizationId - ensures proper organization scoping
   */
  async findByIdAndOrganization(id: string, organizationId: string): Promise<Playbook | null> {
    return await this.getRepository().findOne({
      where: { id, organization_id: organizationId },
    });
  }

  async findByOrganization(organizationId: string): Promise<Playbook[]> {
    return await this.getRepository().find({
      where: { organization_id: organizationId },
      order: { created_at: "DESC" },
    });
  }

  async findByStatus(organizationId: string, status: PlaybookStatus): Promise<Playbook[]> {
    return await this.getRepository().find({
      where: { organization_id: organizationId, status },
      order: { created_at: "DESC" },
    });
  }

  /**
   * One page of an organization's playbooks. The column names come from the
   * enums in playbookListInputSchema, so they are safe to put in the SQL.
   */
  async list(
    organizationId: string,
    input: PlaybookListInput,
  ): Promise<PaginatedResponse<Playbook>> {
    const { pagination, sorting, search, filters, dateRange } = input;
    const query = this.getRepository()
      .createQueryBuilder("playbook")
      .where("playbook.organization_id = :organizationId", { organizationId });

    if (filters?.status) {
      query.andWhere("playbook.status = :status", { status: filters.status });
    }

    const searchText = search?.query?.trim();
    if (search && searchText) {
      const conditions = search.searchFields.map((field) => `playbook.${field} ILIKE :search`);
      query.andWhere(`(${conditions.join(" OR ")})`, { search: `%${escapeLike(searchText)}%` });
    }

    if (dateRange?.from) {
      query.andWhere("playbook.created_at >= :from", { from: new Date(dateRange.from) });
    }
    if (dateRange?.to) {
      query.andWhere("playbook.created_at <= :to", { to: new Date(dateRange.to) });
    }

    const direction = sorting.orderDirection === "asc" ? "ASC" : "DESC";
    const [items, total] = await query
      .orderBy(`playbook.${sorting.orderBy}`, direction)
      // Ties (same status, same title) need a fixed order, or rows repeat across pages.
      .addOrderBy("playbook.id", "ASC")
      .skip(calculateOffset(pagination.page, pagination.limit))
      .take(pagination.limit)
      .getManyAndCount();

    return createPaginatedResponse(items, pagination.page, pagination.limit, total);
  }

  /** How many playbooks the organization has in each status. */
  async countByStatus(organizationId: string): Promise<Record<PlaybookStatus, number>> {
    const rows = await this.getRepository()
      .createQueryBuilder("playbook")
      .select("playbook.status", "status")
      .addSelect("COUNT(*)", "count")
      .where("playbook.organization_id = :organizationId", { organizationId })
      .groupBy("playbook.status")
      .getRawMany<{ status: PlaybookStatus; count: string }>();

    const counts = {
      [PlaybookStatus.DRAFT]: 0,
      [PlaybookStatus.ACTIVE]: 0,
      [PlaybookStatus.ARCHIVED]: 0,
    };
    for (const row of rows) counts[row.status] = Number(row.count);
    return counts;
  }

  async update(
    id: string,
    organizationId: string,
    data: Partial<Playbook>,
  ): Promise<Playbook | null> {
    const playbook = await this.findById(id);
    if (!playbook || playbook.organization_id !== organizationId) {
      return null;
    }

    // Note: Messages are created when a playbook is assigned to a conversation,
    // not when the playbook itself is updated. See conversation.entity.ts updatePlaybook method.

    if (Object.keys(data).length > 0) {
      await this.getRepository().update(
        { id, organization_id: organizationId },
        data as QueryDeepPartialEntity<Playbook>,
      );
    }

    return await this.findById(id);
  }

  async delete(id: string, organizationId: string): Promise<boolean> {
    const result = await this.getRepository().delete({
      id,
      organization_id: organizationId,
    });

    return result.affected !== 0;
  }
}

export const playbookRepository = new PlaybookRepository();
