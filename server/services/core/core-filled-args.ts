/**
 * The tool input properties core fills itself, and how the model is shown a
 * tool that has some. A schema marks them with:
 *
 * - `"x-hay-secret": "<key>"`: a value the customer's SERVER set with
 *   `addSecrets`. A visitor can never supply it.
 * - `"x-hay-private-context": "<key>"`: the same, or else what the visitor's
 *   PAGE sent with `HayChat.addPrivateContext`. The plugin must validate it.
 * - `"x-hay-attachments": true`: the customer's files (`tool-attachments.ts`).
 *
 * The model is not shown these properties and its own value for one is dropped,
 * so it can neither invent a token nor be asked to fill one.
 *
 * @module services/core/core-filled-args
 */

export const SECRET_MARKER = "x-hay-secret";
export const PRIVATE_CONTEXT_MARKER = "x-hay-private-context";
export const ATTACHMENTS_MARKER = "x-hay-attachments";

export type Schema = Record<string, unknown>;

function propertiesOf(schema: Schema | null | undefined): Record<string, unknown> | null {
  const properties = schema?.["properties"];
  return properties && typeof properties === "object" && !Array.isArray(properties)
    ? (properties as Record<string, unknown>)
    : null;
}

/** The properties of `schema` that ask for the customer's files. */
export function attachmentProperties(schema: Schema | null | undefined): string[] {
  const properties = propertiesOf(schema);
  if (!properties) return [];
  return Object.entries(properties)
    .filter(([, def]) => (def as Record<string, unknown> | null)?.[ATTACHMENTS_MARKER] === true)
    .map(([name]) => name);
}

/** The properties of `schema` that take the stored value named by `marker`, with its key. */
export function storedValueProperties(
  schema: Schema | null | undefined,
  marker: typeof SECRET_MARKER | typeof PRIVATE_CONTEXT_MARKER,
): Array<readonly [property: string, key: string]> {
  return Object.entries(propertiesOf(schema) ?? {}).flatMap(([name, def]) => {
    const key = (def as Record<string, unknown> | null)?.[marker];
    return typeof key === "string" ? [[name, key] as const] : [];
  });
}

function coreFilledProperties(schema: Schema | null | undefined): string[] {
  return [
    ...attachmentProperties(schema),
    ...storedValueProperties(schema, SECRET_MARKER).map(([name]) => name),
    ...storedValueProperties(schema, PRIVATE_CONTEXT_MARKER).map(([name]) => name),
  ];
}

const withoutCache = new WeakMap<object, Schema>();

/**
 * The schema minus the marked properties (and their `required` entries): what
 * the model is shown and what its arguments are validated against, since core
 * fills those properties and the model neither can nor should. Returns the same
 * object for the same input, so compiled validators stay cached.
 */
export function withoutCoreFilledProperties<T extends Schema | null>(schema: T): T {
  const names = coreFilledProperties(schema);
  if (!schema || names.length === 0) return schema;
  const cached = withoutCache.get(schema);
  if (cached) return cached as T;

  const properties = Object.fromEntries(
    Object.entries(propertiesOf(schema) ?? {}).filter(([name]) => !names.includes(name)),
  );
  const required = Array.isArray(schema["required"])
    ? (schema["required"] as unknown[]).filter((name) => !names.includes(String(name)))
    : undefined;
  const view: Schema = { ...schema, properties };
  if (required) view["required"] = required;
  withoutCache.set(schema, view);
  return view as T;
}

/**
 * How a tool is shown to the model: the schema without the marked properties.
 * For a tool that takes the customer's files, a sentence in the description says
 * they go with the call, so it knows the tool can take a screenshot.
 */
export function forPlanner(
  description: unknown,
  inputSchema: Schema,
): { description: string; inputSchema: Schema } {
  const text = typeof description === "string" ? description : "";
  const visible = withoutCoreFilledProperties(inputSchema);
  if (attachmentProperties(inputSchema).length === 0) {
    return { description: text, inputSchema: visible };
  }
  return {
    description:
      `${text} The files the customer sent in this chat (for example a screenshot) are ` +
      "attached to this tool automatically: there is no field for them and you cannot " +
      "choose them. If the customer has sent none, none are attached; ask them to send " +
      "the file in the chat before you call this tool when it matters.",
    inputSchema: visible,
  };
}

/** Remove the model's own value for every marked property, in place. */
export function dropCoreFilledArguments(
  schema: Schema | null | undefined,
  args: Record<string, unknown>,
): void {
  for (const name of coreFilledProperties(schema)) delete args[name];
}
