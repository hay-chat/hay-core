import { z } from "zod";
import { scopedProcedure } from "@server/trpc";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import {
  readPluginSetupStatus,
  type SetupStatus,
} from "@server/services/plugin-setup-status.service";

/**
 * What the plugin reports about its own setup, or null when it declares no
 * status handler, is not enabled, or does not answer in time. The dashboard
 * then judges the status from what core knows.
 */
export const getSetupStatus = scopedProcedure(RESOURCES.PLUGINS, ACTIONS.READ)
  .input(z.object({ pluginId: z.string() }))
  .query(
    ({ ctx, input }): Promise<SetupStatus | null> =>
      readPluginSetupStatus(ctx.organizationId!, input.pluginId),
  );
