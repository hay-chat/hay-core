/**
 * The `x-hay-attachments` marker in a tool's input schema: which properties core
 * fills with the customer's files, and how the model is shown such a tool.
 * Pure schema helpers; the files themselves are in `tool-attachments.ts`.
 *
 * @module services/core/tool-attachment-schema
 */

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

const withoutCache = new WeakMap<object, Schema>();

/**
 * The schema minus the marked properties (and their `required` entries): what
 * the model is shown and what its arguments are validated against, since core
 * fills those properties and the model neither can nor should. Returns the same
 * object for the same input, so compiled validators stay cached.
 */
export function withoutAttachmentProperties<T extends Schema | null>(schema: T): T {
  const names = attachmentProperties(schema);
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
 * How a tool is shown to the model: the schema without the marked properties,
 * and a sentence in the description saying the customer's files go with the
 * call, so it knows the tool can take a screenshot without filling a field.
 */
export function forPlanner(
  description: unknown,
  inputSchema: Schema,
): { description: string; inputSchema: Schema } {
  const text = typeof description === "string" ? description : "";
  if (attachmentProperties(inputSchema).length === 0) {
    return { description: text, inputSchema };
  }
  return {
    description:
      `${text} The files the customer sent in this chat (for example a screenshot) are ` +
      "attached to this tool automatically: there is no field for them and you cannot " +
      "choose them. If the customer has sent none, none are attached; ask them to send " +
      "the file in the chat before you call this tool when it matters.",
    inputSchema: withoutAttachmentProperties(inputSchema),
  };
}

/** Remove the model's own value for every marked property, in place. */
export function dropAttachmentArguments(
  schema: Schema | null | undefined,
  args: Record<string, unknown>,
): void {
  for (const name of attachmentProperties(schema)) delete args[name];
}
