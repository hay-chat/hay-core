import { describe, it, expect } from "vitest";

import {
  extractCustomerFields,
  findMissingRequiredFields,
  formSchemaSchema,
  renderFormResponseAsText,
  validateResponse,
  type FormSchema,
} from "./index";

const sample: FormSchema = {
  id: "pre-chat",
  title: "Welcome",
  fields: [
    { name: "name", label: "Name", type: "text", required: true, mapToCustomer: "name" },
    { name: "email", label: "Email", type: "email", required: true, mapToCustomer: "email" },
    {
      name: "topic",
      label: "Topic",
      type: "select",
      required: true,
      options: [
        { value: "billing", label: "Billing" },
        { value: "tech", label: "Technical" },
      ],
    },
    { name: "subscribe", label: "Subscribe", type: "checkbox" },
  ],
};

describe("formSchemaSchema", () => {
  it("accepts a valid schema", () => {
    expect(() => formSchemaSchema.parse(sample)).not.toThrow();
  });

  it("rejects duplicate field names", () => {
    const dup = {
      ...sample,
      fields: [...sample.fields, { name: "name", label: "Name 2", type: "text" }],
    };
    expect(formSchemaSchema.safeParse(dup).success).toBe(false);
  });

  it("drops a regular expression from field validation", () => {
    const parsed = formSchemaSchema.parse({
      id: "f",
      fields: [{ name: "x", label: "X", type: "text", validation: { pattern: "^x$", max: 50 } }],
    });
    expect(parsed.fields[0]?.validation).toEqual({ max: 50 });
  });

  const textFields = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `f${i}`, label: "F", type: "text" }));

  it("accepts at most 64 fields", () => {
    expect(formSchemaSchema.safeParse({ id: "f", fields: textFields(64) }).success).toBe(true);
    const over = formSchemaSchema.safeParse({ id: "f", fields: textFields(65) });
    expect(over.error?.issues[0]?.message).toBe("A form can have at most 64 fields");
  });

  it("accepts a field name of at most 200 characters", () => {
    const withName = (name: string) => ({ id: "f", fields: [{ name, label: "X", type: "text" }] });
    expect(formSchemaSchema.safeParse(withName("x".repeat(200))).success).toBe(true);
    const over = formSchemaSchema.safeParse(withName("x".repeat(201)));
    expect(over.error?.issues[0]?.message).toBe("Field name must be at most 200 characters");
  });

  it("rejects select fields with no options", () => {
    const bad = {
      ...sample,
      fields: [{ name: "x", label: "X", type: "select" as const }],
    };
    expect(formSchemaSchema.safeParse(bad).success).toBe(false);
  });
});

describe("validateResponse", () => {
  it("accepts a valid response", () => {
    const result = validateResponse(sample, {
      name: "Roger",
      email: "roger@example.com",
      topic: "billing",
      subscribe: true,
    });
    expect(result.success).toBe(true);
  });

  it("rejects an invalid email", () => {
    const result = validateResponse(sample, {
      name: "Roger",
      email: "not-an-email",
      topic: "billing",
    });
    expect(result.success).toBe(false);
    expect(result.errors.email).toBeDefined();
  });

  it("rejects select value not in options", () => {
    const result = validateResponse(sample, {
      name: "Roger",
      email: "roger@example.com",
      topic: "unknown",
    });
    expect(result.success).toBe(false);
  });

  const answers = { name: "Roger", email: "roger@example.com", topic: "billing" };

  it("rejects a very long email quickly", () => {
    const started = performance.now();
    const result = validateResponse(sample, {
      ...answers,
      email: "a@" + "b.".repeat(50_000) + "@",
    });
    expect(result.success).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it.each(["a@b", "a@@b.c", "a b@c.d", "@b.c", "a@b.", "a@.b"])("rejects the email %s", (email) => {
    expect(validateResponse(sample, { ...answers, email }).errors.email).toBeDefined();
  });

  it.each(["a@b.co", "first.last+tag@mail.example.co.uk", "a@b.c."])(
    "accepts the email %s",
    (email) => {
      expect(validateResponse(sample, { ...answers, email }).success).toBe(true);
    },
  );

  it("caps the length of a text answer", () => {
    expect(validateResponse(sample, { ...answers, name: "x".repeat(2000) }).success).toBe(true);
    expect(validateResponse(sample, { ...answers, name: "x".repeat(2001) }).errors.name).toBe(
      "String must contain at most 2000 character(s)",
    );
  });

  it.each(["^(a+)+$", "("])("ignores a stored validation pattern %s", (pattern) => {
    const stored = {
      id: "f",
      fields: [{ name: "x", label: "X", type: "text", validation: { pattern } }],
    } as unknown as FormSchema;
    const started = performance.now();
    expect(validateResponse(stored, { x: "a".repeat(28) + "!" }).success).toBe(true);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("requires required fields", () => {
    const result = validateResponse(sample, { topic: "billing" });
    expect(result.success).toBe(false);
  });
});

describe("renderFormResponseAsText", () => {
  it("renders human-readable text with select labels", () => {
    const text = renderFormResponseAsText(sample, {
      name: "Roger",
      email: "roger@example.com",
      topic: "billing",
      subscribe: true,
    });
    expect(text).toContain("Name: Roger");
    expect(text).toContain("Email: roger@example.com");
    expect(text).toContain("Topic: Billing");
    expect(text).toContain("Subscribe: Yes");
  });
});

describe("extractCustomerFields", () => {
  it("pulls mapped fields", () => {
    const out = extractCustomerFields(sample, {
      name: "Roger",
      email: "roger@example.com",
      topic: "billing",
    });
    expect(out).toEqual({ name: "Roger", email: "roger@example.com" });
  });
});

describe("findMissingRequiredFields", () => {
  it("returns required fields missing from context", () => {
    const missing = findMissingRequiredFields(sample, { name: "Roger" });
    expect(missing).toEqual(["email", "topic"]);
  });

  it("returns empty when all required fields are present", () => {
    const missing = findMissingRequiredFields(sample, {
      name: "Roger",
      email: "r@e.com",
      topic: "billing",
    });
    expect(missing).toEqual([]);
  });
});
