/**
 * The feedback sent to a suggest-edits reviewer: what the person typed,
 * followed by supporting examples they are not shown for editing (an approved
 * insight's customer wording). Undefined when there is nothing to send.
 */
export function feedbackWithEvidence(typed: string, evidence?: string | null): string | undefined {
  return [typed.trim(), evidence?.trim()].filter(Boolean).join("\n\n") || undefined;
}
