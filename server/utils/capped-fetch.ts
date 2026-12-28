import { ssrfPinnedFetch } from "./ssrf";

export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response too large: more than ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
  }
}

/**
 * `ssrfPinnedFetch` with a ceiling on the response body, for SDK clients that read
 * whatever the endpoint sends. The body is asked for unencoded and counted as it is
 * read (after any decoding), so a stream is cut off at `maxBytes` rather than buffered.
 */
export function cappedPinnedFetch(maxBytes: number): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set("accept-encoding", "identity");

    const response = await ssrfPinnedFetch(input, { ...init, headers });
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body?.cancel();
      throw new ResponseTooLargeError(maxBytes);
    }
    if (!response.body) return response;

    let received = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxBytes) {
          controller.error(new ResponseTooLargeError(maxBytes));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    return new Response(response.body.pipeThrough(counter), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
