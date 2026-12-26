import { describe, it, expect } from "@jest/globals";
import { markdownToWhatsApp, stripMarkdown } from "../../lib/channel-rendering";

/** Headings and code fences, and how long rendering takes on long messages. */
describe("channel rendering: headings", () => {
  // [input, plain, whatsapp]
  it.each([
    ["# Title", "Title", "*Title*"],
    ["###### Title", "Title", "*Title*"],
    ["   ## Title   ", "Title", "*Title*"],
    ["## Title ##", "Title", "*Title*"],
    ["## Title###   ", "Title", "*Title*"],
    ["# C# and F# tips", "C# and F# tips", "*C# and F# tips*"],
    ["# issue #12", "issue #12", "*issue #12*"],
    ["# C#", "C", "*C*"],
    ["# a ## b ##", "a ## b", "*a ## b*"],
    ["# ### ###", "###", "*###*"],
    ["# #", "#", "*#*"],
    ["#   ###", "#", "*#*"],
    ["# Title\r\ntext\r", "Title\ntext\r", "*Title*\ntext\r"],
    ["#\tTab\t#\t", "Tab", "*Tab*"],
    ["# a\rb", "# a\rb", "# a\rb"],
    ["####### seven", "####### seven", "####### seven"],
    ["#nospace", "#nospace", "#nospace"],
    ["    # indented code", "    # indented code", "    # indented code"],
  ])("renders %j", (input, plain, whatsApp) => {
    expect(stripMarkdown(input)).toBe(plain);
    expect(markdownToWhatsApp(input)).toBe(whatsApp);
  });

  // A marker followed only by whitespace has no title, so the line stays as typed.
  it.each(["# ", "#    ", "## \r"])("leaves the empty heading %j as is", (input) => {
    expect(stripMarkdown(input)).toBe(input);
    expect(markdownToWhatsApp(input)).toBe(input);
  });
});

describe("channel rendering: code fences", () => {
  it.each([
    ["```js\nconst a = 1;\n```", "const a = 1;"],
    ["```\na\n```\nbetween\n```\nb\n```", "a\nbetween\nb"],
    ["before ```inline``` after", "before  after"],
    ["```a``` ```b``` tail", " tail"],
    ["```js ```\nkept\n```", "kept"],
    ["````\nx\n````", "x`"],
    ["```\nnever closed", "```\nnever closed"],
    ["``````", ""],
  ])("renders %j", (input, plain) => {
    expect(stripMarkdown(input)).toBe(plain);
  });
});

describe.each([4_000, 100_000])("channel rendering: %d characters", (length) => {
  const run = (unit: string) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

  it.each([
    ["heading with inner spaces", `# a${run(" ")}b`],
    ["heading with inner tabs", `# a${run("\t")}b`],
    ["heading with inner carriage returns", `# a${run("\r")}b`],
    ["heading with inner #", `# a${run("#")}b`],
    ["heading of # groups", `# ${run("# ")}x`],
    ["heading of only spaces", `#${run(" ")}`],
    ["unclosed fence on one line", "```" + run("a")],
    ["unclosed fence over many lines", "```\n" + run("a\n")],
    ["repeated fence marks", run("```a")],
  ])("renders a %s quickly", (_name, input) => {
    for (const render of [stripMarkdown, markdownToWhatsApp]) {
      const started = performance.now();
      render(input);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});
