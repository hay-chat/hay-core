import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { formulaString, fieldRef, matchFormula, ownerFormula, and } = require("../lib/formula");

const FIELD = { id: "fldOrdNumber0001", name: "Order number" };

/** The string literals a formula contains, read the way Airtable's parser reads them. */
function stringLiterals(formula) {
  const out = [];
  let i = 0;
  while (i < formula.length) {
    if (formula[i] !== '"') {
      i += 1;
      continue;
    }
    let lit = "";
    i += 1;
    while (i < formula.length && formula[i] !== '"') {
      if (formula[i] === "\\") i += 1;
      lit += formula[i];
      i += 1;
    }
    if (i >= formula.length) throw new Error("unterminated string");
    out.push(lit);
    i += 1;
  }
  return out;
}

/** The formula with every string literal blanked: what is left is code. */
const codeOnly = (formula) => formula.replace(/"(?:\\.|[^"\\])*"/g, '""');

describe("formulaString", () => {
  it("escapes double quotes and backslashes", () => {
    expect(formulaString('say "hi"')).toBe('"say \\"hi\\""');
    expect(formulaString("a\\b")).toBe('"a\\\\b"');
  });

  it("folds newlines and other control characters into spaces", () => {
    expect(formulaString(" 10\n42\t ")).toBe('"10 42"');
  });

  it.each([
    '1042" , TRUE(), "',
    '1042") , TRUE()) & ("',
    '1042\\", TRUE(), \\"',
    '"&{fldOrdEmail00001}&"',
    "1042'), OR(1=1",
    '\\" \\\\" "',
  ])("keeps the injection attempt %j inside one literal", (payload) => {
    const formula = matchFormula(FIELD, payload);
    const literals = stringLiterals(formula);
    // The literal holds the payload verbatim (trimmed), and `& ""` is the only other one.
    expect(literals).toContain(payload.trim());
    expect(literals.filter((l) => l !== "")).toEqual([payload.trim()]);
    // Nothing from the payload leaks into the code part of the formula.
    expect(codeOnly(formula)).toBe('LOWER(TRIM({fldOrdNumber0001} & "")) = LOWER("")');
  });
});

describe("matchFormula", () => {
  it("compares case- and space-insensitively on the field id", () => {
    expect(matchFormula(FIELD, " 1042 ")).toBe('LOWER(TRIM({fldOrdNumber0001} & "")) = LOWER("1042")');
  });

  it("supports contains", () => {
    expect(matchFormula(FIELD, "104", "contains")).toBe(
      'FIND(LOWER("104"), LOWER({fldOrdNumber0001} & "")) > 0',
    );
  });

  it("refuses empty and oversized values", () => {
    expect(() => matchFormula(FIELD, "  ")).toThrow(/value to look for/);
    expect(() => matchFormula(FIELD, "x".repeat(501))).toThrow(/too long/);
  });
});

describe("fieldRef", () => {
  it("never puts a non-alphanumeric id in braces", () => {
    expect(fieldRef(FIELD)).toBe("{fldOrdNumber0001}");
    expect(() => fieldRef({ id: "fldX} , TRUE(), {fldY", name: "x" })).toThrow(/unexpected field id/);
    expect(() => fieldRef({ id: "Order number", name: "Order number" })).toThrow(/unexpected field id/);
  });
});

describe("and / ownerFormula", () => {
  it("combines the match with the owner filter", () => {
    const f = and(matchFormula(FIELD, "1042"), ownerFormula({ id: "fldOrdEmail00001" }, 'a"@x.com'));
    expect(f).toBe(
      'AND(LOWER(TRIM({fldOrdNumber0001} & "")) = LOWER("1042"), ' +
        'FIND(LOWER("a\\"@x.com"), LOWER({fldOrdEmail00001} & "")) > 0)',
    );
    expect(and("A", "")).toBe("A");
  });
});
