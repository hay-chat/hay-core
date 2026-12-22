import { HANDOFF_INSTRUCTION, HANDOFF_MENTION_TYPE } from "@server/utils/tiptap-formatter";
import {
  instructionsToMarkdown,
  type MentionReferences,
} from "@server/services/playbook-instructions-text";
import type {
  PlaybookInstructions,
  TiptapDocument,
} from "@server/database/entities/playbook.entity";

/**
 * Playbook instructions as the markdown an MCP client reads and writes.
 *
 * The editor stores a Tiptap document in which tools, documents and the human
 * handoff are `mention` nodes. Here they are tokens: `<<action:plugin:tool>>`,
 * `<<document:uuid>>` and `<<handoff>>`. Reading and writing use the same
 * tokens, so a playbook can be fetched, edited and saved without losing them.
 *
 * The writer is a small line-based converter (headings, flat lists, bold,
 * italic, code) rather than a full markdown parser: the text comes from a
 * tenant on the request thread, and this one runs in linear time.
 */

export const HANDOFF_TOKEN = "<<handoff>>";

interface TiptapMark {
  type: string;
}

interface TiptapNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: TiptapNode[];
  marks?: TiptapMark[];
  text?: string;
}

export function playbookInstructionsToMarkdown(instructions: PlaybookInstructions | null): string {
  return instructionsToMarkdown(instructions).split(HANDOFF_INSTRUCTION).join(HANDOFF_TOKEN);
}

export interface ConvertedInstructions {
  document: TiptapDocument;
  /** Tokens naming a tool or document that is not in `references`; kept as plain text. */
  unknownReferences: string[];
}

// Every repetition is bounded, so a line of unclosed tokens cannot make the scan quadratic.
const INLINE =
  /(<<(?:action|document):[^>\s]{1,300}>>|<<handoff>>|\*\*[^*\n]{1,1000}\*\*|\*[^*\n]{1,1000}\*|`[^`\n]{1,1000}`)/g;
const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^[-*+]\s+(.*)$/;
const ORDERED = /^\d+[.)]\s+(.*)$/;

function inlineNodes(
  text: string,
  references: MentionReferences,
  unknownReferences: string[],
): TiptapNode[] {
  const nodes: TiptapNode[] = [];
  const pushText = (value: string, marks?: TiptapMark[]) => {
    if (value)
      nodes.push(marks ? { type: "text", text: value, marks } : { type: "text", text: value });
  };

  for (const part of text.split(INLINE)) {
    if (!part) continue;
    if (part === HANDOFF_TOKEN) {
      nodes.push({
        type: "mention",
        attrs: { id: null, type: HANDOFF_MENTION_TYPE, label: "Handoff to human", pluginId: null },
      });
    } else if (part.startsWith("<<action:") && part.endsWith(">>")) {
      const id = part.slice("<<action:".length, -2);
      const action = references.actions.find((candidate) => candidate.id === id);
      if (action) {
        nodes.push({
          type: "mention",
          attrs: { id, type: "action", label: action.name, pluginId: action.pluginId },
        });
      } else {
        unknownReferences.push(part);
        pushText(id);
      }
    } else if (part.startsWith("<<document:") && part.endsWith(">>")) {
      const id = part.slice("<<document:".length, -2);
      const document = references.documents.find((candidate) => candidate.id === id);
      if (document) {
        nodes.push({
          type: "mention",
          attrs: { id, type: "document", label: document.title, pluginId: null },
        });
      } else {
        unknownReferences.push(part);
        pushText(id);
      }
    } else if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) {
      pushText(part.slice(2, -2), [{ type: "bold" }]);
    } else if (part.length > 2 && part.startsWith("*") && part.endsWith("*")) {
      pushText(part.slice(1, -1), [{ type: "italic" }]);
    } else if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
      pushText(part.slice(1, -1), [{ type: "code" }]);
    } else {
      pushText(part);
    }
  }
  return nodes;
}

/** Markdown from an MCP client as the Tiptap document the editor and the AI read. */
export function markdownToPlaybookInstructions(
  markdown: string,
  references: MentionReferences,
): ConvertedInstructions {
  const unknownReferences: string[] = [];
  const blocks: TiptapNode[] = [];
  const inline = (text: string) => inlineNodes(text, references, unknownReferences);
  const paragraph = (text: string): TiptapNode => ({ type: "paragraph", content: inline(text) });

  let paragraphLines: string[] = [];
  let list: TiptapNode | null = null;
  const flushParagraph = () => {
    if (paragraphLines.length > 0) blocks.push(paragraph(paragraphLines.join(" ")));
    paragraphLines = [];
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  const addListItem = (type: "bulletList" | "orderedList", text: string) => {
    flushParagraph();
    if (list?.type !== type) {
      flushList();
      list =
        type === "orderedList" ? { type, attrs: { start: 1 }, content: [] } : { type, content: [] };
    }
    list.content!.push({ type: "listItem", content: [paragraph(text)] });
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = HEADING.exec(line);
    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      // The editor has two heading levels.
      blocks.push({
        type: "heading",
        attrs: { level: heading[1].length === 1 ? 1 : 2 },
        content: inline(heading[2]),
      });
    } else if (bullet) {
      addListItem("bulletList", bullet[1]);
    } else if (ordered) {
      addListItem("orderedList", ordered[1]);
    } else {
      flushList();
      paragraphLines.push(line);
    }
  }
  flushParagraph();
  flushList();

  return { document: { type: "doc", content: blocks }, unknownReferences };
}
