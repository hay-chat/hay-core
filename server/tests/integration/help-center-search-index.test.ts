/**
 * The help center search and its trigram indexes, against real Postgres: the
 * statement has to keep using the indexes, which only works while the index
 * expressions and the statement's expressions are the same.
 */
import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { AppDataSource } from "../../database/data-source";
import {
  SEARCH_CONTENT_LENGTH,
  SEARCH_SQL,
  likePattern,
  searchArticles,
} from "../../services/help-center/public-content";

const ORG_ID = "4c000000-0000-4000-8000-0000000005e1";
const OTHER_ORG_ID = "4c000000-0000-4000-8000-0000000005e2";
const HELP_CENTER_ID = "4c000000-0000-4000-8000-0000000005c1";
const COLLECTION_ID = "4c000000-0000-4000-8000-0000000005c2";
const ARTICLES = 400;
const scope = { id: HELP_CENTER_ID, organizationId: ORG_ID };

const TITLE_INDEX = "idx_documents_public_title_trgm";
const CONTENT_INDEX = "idx_documents_public_content_trgm";

async function cleanup(): Promise<void> {
  const organizations = [ORG_ID, OTHER_ORG_ID];
  for (const table of ["help_centers", "help_center_released_subdomains", "documents"]) {
    await AppDataSource.query(`DELETE FROM ${table} WHERE organization_id = ANY($1::uuid[])`, [
      organizations,
    ]);
  }
  await AppDataSource.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [
    organizations,
  ]);
}

/** What the search statement matches on, per index that serves it. */
const VISIBLE = `d.status = 'published' AND d.visibility = 'public'`;
const MATCHES = {
  [TITLE_INDEX]: `d.title ILIKE $3 ESCAPE '\\'`,
  [CONTENT_INDEX]: `left(d.content, ${SEARCH_CONTENT_LENGTH}) ILIKE $3 ESCAPE '\\'`,
};

/**
 * The plan for one of the search's conditions on its own. On a table this small
 * Postgres would rather read every row, and with the organization given either
 * index can list its rows; with both ruled out, the pattern can only be an
 * index condition if the index really fits it.
 */
async function planFor(condition: string, query: string): Promise<string> {
  const rows: Array<{ "QUERY PLAN": string }> = await AppDataSource.transaction(async (manager) => {
    await manager.query(`SET LOCAL enable_seqscan = off`);
    return manager.query(
      `EXPLAIN SELECT d.id FROM documents d WHERE ${VISIBLE} AND ${condition.replace("$3", "$1")}`,
      [likePattern(query)],
    );
  });
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

describe("help center search index", () => {
  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    await cleanup();
    await AppDataSource.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Search', 'hc-search-a'), ($2, 'Other', 'hc-search-b')`,
      [ORG_ID, OTHER_ORG_ID],
    );
    await AppDataSource.query(
      `INSERT INTO help_centers (id, organization_id, name, subdomain, custom_domain_target, is_published)
       VALUES ($1, $2, 'Search', 'hc-search-index-test', 'hc-search-index-test-target', true)`,
      [HELP_CENTER_ID, ORG_ID],
    );
    await AppDataSource.query(
      `INSERT INTO help_center_collections (id, organization_id, help_center_id, title)
       VALUES ($1, $2, $3, 'All')`,
      [COLLECTION_ID, ORG_ID, HELP_CENTER_ID],
    );
    // Articles of ordinary size with varied text. Number 7 has a word of its own after
    // the part of the text the search reads; number 9 has one within it.
    await AppDataSource.query(
      `INSERT INTO documents (organization_id, title, content, status, visibility)
       SELECT $1, 'Article ' || n,
              (SELECT string_agg(md5(n::text || ':' || w), ' ') FROM generate_series(1, 60) w)
                || CASE n WHEN 9 THEN ' quokkaberry' ELSE '' END
                || CASE n WHEN 7 THEN repeat(' filler', $3::int / 7 + 1) || ' wombatfruit' ELSE '' END,
              'published', 'public'
         FROM generate_series(1, $2::int) n`,
      [ORG_ID, ARTICLES, SEARCH_CONTENT_LENGTH],
    );
    await AppDataSource.query(
      `INSERT INTO help_center_articles (organization_id, collection_id, document_id, position)
       SELECT organization_id, $2, id, 0 FROM documents WHERE organization_id = $1`,
      [ORG_ID, COLLECTION_ID],
    );
    // The same words in another organization's public document: never a result here.
    await AppDataSource.query(
      `INSERT INTO documents (organization_id, title, content, status, visibility)
       VALUES ($1, 'Quokkaberry elsewhere', 'quokkaberry wombatfruit', 'published', 'public')`,
      [OTHER_ORG_ID],
    );
    await AppDataSource.query(`ANALYZE documents`);
  });

  afterAll(async () => {
    await cleanup();
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
  });

  it("indexes the same expressions the search matches on", async () => {
    const rows: Array<{ indexname: string; indexdef: string }> = await AppDataSource.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE indexname = ANY($1) ORDER BY indexname`,
      [[TITLE_INDEX, CONTENT_INDEX]],
    );
    const definition = Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]));
    expect(definition[CONTENT_INDEX]).toContain(
      `"left"(content, ${SEARCH_CONTENT_LENGTH}) gin_trgm_ops`,
    );
    expect(definition[TITLE_INDEX]).toContain("title gin_trgm_ops");
    for (const name of [TITLE_INDEX, CONTENT_INDEX]) {
      expect(definition[name]).toContain("USING gin (organization_id,");
      expect(definition[name]).toContain("'published'");
      expect(definition[name]).toContain("'public'");
    }
  });

  it("can look each of its conditions up in an index", async () => {
    expect(SEARCH_SQL).toContain(VISIBLE);
    for (const [index, condition] of Object.entries(MATCHES)) {
      expect(SEARCH_SQL).toContain(condition);
      for (const query of ["quokkaberry", "QUOKKA", "no such words", "100%"]) {
        const plan = await planFor(condition, query);
        // The pattern itself is the index condition ("~~*" is ILIKE), not a filter on rows
        // the index merely listed.
        expect(plan).toMatch(
          new RegExp(`Bitmap Index Scan on ${index}[^\\n]*\\n\\s*Index Cond: [^\\n]*~~\\*`),
        );
        expect(plan).not.toContain("Seq Scan");
      }
    }
  });

  it("finds the same articles through the index as by reading them", async () => {
    expect((await searchArticles(scope, "quokkaberry")).map((row) => row.title)).toEqual([
      "Article 9",
    ]);
    expect((await searchArticles(scope, "QuokkaBerry")).map((row) => row.title)).toEqual([
      "Article 9",
    ]);
    expect((await searchArticles(scope, "article 40")).map((row) => row.title)).toEqual([
      "Article 40",
      "Article 400",
    ]);
    // Past the part of an article the search reads.
    expect(await searchArticles(scope, "wombatfruit")).toEqual([]);
    // Too short for the index: every article has a "c" in its title.
    expect(await searchArticles(scope, "c")).toHaveLength(20);
  });
});
