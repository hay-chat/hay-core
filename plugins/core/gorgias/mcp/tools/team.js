/**
 * Who can take a ticket: the account's teams and active agents, so the agent can
 * offer a choice or check a name before assigning. Staff emails are left out: the
 * assign tools match names, and a customer has no use for them.
 *
 * @see https://developers.gorgias.com/reference/list-teams
 * @see https://developers.gorgias.com/reference/list-users
 */

const { gorgias } = require("../lib/client");
const { handle, compact } = require("../lib/format");
const { listTeams, personName, list } = require("../lib/gorgias");

const MAX_AGENTS = 50;

function registerTeamTools(server) {
  server.tool(
    "gorgias_list_teams_and_agents",
    "List the Gorgias teams (with their members) and the active agents, to pick who should take a " +
      "ticket. Pass the names to gorgias_assign_ticket or gorgias_create_ticket.",
    {},
    handle(async () => {
      const [teams, users] = await Promise.all([
        listTeams(),
        gorgias("GET", "/api/users", { query: { limit: 100, order_by: "name:asc" } }),
      ]);
      const agents = list(users).filter((u) => u.active !== false);
      return {
        teams: teams.map((team) =>
          compact({
            name: team.name,
            description: team.description,
            members: (Array.isArray(team.members) ? team.members : [])
              .map((member) => personName(member))
              .filter(Boolean),
          }),
        ),
        agents: agents
          .slice(0, MAX_AGENTS)
          .map((u) => compact({ name: personName(u), role: u.role && u.role.name })),
        moreAgents: Math.max(0, agents.length - MAX_AGENTS) || undefined,
        summary: `${teams.length} team${teams.length === 1 ? "" : "s"} and ${agents.length} active agent${agents.length === 1 ? "" : "s"}.`,
      };
    }),
  );
}

module.exports = { registerTeamTools };
