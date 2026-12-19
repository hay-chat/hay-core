// The loader's live object, not a ref and not stored anywhere: see utils/privateContext.ts.
let values: Record<string, string> = {};

export function setPrivateContext(source: Record<string, string>): void {
  values = source;
}

/** The request body field that carries the values to the server, empty when there are none. */
export function privateContextBody(): { privateContext?: Record<string, string> } {
  return Object.keys(values).length > 0 ? { privateContext: values } : {};
}
