import JSZip from "jszip";
import { DocumentRejectedError } from "./base.processor";

/** Total inflated size of an OOXML package. */
export const MAX_OOXML_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
/** Parts (files and folders) in an OOXML package. */
export const MAX_OOXML_ENTRIES = 10_000;

export const OOXML_TOO_LARGE_MESSAGE = "Document is too large once uncompressed";

/** JSZip's chunked reader, which its type declarations leave out. */
type StreamableEntry = {
  internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array>;
};

export function assertOoxmlEntryCount(zip: JSZip): void {
  if (Object.keys(zip.files).length > MAX_OOXML_ENTRIES) {
    throw new DocumentRejectedError("Document has too many parts");
  }
}

/**
 * Inflate every part, counting the bytes and dropping them, and refuse the
 * package once the total passes the cap. The sizes in the ZIP headers are not
 * trusted. Runs inside the parse worker.
 */
export async function assertOoxmlInflatesWithin(buffer: Buffer, maxBytes: number): Promise<void> {
  const zip = await JSZip.loadAsync(buffer);
  assertOoxmlEntryCount(zip);
  let total = 0;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    await new Promise<void>((resolve, reject) => {
      const stream = (entry as unknown as StreamableEntry).internalStream("uint8array");
      stream
        .on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            stream.pause();
            reject(new DocumentRejectedError(OOXML_TOO_LARGE_MESSAGE));
          }
        })
        .on("error", reject)
        .on("end", () => resolve())
        .resume();
    });
  }
}
