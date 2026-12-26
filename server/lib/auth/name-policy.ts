import { z } from "zod";

/**
 * A person's first or last name. Names are echoed in the subject and body of
 * account emails, so they are short, single-line and free of markup characters.
 */
export const personNameSchema = z
  .string()
  .trim()
  .max(80)
  .regex(/^[^\p{Cc}<>]*$/u, "Invalid characters");

export const ORGANIZATION_NAME_MAX_LENGTH = 120;
