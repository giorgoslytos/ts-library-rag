import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpServer } from "./mcpServer.js";
import type { SearchResult } from "./services/Search.js";
import type { RelatedSymbol } from "./services/RelationshipGraph.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readLibraryFileSafe } from "./server.js";

describe("tsLibraryRag MCP server", () => {
  let server: McpServer | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    await server?.close();
  });

  it("exposes filtered documentation and API search tools with compact output", async () => {
    const sampleResult: SearchResult = {
      score: 0.9,
      filePath: "src/Layer.ts",
      moduleName: "effect/Layer",
      kind: "source-declaration",
      symbolName: "Layer",
      symbolPath: "Layer",
      startLine: 1,
      endLine: 10,
      content: "export interface Layer<ROut, E, RIn> {}",
      enrichedContent: "File: src/Layer.ts\n...\nexport interface Layer<ROut, E, RIn> {}",
      version: "4.0.0",
    };
    const search = vi.fn(async () => [sampleResult] as readonly SearchResult[]);
    server = createMcpServer(search, undefined, {
      libraryName: "effect",
      libraryVersion: "4.x",
      libraryDescription: "Functional TypeScript library",
      libraryKeywords: ["effect", "layer", "schema"],
      moduleHighlights: ["effect/Effect", "effect/Layer"],
    });
    client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    expect(client.getServerVersion()?.name).toBe("tsLibraryRag-effect");
    expect(client.getInstructions()).toContain("effect (v4.x)");
    expect(client.getInstructions()).toContain("Functional TypeScript library");

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "search_library_docs",
      "search_library_api",
    ]);
    expect(tools[0]?.description).toContain("effect (v4.x)");
    expect(tools[0]?.description).toContain("Keywords: effect, layer, schema");
    expect(tools[0]?.description).toContain("Modules: effect/Effect, effect/Layer");

    const docsResult = await client.callTool({
      name: "search_library_docs",
      arguments: { query: "How do Layers work?", limit: 3 },
    });
    expect(search).toHaveBeenCalledWith("How do Layers work?", 3, [
      "markdown-doc",
      "migration-guide",
      "example",
    ]);
    expect(docsResult.isError).not.toBe(true);
    const parsed = JSON.parse(
      (docsResult.content as [{ type: string; text: string }])[0].text,
    ) as Record<string, unknown>[];
    expect(parsed[0]).not.toHaveProperty("enrichedContent");
    expect(parsed[0]).toMatchObject({
      filePath: "src/Layer.ts",
      moduleName: "effect/Layer",
      symbolPath: "Layer",
    });

    await client.callTool({
      name: "search_library_api",
      arguments: { query: "Layer", limit: 5 },
    });
    expect(search).toHaveBeenCalledWith("Layer", 5, [
      "source-declaration",
      "example",
    ]);
  });

  it("returns search failures as MCP tool errors", async () => {
    server = createMcpServer(async () => {
      throw new Error("Qdrant unavailable");
    });
    client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      name: "search_library_api",
      arguments: { query: "Layer" },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Qdrant unavailable" },
    ]);
  });

  it("exposes relationship lookup, module listing, and file reading", async () => {
    const relationship = {
      direction: "outgoing",
      relation: "calls",
      sourceFile: "src/payments.ts",
      sourceSymbol: "processPayment",
      sourceQualifiedName: "processPayment",
      sourceKind: "function",
      targetFile: "src/charge.ts",
      targetSymbol: "chargeCard",
      targetQualifiedName: "chargeCard",
      targetKind: "function",
    } as const satisfies RelatedSymbol;
    const findRelated = vi.fn(async () => [relationship]);
    const listModules = vi.fn(async () => ({
      meta: {
        libraryName: "payments-sdk",
        libraryVersion: "1.2.3",
        knowledgeDir: "/tmp/payments-sdk",
        indexedAt: "2026-01-01T00:00:00.000Z",
      },
      modules: [
        {
          moduleName: "payments-sdk/payments",
          kind: "source-declaration",
          chunkCount: 4,
        },
      ],
    }));
    const readFile = vi.fn(async () => "1: export function processPayment() {}");

    server = createMcpServer(async () => [], findRelated, {
      listModules,
      readFile,
      libraryName: "payments-sdk",
    });
    client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "search_library_docs",
      "search_library_api",
      "find_library_relationships",
      "list_library_modules",
      "read_library_file",
    ]);

    const relResult = await client.callTool({
      name: "find_library_relationships",
      arguments: { symbol: "processPayment", limit: 5 },
    });
    expect(findRelated).toHaveBeenCalledWith("processPayment", 5);
    expect(relResult.isError).not.toBe(true);
    expect(relResult.content).toEqual([
      { type: "text", text: JSON.stringify([relationship]) },
    ]);

    const modResult = await client.callTool({
      name: "list_library_modules",
      arguments: {},
    });
    expect(listModules).toHaveBeenCalledTimes(1);
    expect(modResult.isError).not.toBe(true);

    const fileResult = await client.callTool({
      name: "read_library_file",
      arguments: { filePath: "src/payments.ts", startLine: 1, endLine: 1 },
    });
    expect(readFile).toHaveBeenCalledWith("src/payments.ts", 1, 1);
    expect(fileResult.content).toEqual([
      { type: "text", text: "1: export function processPayment() {}" },
    ]);
  });

  it("supports optional tool prefixing and exposes library://overview resource", async () => {
    server = createMcpServer(async () => [], undefined, {
      libraryName: "ts-pattern",
      libraryVersion: "5.x",
      libraryDescription: "Exhaustive pattern matching",
      toolPrefix: "ts_pattern",
      listModules: async () => ({
        meta: null,
        modules: [
          {
            moduleName: "ts-pattern",
            kind: "source-declaration",
            chunkCount: 10,
          },
        ],
      }),
    });
    client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "ts_pattern_search_library_docs",
      "ts_pattern_search_library_api",
      "ts_pattern_list_library_modules",
    ]);

    const resourceResult = await client.readResource({
      uri: "library://overview",
    });
    const overview = JSON.parse(
      (resourceResult.contents[0] as { text: string }).text,
    ) as { libraryName: string; modules: unknown[] };
    expect(overview.libraryName).toBe("ts-pattern");
    expect(overview.modules).toHaveLength(1);
  });

  it("validates file line ranges", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "rag-file-"));
    try {
      await writeFile(path.join(directory, "sample.ts"), "one\ntwo\nthree\n");
      await expect(
        readLibraryFileSafe(directory, "sample.ts", 3, 2),
      ).rejects.toThrow("endLine must be greater than or equal to startLine");
      await expect(
        readLibraryFileSafe(directory, "sample.ts", 2, 200),
      ).resolves.toBe("2: two\n3: three");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
