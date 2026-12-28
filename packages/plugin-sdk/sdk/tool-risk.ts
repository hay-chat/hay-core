/**
 * Hay Plugin SDK - typed bridge to the tool-risk helper.
 *
 * The rules live in `@hay/plugin-sdk/tool-risk` (plain CommonJS, so local MCP
 * servers spawned with `node` can require it). The worker loads the same file
 * through the package's own name, which resolves from source and from dist.
 *
 * @module @hay/plugin-sdk/sdk/tool-risk
 * @internal
 */

import { createRequire } from "module";
import type { ToolRiskSpec } from "../types/index.js";

interface ToolRiskHelper {
  normalizeToolRiskSpec(spec: ToolRiskSpec | undefined): Required<ToolRiskSpec>;
  withToolRisk<T extends { name: string }>(tools: T[], spec: ToolRiskSpec | undefined): T[];
  withExternalToolRisk<T extends { name: string }>(tools: T[], spec: ToolRiskSpec | undefined): T[];
}

interface IdentityHelper {
  callerIdentity(extra: { _meta?: unknown } | undefined): { trust: string };
}

interface ToolErrorHelper {
  toolError(code: string, message: string): Error;
  toolErrorResult(err: Error): object;
}

const requireFromHere = createRequire(import.meta.url);
const helper = requireFromHere("@hay/plugin-sdk/tool-risk") as ToolRiskHelper;
const errors = requireFromHere("@hay/plugin-sdk/tool-errors") as ToolErrorHelper;
const identity = requireFromHere("@hay/plugin-sdk/identity") as IdentityHelper;

/** Throws when a declared category is unknown or the spec is malformed. */
export function validateToolRiskSpec(spec: ToolRiskSpec | undefined): void {
  helper.normalizeToolRiskSpec(spec);
}

/** Merge a plugin's declared risk into listed tools (declaration wins). */
export function withToolRisk<T extends { name: string }>(
  tools: T[],
  spec: ToolRiskSpec | undefined,
): T[] {
  return spec ? helper.withToolRisk(tools, spec) : tools;
}

/** Listed tools of a hosted server: only the plugin's declaration classifies them. */
export function withExternalToolRisk<T extends { name: string }>(
  tools: T[],
  spec: ToolRiskSpec | undefined,
): T[] {
  return helper.withExternalToolRisk(tools, spec);
}

/**
 * The tool error to answer with, instead of calling a hosted server, when the
 * tool returns customer records and the caller is not the org's own staff
 * (`meta` is core's call context); null when the call may go ahead. A hosted
 * server is never told who the customer is, so only staff, who may see any
 * record, get its customer lookups.
 */
export function externalCustomerDataRefusal(
  toolName: string,
  spec: ToolRiskSpec | undefined,
  meta: unknown,
): object | null {
  if (!helper.normalizeToolRiskSpec(spec).customerData.includes(toolName)) return null;
  if (identity.callerIdentity({ _meta: meta }).trust === "staff") return null;
  return errors.toolErrorResult(
    errors.toolError(
      "PRECONDITION",
      "This lookup returns customer records and this connection cannot match them to the " +
        "customer in the conversation.",
    ),
  );
}
