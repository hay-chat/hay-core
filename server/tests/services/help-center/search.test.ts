/**
 * The limits on help center search, with the database mocked.
 */
import { describe, it, expect, jest, afterEach } from "@jest/globals";
import { AppDataSource } from "../../../database/data-source";
import { SearchBusyError, searchArticles } from "../../../services/help-center/public-content";

const scope = (id: string) => ({ id, organizationId: "org" });

/** Runs each transaction against a manager whose select is `select`. */
function mockDatabase(select: () => Promise<unknown[]>) {
  const statements: string[] = [];
  const query = async (sql: string) => {
    statements.push(sql);
    return sql.startsWith("SET") ? [] : select();
  };
  jest
    .spyOn(AppDataSource, "transaction")
    .mockImplementation(((run: (manager: { query: typeof query }) => unknown) =>
      run({ query })) as never);
  return statements;
}

describe("help center search limits", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("limits how many searches of one help center run at once", async () => {
    let finish: (rows: unknown[]) => void = () => undefined;
    const pending = new Promise<unknown[]>((resolve) => (finish = resolve));
    mockDatabase(() => pending);

    const running = [1, 2, 3].map(() => searchArticles(scope("a"), "term"));
    const other = searchArticles(scope("b"), "term");
    await expect(searchArticles(scope("a"), "term")).rejects.toBeInstanceOf(SearchBusyError);
    finish([]);
    await expect(Promise.all(running)).resolves.toEqual([[], [], []]);
    await expect(other).resolves.toEqual([]);
    await expect(searchArticles(scope("a"), "term")).resolves.toEqual([]);
  });

  it("bounds the time and the text a search reads", async () => {
    const statements = mockDatabase(async () => []);
    await searchArticles(scope("a"), "term");
    expect(statements[0]).toBe("SET LOCAL statement_timeout = 3000");
    expect(statements[1]).toContain("left(d.content, 200000) ILIKE");
  });

  it("finds nothing when the search runs out of time, and frees the help center", async () => {
    mockDatabase(() => Promise.reject(Object.assign(new Error("cancelled"), { code: "57014" })));
    await expect(searchArticles(scope("a"), "term")).resolves.toEqual([]);
    await expect(searchArticles(scope("a"), "term")).resolves.toEqual([]);
  });

  it("passes other database errors on", async () => {
    mockDatabase(() => Promise.reject(new Error("connection lost")));
    await expect(searchArticles(scope("a"), "term")).rejects.toThrow("connection lost");
  });
});
