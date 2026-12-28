/**
 * Customers only see, and file issues in, the Jira projects the merchant listed
 * in `customerProjects`. The team (staff) sees everything.
 */
import { createRequire } from "node:module";
import { describe, it, expect, vi, beforeEach } from "vitest";
import plugin from "../index.js";
import { JiraClient, type JiraIssue } from "../jira-client.js";
import { resetIssueCap, MAX_PER_PROCESS } from "../issue-cap.js";

const { CUSTOMER_META_KEY } = createRequire(import.meta.url)("@hay/plugin-sdk/identity");

const ANONYMOUS = { [CUSTOMER_META_KEY]: { trust: "none" } };
const STAFF = { [CUSTOMER_META_KEY]: { trust: "staff" } };

const silent = { info() {}, warn() {}, error() {}, debug() {} };

async function startedServer(customerProjects?: string) {
  const values: Record<string, string | undefined> = {
    siteUrl: "https://team.atlassian.net",
    email: "a@x.com",
    apiToken: "t",
    customerProjects,
  };
  let initializer: any;
  const definition = plugin({ logger: silent } as any);
  await definition.onStart!({
    org: { id: "org" },
    logger: silent,
    config: { getOptional: (key: string) => values[key] },
    auth: { get: () => null },
    mcp: {
      startLocal: async (_id: string, init: any) => {
        initializer = init;
      },
    },
  } as any);
  return initializer({ logger: silent });
}

const issue = (project: string): JiraIssue => ({
  id: project,
  key: `${project}-1`,
  self: "",
  fields: {
    summary: `${project} summary`,
    project: { key: project },
    assignee: { displayName: "Sam" },
    reporter: { displayName: "Rae" },
    description: "internal",
  },
});

const spies = () => ({
  search: vi.spyOn(JiraClient.prototype, "searchIssues").mockResolvedValue({
    issues: [issue("SUP"), issue("SEC")],
    total: 2,
    startAt: 0,
    maxResults: 25,
  }),
  get: vi
    .spyOn(JiraClient.prototype, "getIssue")
    .mockImplementation(async (key) => issue(key.split("-")[0])),
  list: vi.spyOn(JiraClient.prototype, "listProjects").mockResolvedValue({
    values: [
      { id: "1", key: "SUP", name: "Support" },
      { id: "2", key: "SEC", name: "Security" },
    ],
    total: 2,
    startAt: 0,
    maxResults: 50,
    isLast: true,
  }),
  create: vi
    .spyOn(JiraClient.prototype, "createIssue")
    .mockResolvedValue({ id: "9", key: "SUP-9", self: "" }),
});

describe("Jira access for customers", () => {
  let jira: ReturnType<typeof spies>;
  beforeEach(() => {
    vi.restoreAllMocks();
    resetIssueCap();
    jira = spies();
  });

  it.each([
    ["jira_list_projects", {}],
    ["jira_search_issues", { jql: "project = SEC" }],
    ["jira_get_issue", { idOrKey: "SEC-1" }],
    ["jira_get_my_issues", {}],
    ["jira_create_issue", { projectKey: "SEC", summary: "x" }],
  ])("refuses %s when no project is listed", async (tool, args) => {
    const server = await startedServer();
    await expect(server.callTool(tool, args, ANONYMOUS)).rejects.toThrow(/only available/);
    await expect(server.callTool(tool, args)).rejects.toThrow(/only available/);
    for (const spy of Object.values(jira)) expect(spy).not.toHaveBeenCalled();
  });

  it("returns only listed projects, without people or descriptions", async () => {
    const server = await startedServer(" sup ");

    const listed = await server.callTool("jira_list_projects", {}, ANONYMOUS);
    expect(listed.projects.map((p: any) => p.key)).toEqual(["SUP"]);
    expect(listed.total).toBeUndefined();

    const found = await server.callTool("jira_search_issues", { jql: "text ~ x" }, ANONYMOUS);
    expect(found.issues.map((i: any) => i.key)).toEqual(["SUP-1"]);
    expect(found.total).toBeUndefined();
    expect(found.issues[0].assignee).toBeUndefined();
    expect(found.issues[0].reporter).toBeUndefined();

    const one = await server.callTool("jira_get_issue", { idOrKey: "SUP-1" }, ANONYMOUS);
    expect(one.summary).toBe("SUP summary");
    expect(one.description).toBeUndefined();
    expect(one.assignee).toBeUndefined();
    expect(one.reporter).toBeUndefined();
  });

  it("answers the same for an unlisted project and an unknown issue", async () => {
    const server = await startedServer("SUP");
    const refusal = async () =>
      server.callTool("jira_get_issue", { idOrKey: "SEC-1" }, ANONYMOUS).then(
        () => null,
        (err: Error) => err.message,
      );
    const unlisted = await refusal();
    jira.get.mockRejectedValue(new Error("Jira 404 Not Found for /issue/SEC-1: {}"));
    expect(unlisted).toBe("Jira issue not found.");
    expect(await refusal()).toBe(unlisted);
  });

  it("keeps my-issues for the team", async () => {
    const server = await startedServer("SUP");
    await expect(server.callTool("jira_get_my_issues", {}, ANONYMOUS)).rejects.toThrow();
    expect(jira.search).not.toHaveBeenCalled();
  });

  it("files customer issues only in listed projects, without team-only fields", async () => {
    const server = await startedServer("SUP");
    await expect(
      server.callTool("jira_create_issue", { projectKey: "SEC", summary: "x" }, ANONYMOUS),
    ).rejects.toThrow();
    expect(jira.create).not.toHaveBeenCalled();

    await server.callTool(
      "jira_create_issue",
      {
        projectKey: "SUP",
        summary: "x",
        assigneeAccountId: "abc",
        priority: "Highest",
        duedate: "2030-01-01",
      },
      ANONYMOUS,
    );
    const sent = jira.create.mock.calls[0][0];
    expect(sent.assigneeAccountId).toBeUndefined();
    expect(sent.priority).toBeUndefined();
    expect(sent.duedate).toBeUndefined();
  });

  it("accepts only a plain-text description", async () => {
    const server = await startedServer("SUP");
    await expect(
      server.callTool(
        "jira_create_issue",
        { projectKey: "SUP", summary: "x", description: { type: "doc" } },
        STAFF,
      ),
    ).rejects.toThrow(/plain text/);
    expect(jira.create).not.toHaveBeenCalled();
  });

  it("caps customer issues per hour, not the team's", async () => {
    const server = await startedServer("SUP");
    const args = { projectKey: "SUP", summary: "x" };
    for (let i = 0; i < MAX_PER_PROCESS; i++) {
      await server.callTool("jira_create_issue", args, ANONYMOUS);
    }
    await expect(server.callTool("jira_create_issue", args, ANONYMOUS)).rejects.toThrow(/Too many/);
    await server.callTool("jira_create_issue", args, STAFF);
    expect(jira.create).toHaveBeenCalledTimes(MAX_PER_PROCESS + 1);
  });

  it("leaves the team's results unchanged", async () => {
    const server = await startedServer();
    const found = await server.callTool("jira_search_issues", { jql: "text ~ x" }, STAFF);
    expect(found.total).toBe(2);
    expect(found.issues[1]).toMatchObject({ key: "SEC-1", reporter: "Rae", assignee: "Sam" });
    const one = await server.callTool("jira_get_issue", { idOrKey: "SEC-1" }, STAFF);
    expect(one.description).toBe("internal");
  });
});
