import { describe, expect, it } from "vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { Embeddings } from "./Embeddings.js";
import { LexicalSearch } from "./LexicalSearch.js";
import { Qdrant } from "./Qdrant.js";
import { Search, SearchLayer } from "./Search.js";

describe("Search", () => {
  it("embeds a query and maps Qdrant matches to search results", async () => {
    let searchedLimit = 0;
    let lexicalQuery = "";
    let lexicalLimit = 0;

    const provider = ConfigProvider.fromUnknown({
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      CHAT_MODEL: "chat",
      EMBEDDING_MODEL: "embed",
      QDRANT_URL: "http://qdrant",
      QDRANT_COLLECTION: "test",
      LIBRARY_VERSION: "current",
      KNOWLEDGE_DIR: "./knowledge",
      RELATIONSHIPS_DIR: "./.data",
      CHUNK_SIZE: 1000,
      TOP_K: 4,
    });

    const embeddingsLayer = Layer.succeed(
      Embeddings,
      Embeddings.of({
        embedQuery: () => Effect.succeed([0.1, 0.2]),
        embedDocument: () => Effect.succeed([0.1, 0.2]),
        embedDocuments: (texts) =>
          Effect.succeed(texts.map(() => [0.1, 0.2])),
      }),
    );
    const qdrantLayer = Layer.succeed(
      Qdrant,
      Qdrant.of({
        ensureAvailable: () => Effect.succeed(undefined),
        initializeCollection: () => Effect.succeed(undefined),
        upsertPoints: () => Effect.succeed(undefined),
        deletePointsByFile: () => Effect.succeed(undefined),
        deletePointsByFiles: () => Effect.succeed(undefined),
        deletePointsByIds: () => Effect.succeed(undefined),
        searchPoints: (_vector, limit) => {
          searchedLimit = limit;
          return Effect.succeed([
            {
              id: "vector-shared",
              score: 0.93,
              payload: {
                filePath: "docs/layer.md",
                moduleName: "Layer",
                kind: "markdown-doc",
                symbolName: "Layer",
                symbolPath: "Layer",
                startLine: 3,
                endLine: 8,
                content: "Layer documentation",
                version: "4.x",
              },
            },
            {
              id: "vector-only",
              score: 0.89,
              payload: {
                filePath: "src/layer.ts",
                moduleName: "layer",
                kind: "source-declaration",
                symbolName: "Layer",
                symbolPath: "Layer",
                startLine: 10,
                endLine: 18,
                content: "export class Layer {}",
                version: "4.x",
              },
            },
          ]);
        },
      }),
    );
    const lexicalSearchLayer = Layer.succeed(
      LexicalSearch,
      LexicalSearch.of({
        replaceFile: () => Effect.succeed(undefined),
        replaceFiles: () => Effect.succeed(undefined),
        deleteFile: () => Effect.succeed(undefined),
        getIndexedFiles: () => Effect.succeed(new Map()),
        getFileChunkHashes: () => Effect.succeed(new Map()),
        setLibraryMeta: () => Effect.succeed(undefined),
        getLibraryMeta: () => Effect.succeed(null),
        listModules: () => Effect.succeed([]),
        search: (query, limit) => {
          lexicalQuery = query;
          lexicalLimit = limit;
          return Effect.succeed([
            {
              id: "shared",
              filePath: "docs/layer.md",
              moduleName: "Layer",
              kind: "markdown-doc",
              symbolName: "Layer",
              symbolPath: "Layer",
              startLine: 3,
              endLine: 8,
              content: "Layer documentation",
              enrichedContent: "File: docs/layer.md\n\nLayer documentation",
              version: "4.x",
            },
            {
              id: "lexical-only",
              filePath: "src/inject.ts",
              moduleName: "inject",
              kind: "source-declaration",
              symbolName: "inject",
              symbolPath: "inject",
              startLine: 4,
              endLine: 9,
              content: "export const inject = () => Layer;",
              enrichedContent: "inject function",
              version: "4.x",
            },
          ]);
        },
      }),
    );

    const program = Effect.gen(function* () {
      const search = yield* Search;
      return yield* search.search("dependency injection");
    }).pipe(
      Effect.provide(SearchLayer),
      Effect.provide(embeddingsLayer),
      Effect.provide(qdrantLayer),
      Effect.provide(lexicalSearchLayer),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    const results = await Effect.runPromise(program);

    expect(searchedLimit).toBe(20);
    expect(lexicalLimit).toBe(20);
    expect(lexicalQuery).toBe("dependency injection");
    expect(results).toHaveLength(3);
    expect(results[0]?.filePath).toBe("docs/layer.md");
    expect(results[0]?.score).toBeCloseTo(2 / 61);
    expect(results[0]?.symbolName).toBe("Layer");
    expect(results[0]?.symbolPath).toBe("Layer");
    expect(results[0]?.startLine).toBe(3);
    expect(results[0]?.endLine).toBe(8);
    expect(results.map((result) => result.filePath)).toContain("src/inject.ts");
  });
});
