import { describe, expect, it } from "vitest";
import { chunkMarkdown, chunkText, chunkTypeScript } from "./Chunker.js";
import { API as TypeScriptAPI } from "typescript/async";

describe("Chunker helpers", () => {
  it("splits Markdown on headings and preserves fenced code blocks", () => {
    const chunks = chunkMarkdown(
      {
        filePath: "guides/example.md",
        content:
          "# First\ntext\n```ts\n# not a heading\n```\n## Second\nmore",
      },
      "4.x",
      1000,
    );

    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.symbolName._tag).toBe("Some");
    expect(chunks[0]?.symbolName).toMatchObject({
      value: "First",
    });
    expect(chunks[1]?.symbolName).toMatchObject({
      value: "Second",
    });
    expect(chunks[0]?.enrichedContent).toContain("# not a heading");
  });

  it("extracts TypeScript declarations and JSDoc", async () => {
    const api = new TypeScriptAPI();
    try {
      const chunks = await chunkTypeScript(
        {
          filePath: "src/example.ts",
          content: "/** Adds two numbers. */\nexport function add(a: number, b: number) { return a + b; }",
        },
        "4.x",
        1000,
        api,
      );

      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.symbolName).toMatchObject({ value: "add" });
      expect(chunks[0]?.content).toContain("Adds two numbers");
    } finally {
      await api.close();
    }
  });

  it("splits oversized classes into member-aware chunks with stable identities", async () => {
    const api = new TypeScriptAPI();
    const classSource = `export class Service {
  first(): string { return "first"; }
  second(): string { return "second"; }
  third(): string { return "third"; }
}`;
    try {
      const chunks = await chunkTypeScript(
        { filePath: "src/service.ts", content: classSource },
        "current",
        25,
        api,
      );
      const changedFileChunks = await chunkTypeScript(
        {
          filePath: "src/service.ts",
          content: `export const unrelated = 1;\n${classSource}`,
        },
        "current",
        25,
        api,
      );
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.map((chunk) => chunk.symbolPath).join(" ")).toContain(
        "Service.first",
      );
      expect(chunks.map((chunk) => chunk.symbolPath).join(" ")).toContain(
        "Service.third",
      );
      expect(chunks.every((chunk) => chunk.startLine > 0)).toBe(true);
      expect(
        changedFileChunks.find((chunk) => chunk.symbolPath === "Service.first")?.id,
      ).toBe(chunks.find((chunk) => chunk.symbolPath === "Service.first")?.id);
    } finally {
      await api.close();
    }
  });

  it("splits large function bodies at statement boundaries and retains the signature", async () => {
    const api = new TypeScriptAPI();
    try {
      const chunks = await chunkTypeScript(
        {
          filePath: "src/compute.ts",
          content: `export function compute(input: number): number {
  const first = input + 1;
  const second = first * 2;
  const third = second + 3;
  return third;
}`,
        },
        "current",
        24,
        api,
      );
      const arrowChunks = await chunkTypeScript(
        {
          filePath: "src/arrow.ts",
          content: `export const computeArrow = (input: number): number => {
  const first = input + 1;
  const second = first * 2;
  const third = second + 3;
  return third;
};`,
        },
        "current",
        24,
        api,
      );

      expect(chunks.length).toBeGreaterThan(1);
      expect(
        chunks.every((chunk) => chunk.content.includes("function compute")),
      ).toBe(true);
      expect(chunks.every((chunk) => chunk.symbolPath === "compute")).toBe(true);
      expect(arrowChunks.length).toBeGreaterThan(1);
      expect(arrowChunks.every((chunk) => chunk.symbolPath === "computeArrow")).toBe(
        true,
      );
    } finally {
      await api.close();
    }
  });

  it("chunks non-TypeScript source files as text", () => {
    const chunks = chunkText(
      {
        filePath: "source/library.py",
        content: "0123456789abcdefghij",
      },
      "current",
      2,
    );

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.content).toBe("01234567");
    expect(chunks[chunks.length - 1]?.content).toBe("ghij");
    expect(chunks[0]?.kind).toBe("source-declaration");
    expect(chunks[0]?.endLine).toBe(1);
    expect(chunks.map((chunk) => chunk.content).join("")).toBe(
      "0123456789abcdefghij",
    );
  });

  it("groups small consecutive top-level TypeScript declarations and handles nested markdown fences", async () => {
    const api = new TypeScriptAPI();
    try {
      const tsChunks = await chunkTypeScript(
        {
          filePath: "src/types.ts",
          displayPath: "src/types.ts",
          content: [
            "export type A = string;",
            "export type B = number;",
            "export const c = 42;",
          ].join("\n"),
        },
        "1.0.0",
        1000,
        api,
      );
      expect(tsChunks).toHaveLength(1);
      expect(tsChunks[0]?.symbolPath).toBe("A, B, c");
      expect(tsChunks[0]?.enrichedContent).toContain("File: src/types.ts");
    } finally {
      await api.close();
    }

    const mdChunks = chunkMarkdown(
      {
        filePath: "docs/fence.md",
        content: [
          "# Outer",
          "````md",
          "```ts",
          "# inside nested fence",
          "```",
          "````",
          "## Next",
          "Body",
        ].join("\n"),
      },
      "1.0.0",
      1000,
    );
    expect(mdChunks).toHaveLength(2);
    expect(mdChunks[0]?.symbolPath).toBe("Outer");
    expect(mdChunks[0]?.content).toContain("# inside nested fence");
    expect(mdChunks[1]?.symbolPath).toBe("Outer > Next");
  });

  it("skips heading-only Markdown sections while preserving heading hierarchy", () => {
    const chunks = chunkMarkdown(
      {
        filePath: "docs/modules/TaskEither.ts.md",
        content: [
          "# pattern matching",
          "",
          "## match",
          "Alias of fold.",
          "",
          "## matchW",
          "Widened match.",
          "",
          "# empty trailing",
        ].join("\n"),
      },
      "2.16.x",
      1000,
    );

    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.symbolName).toMatchObject({ value: "match" });
    expect(chunks[0]?.symbolPath).toBe("pattern matching > match");
    expect(chunks[0]?.content).toContain("Alias of fold.");
    expect(chunks[1]?.symbolName).toMatchObject({ value: "matchW" });
    expect(chunks[1]?.symbolPath).toBe("pattern matching > matchW");
    expect(chunks[1]?.content).toContain("Widened match.");
  });
});
