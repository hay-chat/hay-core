/**
 * Deleting an organization with tens of thousands of embeddings used to run every DELETE in one
 * transaction under the connection's statement timeout, and Postgres cancelled it ("canceling
 * statement due to statement timeout"). Here the timeout is set low (1.5 s) and the organization
 * still has to go, with its audit row and erasure ledger entry.
 */
// Must run before the data source is loaded: it reads the limit when it connects.
process.env.DB_STATEMENT_TIMEOUT_MS = "1500";

import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { v4 as uuidv4 } from "uuid";
import type { DataSource } from "typeorm";
import type { Organization } from "@server/entities/organization.entity";

const ORG_ID = uuidv4();
const OTHER_ORG_ID = uuidv4();
const DOCUMENTS = 400;
const EMBEDDINGS = 20_000;
const OTHER_EMBEDDINGS = 20_000;

let db: DataSource;

const count = async (sql: string, params: unknown[]) =>
  Number((await db.query(sql, params))[0].count);

/** Seed with the long-job limit so seeding itself is not cut short by the 1.5 s test limit. */
const seed = (sql: string, params: unknown[]) =>
  db.transaction(async (manager) => {
    await manager.query(`SET LOCAL statement_timeout = 0`);
    await manager.query(sql, params);
  });

describe("deleting a large organization", () => {
  beforeAll(async () => {
    ({ AppDataSource: db } = await import("@server/database/data-source"));
    if (!db.isInitialized) await db.initialize();
    expect((await db.query(`SHOW statement_timeout`))[0].statement_timeout).toBe("1500ms");

    for (const [id, name] of [
      [ORG_ID, "Large org"],
      [OTHER_ORG_ID, "Neighbour org"],
    ]) {
      await db.query(`INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)`, [
        id,
        name,
        `large-${id}`,
      ]);
    }
    await seed(
      `INSERT INTO documents (organization_id, title, content)
       SELECT $1, 'Doc ' || i, repeat('content ', 200) FROM generate_series(1, $2) i`,
      [ORG_ID, DOCUMENTS],
    );
    // Real-sized vectors (1536 dims), spread over the documents like a website import.
    await seed(
      `INSERT INTO embeddings (organization_id, document_id, page_content, metadata, embedding)
       SELECT $1, d.id, repeat('chunk ', 150), '{}'::jsonb,
              array_fill(random()::real, ARRAY[1536])::vector
       FROM generate_series(1, $2) i
       JOIN LATERAL (
         SELECT id FROM documents WHERE organization_id = $1 OFFSET (i % $3) LIMIT 1
       ) d ON true`,
      [ORG_ID, EMBEDDINGS, DOCUMENTS],
    );
    // Another tenant's rows: the delete must leave them and must not scan them per document.
    await seed(
      `INSERT INTO embeddings (organization_id, page_content, metadata, embedding)
       SELECT $1, 'other', '{}'::jsonb, array_fill(0.5::real, ARRAY[1536])::vector
       FROM generate_series(1, $2)`,
      [OTHER_ORG_ID, OTHER_EMBEDDINGS],
    );
    await db.query(`ANALYZE embeddings`);
  }, 300_000);

  afterAll(async () => {
    await seed(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_ID, OTHER_ORG_ID]]);
    await db.destroy();
  });

  it("deletes the organization and all its embeddings under a low statement timeout", async () => {
    const { organizationService } = await import("@server/services/organization.service");
    expect(
      await count(`SELECT count(*) FROM embeddings WHERE organization_id = $1`, [ORG_ID]),
    ).toBe(EMBEDDINGS);

    await organizationService.deleteWithData({ id: ORG_ID, name: "Large org" } as Organization, {
      source: "operator",
    });

    expect(await count(`SELECT count(*) FROM organizations WHERE id = $1`, [ORG_ID])).toBe(0);
    expect(
      await count(`SELECT count(*) FROM embeddings WHERE organization_id = $1`, [ORG_ID]),
    ).toBe(0);
    expect(await count(`SELECT count(*) FROM documents WHERE organization_id = $1`, [ORG_ID])).toBe(
      0,
    );
    expect(
      await count(`SELECT count(*) FROM embeddings WHERE organization_id = $1`, [OTHER_ORG_ID]),
    ).toBe(OTHER_EMBEDDINGS);

    // Same audit + erasure semantics as before.
    expect(
      await count(
        `SELECT count(*) FROM audit_logs
         WHERE original_organization_id = $1 AND action = 'organization.delete'`,
        [ORG_ID],
      ),
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*) FROM erasure_ledger
         WHERE subject_type = 'organization' AND subject_id = $1`,
        [ORG_ID],
      ),
    ).toBe(1);
  }, 300_000);
});
