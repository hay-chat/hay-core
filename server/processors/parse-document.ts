import { PdfProcessor } from "./pdf.processor";
import { TextProcessor } from "./text.processor";
import { HtmlProcessor } from "./html.processor";
import { WordProcessor } from "./word.processor";
import { PptxProcessor } from "./pptx.processor";
import { assertOoxmlInflatesWithin, MAX_OOXML_UNCOMPRESSED_BYTES } from "./ooxml-guard";
import type { BaseProcessor, ProcessedDocument } from "./base.processor";

const wordProcessor = new WordProcessor();
const pptxProcessor = new PptxProcessor();
/** Formats that are ZIP packages. */
const OOXML_TYPES = new Set([...wordProcessor.supportedTypes, ...pptxProcessor.supportedTypes]);

const PROCESSORS: BaseProcessor[] = [
  new PdfProcessor(),
  new TextProcessor(),
  new HtmlProcessor(),
  wordProcessor,
  pptxProcessor,
];

/** Parse a document whose type was already detected. Runs inside the parse worker. */
export async function parseDocument(
  buffer: Buffer,
  mimeType: string,
  fileName?: string,
): Promise<ProcessedDocument> {
  if (OOXML_TYPES.has(mimeType)) {
    await assertOoxmlInflatesWithin(buffer, MAX_OOXML_UNCOMPRESSED_BYTES);
  }
  const processor = PROCESSORS.find((p) => p.canProcess(mimeType)) ?? new TextProcessor();
  return processor.process(buffer, fileName);
}
