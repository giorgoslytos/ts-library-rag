import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigProvider, Effect, Layer, Option as O } from "effect";
import { DocumentChunk } from "../domain/DocumentChunk.js";
import { Chunker } from "./Chunker.js";
import { Embeddings } from "./Embeddings.js";
import { Indexer, IndexerLayer } from "./Indexer.js";
import { LexicalSearch } from "./LexicalSearch.js";
import { Qdrant } from "./Qdrant.js";
import { RelationshipGraph } from "./RelationshipGraph.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("Indexer", () => {
  it("batches embedding across files and upserts the resulting chunks", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rag-indexer-"));
    tempDirs.push(directory);
    const libraryDirectory = path.join(directory, "effect");
    const documentation = path.join(libraryDirectory, "documentation");
    await fs.mkdir(documentation, { recursive: true });
    await fs.mkdir(path.join(libraryDirectory, "source"));
    const fileCount = 64;
    await Promise.all(
      Array.from({ length: fileCount }, (_, index) =>
        fs.writeFile(
          path.join(documentation, `guide-${index}.md`),
          `# Guide ${index}\nText`,
        ),
      ),
    );
    const source = path.join(libraryDirectory, "source");
    const acceptedFiles = [
      "index.d.ts",
      "index.ts",
      "index.tsx",
      "index.js",
      "index.jsx",
      "index.mts",
      "index.cts",
      "package.json",
      "guide.mdx",
    ];
    await Promise.all(
      acceptedFiles.map((fileName) =>
        fs.writeFile(path.join(source, fileName), "{}"),
      ),
    );
    await fs.writeFile(path.join(documentation, "CHANGELOG.md"), "ignored");
    await fs.writeFile(path.join(source, "changelog.md"), "ignored");
    const unrelated = path.join(directory, "effect-website", "blog");
    await fs.mkdir(unrelated, { recursive: true });
    await Promise.all(
      ["post.astro", "data.json", "notes.txt", "image.svg"].map((fileName) =>
        fs.writeFile(path.join(unrelated, fileName), "ignored"),
      ),
    );
    await fs.writeFile(path.join(source, "config.json"), "{}");
    await fs.writeFile(path.join(source, "README.txt"), "ignored");

    const chunkCalls: string[] = [];
    const analyzeCalls: string[][] = [];
    const deleteCalls: string[] = [];
    const lexicalUpdates: Array<{ filePath: string; count: number }> = [];
    const upsertCalls: unknown[][] = [];
    let activeEmbeddingRequests = 0;
    let maxConcurrentEmbeddingRequests = 0;

    const chunkerLayer = Layer.succeed(Chunker, Chunker.of({
      analyzeRelationships: (files) => {
        analyzeCalls.push([...files]);
        return Effect.succeed([]);
      },
      chunkDocument: (doc) => {
        chunkCalls.push(doc.filePath);
        const moduleName = path.basename(doc.filePath, path.extname(doc.filePath));
        return Effect.succeed([
          new DocumentChunk({
            id: moduleName,
            filePath: doc.filePath,
            moduleName,
            kind: "markdown-doc",
            symbolName: O.some(moduleName),
            symbolPath: moduleName,
            startLine: 1,
            endLine: 1,
            content: doc.content,
            enrichedContent: `File: ${moduleName}\n\n${doc.content}`,
          }),
        ]);
      },
    }));
    const embeddingBatches: string[][] = [];
    const embeddingsLayer = Layer.succeed(Embeddings, Embeddings.of({
      embedQuery: () => Effect.succeed([1, 2, 3]),
      embedDocument: () => Effect.succeed([1, 2, 3]),
      embedDocuments: (texts) => {
        embeddingBatches.push([...texts]);
        return Effect.promise(async () => {
          activeEmbeddingRequests += 1;
          maxConcurrentEmbeddingRequests = Math.max(
            maxConcurrentEmbeddingRequests,
            activeEmbeddingRequests,
          );
          await new Promise((resolve) => setTimeout(resolve, 5));
          activeEmbeddingRequests -= 1;
          return texts.map(() => [1, 2, 3]);
        });
      },
    }));
    const qdrantLayer = Layer.succeed(Qdrant, Qdrant.of({
      ensureAvailable: () => Effect.succeed(undefined),
      initializeCollection: () => Effect.succeed(undefined),
      deletePointsByFile: (filePath) => {
        deleteCalls.push(filePath);
        return Effect.succeed(undefined);
      },
      deletePointsByFiles: (filePaths) => {
        deleteCalls.push(...filePaths);
        return Effect.succeed(undefined);
      },
      deletePointsByIds: () => Effect.succeed(undefined),
      upsertPoints: (points) => {
        upsertCalls.push([...points]);
        return Effect.succeed(undefined);
      },
      searchPoints: () => Effect.succeed([]),
    }));
    const graphEdges: unknown[][] = [];
    const relationshipGraphLayer = Layer.succeed(
      RelationshipGraph,
      RelationshipGraph.of({
        replaceAll: (relationships) => {
          graphEdges.push([...relationships]);
          return Effect.succeed(undefined);
        },
        findRelated: () => Effect.succeed([]),
      }),
    );
    const lexicalSearchLayer = Layer.succeed(
      LexicalSearch,
      LexicalSearch.of({
        replaceFile: (filePath, documents) => {
          lexicalUpdates.push({ filePath, count: documents.length });
          return Effect.succeed(undefined);
        },
        replaceFiles: (updates) => {
          for (const update of updates) {
            lexicalUpdates.push({
              filePath: update.filePath,
              count: update.documents.length,
            });
          }
          return Effect.succeed(undefined);
        },
        deleteFile: () => Effect.succeed(undefined),
        getIndexedFiles: () => Effect.succeed(new Map()),
        getFileChunkHashes: () => Effect.succeed(new Map()),
        setLibraryMeta: () => Effect.succeed(undefined),
        getLibraryMeta: () => Effect.succeed(null),
        listModules: () => Effect.succeed([]),
        search: () => Effect.succeed([]),
      }),
    );

    const provider = ConfigProvider.fromUnknown({
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      CHAT_MODEL: "chat",
      EMBEDDING_MODEL: "embed",
      EMBEDDING_BATCH_SIZE: 16,
      EMBEDDING_CONCURRENCY: 4,
      QDRANT_URL: "http://qdrant",
      QDRANT_COLLECTION: "test",
      LIBRARY_VERSION: "current",
      KNOWLEDGE_DIR: directory,
      RELATIONSHIPS_DIR: directory,
      CHUNK_SIZE: 1000,
      TOP_K: 4,
    });

    const program = Effect.gen(function* () {
      const indexer = yield* Indexer;
      return yield* indexer.indexKnowledge();
    }).pipe(
      Effect.provide(IndexerLayer),
      Effect.provide(chunkerLayer),
      Effect.provide(embeddingsLayer),
      Effect.provide(lexicalSearchLayer),
      Effect.provide(qdrantLayer),
      Effect.provide(relationshipGraphLayer),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    const result = await Effect.runPromise(program);
    const expectedFileCount = fileCount + acceptedFiles.length;
    const normalizedChunkCalls = chunkCalls.map((filePath) =>
      filePath.replaceAll("\\", "/"),
    );

    expect(result).toEqual({
      fileCount: expectedFileCount,
      skippedFileCount: 0,
      chunkCount: expectedFileCount,
      relationshipCount: 0,
      relationshipAnalysisAvailable: true,
    });
    expect(chunkCalls).toHaveLength(expectedFileCount);
    expect(normalizedChunkCalls).toContain(
      path.join(source, "package.json").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).toContain(
      path.join(source, "index.d.ts").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(source, "config.json").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(source, "README.txt").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(documentation, "CHANGELOG.md").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(source, "changelog.md").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(unrelated, "post.astro").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(unrelated, "data.json").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(unrelated, "notes.txt").replaceAll("\\", "/"),
    );
    expect(normalizedChunkCalls).not.toContain(
      path.join(unrelated, "image.svg").replaceAll("\\", "/"),
    );
    expect(embeddingBatches).toHaveLength(5);
    expect(errorSpy.mock.calls.flat().join("\n")).toContain(
      "Creating embeddings from effect/documentation...",
    );
    expect(embeddingBatches.map((batch) => batch.length)).toEqual([
      16,
      16,
      16,
      16,
      9,
    ]);
    expect(maxConcurrentEmbeddingRequests).toBe(4);
    expect(analyzeCalls).toHaveLength(1);
    expect(deleteCalls).toHaveLength(0);
    expect(lexicalUpdates).toHaveLength(expectedFileCount);
    expect(lexicalUpdates.every((update) => update.count === 1)).toBe(true);
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0]).toHaveLength(expectedFileCount);
    expect(
      upsertCalls[0].every(
        (point) => !Object.prototype.hasOwnProperty.call(point.payload, "enrichedContent"),
      ),
    ).toBe(true);
    expect(graphEdges).toEqual([[]]);
  });

  it("fails when no supported files exist before embedding", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rag-indexer-"));
    tempDirs.push(directory);

    let embedCalls = 0;
    const provider = ConfigProvider.fromUnknown({
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      EMBEDDING_MODEL: "embed",
      QDRANT_URL: "http://qdrant",
      QDRANT_COLLECTION: "test",
      KNOWLEDGE_DIR: directory,
      RELATIONSHIPS_DIR: directory,
    });
    const program = Effect.gen(function* () {
      const indexer = yield* Indexer;
      return yield* indexer.indexKnowledge();
    }).pipe(
      Effect.provide(IndexerLayer),
      Effect.provide(Layer.succeed(Chunker, Chunker.of({
        analyzeRelationships: () => Effect.succeed([]),
        chunkDocument: () => Effect.succeed([]),
      }))),
      Effect.provide(Layer.succeed(Embeddings, Embeddings.of({
        embedQuery: () => Effect.succeed([]),
        embedDocument: () => {
          embedCalls += 1;
          return Effect.succeed([1]);
        },
        embedDocuments: (texts) => Effect.succeed(texts.map(() => [1])),
      }))),
      Effect.provide(Layer.succeed(LexicalSearch, LexicalSearch.of({
        replaceFile: () => Effect.succeed(undefined),
        replaceFiles: () => Effect.succeed(undefined),
        deleteFile: () => Effect.succeed(undefined),
        getIndexedFiles: () => Effect.succeed(new Map()),
        getFileChunkHashes: () => Effect.succeed(new Map()),
        setLibraryMeta: () => Effect.succeed(undefined),
        getLibraryMeta: () => Effect.succeed(null),
        listModules: () => Effect.succeed([]),
        search: () => Effect.succeed([]),
      }))),
      Effect.provide(Layer.succeed(Qdrant, Qdrant.of({
        ensureAvailable: () => Effect.succeed(undefined),
        initializeCollection: () => Effect.succeed(undefined),
        deletePointsByFile: () => Effect.succeed(undefined),
        deletePointsByFiles: () => Effect.succeed(undefined),
        deletePointsByIds: () => Effect.succeed(undefined),
        upsertPoints: () => Effect.succeed(undefined),
        searchPoints: () => Effect.succeed([]),
      }))),
      Effect.provide(Layer.succeed(RelationshipGraph, RelationshipGraph.of({
        replaceAll: () => Effect.succeed(undefined),
        findRelated: () => Effect.succeed([]),
      }))),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    await expect(Effect.runPromise(program)).rejects.toMatchObject({
      message: `No supported documentation or source files found in ${directory}`,
    });
    expect(embedCalls).toBe(0);
  });

  it("skips unchanged files and removes stale files on incremental re-index", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rag-indexer-inc-"));
    tempDirs.push(directory);
    await fs.mkdir(path.join(directory, "src"));
    const keptFile = path.join(directory, "src", "index.ts");
    const keptContent = "export const ok = true;\n";
    await fs.writeFile(keptFile, keptContent, "utf8");

    const keptHash = crypto.createHash("sha256").update(keptContent).digest("hex");
    const staleFile = path.join(directory, "src", "removed.ts");

    const deletedQdrant: string[] = [];
    const deletedLexical: string[] = [];
    let chunked = 0;

    const provider = ConfigProvider.fromUnknown({
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      EMBEDDING_MODEL: "embed",
      QDRANT_URL: "http://qdrant",
      QDRANT_COLLECTION: "test",
      KNOWLEDGE_DIR: directory,
      RELATIONSHIPS_DIR: directory,
    });

    const program = Effect.gen(function* () {
      const indexer = yield* Indexer;
      return yield* indexer.indexKnowledge();
    }).pipe(
      Effect.provide(IndexerLayer),
      Effect.provide(Layer.succeed(Chunker, Chunker.of({
        analyzeRelationships: () => Effect.succeed([]),
        chunkDocument: () => {
          chunked += 1;
          return Effect.succeed([]);
        },
      }))),
      Effect.provide(Layer.succeed(Embeddings, Embeddings.of({
        embedQuery: () => Effect.succeed([1]),
        embedDocument: () => Effect.succeed([1]),
        embedDocuments: (texts) => Effect.succeed(texts.map(() => [1])),
      }))),
      Effect.provide(Layer.succeed(LexicalSearch, LexicalSearch.of({
        replaceFile: () => Effect.succeed(undefined),
        replaceFiles: () => Effect.succeed(undefined),
        deleteFile: (filePath) => {
          deletedLexical.push(filePath);
          return Effect.succeed(undefined);
        },
        getIndexedFiles: () =>
          Effect.succeed(
            new Map([
              [keptFile, keptHash],
              [staleFile, "old-hash"],
            ]),
          ),
        getFileChunkHashes: () => Effect.succeed(new Map()),
        setLibraryMeta: () => Effect.succeed(undefined),
        getLibraryMeta: () => Effect.succeed(null),
        listModules: () => Effect.succeed([]),
        search: () => Effect.succeed([]),
      }))),
      Effect.provide(Layer.succeed(Qdrant, Qdrant.of({
        ensureAvailable: () => Effect.succeed(undefined),
        initializeCollection: () => Effect.succeed(undefined),
        deletePointsByFile: (filePath) => {
          deletedQdrant.push(filePath);
          return Effect.succeed(undefined);
        },
        deletePointsByFiles: (filePaths) => {
          deletedQdrant.push(...filePaths);
          return Effect.succeed(undefined);
        },
        deletePointsByIds: () => Effect.succeed(undefined),
        upsertPoints: () => Effect.succeed(undefined),
        searchPoints: () => Effect.succeed([]),
      }))),
      Effect.provide(Layer.succeed(RelationshipGraph, RelationshipGraph.of({
        replaceAll: () => Effect.succeed(undefined),
        findRelated: () => Effect.succeed([]),
      }))),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    const result = await Effect.runPromise(program);
    expect(result).toEqual({
      fileCount: 1,
      skippedFileCount: 1,
      chunkCount: 0,
      relationshipCount: 0,
      relationshipAnalysisAvailable: true,
    });
    expect(chunked).toBe(0);
    expect(deletedQdrant).toEqual([staleFile]);
    expect(deletedLexical).toEqual([staleFile]);
  });

  it("reuses unchanged chunk embeddings when a file is modified", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rag-indexer-chunk-reuse-"));
    tempDirs.push(directory);
    await fs.mkdir(path.join(directory, "src"));
    const modFile = path.join(directory, "src", "mod.ts");
    await fs.writeFile(modFile, "export const a = 1;\nexport const b = 2;\n", "utf8");

    const unchangedEnriched = "unchanged enriched";
    const unchangedHash = crypto
      .createHash("sha256")
      .update(`current\0${unchangedEnriched}`)
      .digest("hex");

    const embeddedInputs: string[] = [];
    const deletedPointIds: string[] = [];
    const deletedFiles: string[] = [];

    const provider = ConfigProvider.fromUnknown({
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      EMBEDDING_MODEL: "embed",
      QDRANT_URL: "http://qdrant",
      QDRANT_COLLECTION: "test",
      KNOWLEDGE_DIR: directory,
      RELATIONSHIPS_DIR: directory,
    });

    const program = Effect.gen(function* () {
      const indexer = yield* Indexer;
      return yield* indexer.indexKnowledge();
    }).pipe(
      Effect.provide(IndexerLayer),
      Effect.provide(Layer.succeed(Chunker, Chunker.of({
        analyzeRelationships: () => Effect.succeed([]),
        chunkDocument: (doc) =>
          Effect.succeed([
            new DocumentChunk({
              id: "chunk-keep",
              filePath: doc.filePath,
              moduleName: "mod",
              kind: "source-declaration",
              symbolName: O.some("a"),
              symbolPath: "a",
              startLine: 1,
              endLine: 1,
              content: "export const a = 1;",
              enrichedContent: unchangedEnriched,
            }),
            new DocumentChunk({
              id: "chunk-new",
              filePath: doc.filePath,
              moduleName: "mod",
              kind: "source-declaration",
              symbolName: O.some("b"),
              symbolPath: "b",
              startLine: 2,
              endLine: 2,
              content: "export const b = 2;",
              enrichedContent: "new enriched",
            }),
          ]),
      }))),
      Effect.provide(Layer.succeed(Embeddings, Embeddings.of({
        embedQuery: () => Effect.succeed([1]),
        embedDocument: () => Effect.succeed([1]),
        embedDocuments: (texts) => {
          embeddedInputs.push(...texts);
          return Effect.succeed(texts.map(() => [1]));
        },
      }))),
      Effect.provide(Layer.succeed(LexicalSearch, LexicalSearch.of({
        replaceFile: () => Effect.succeed(undefined),
        replaceFiles: () => Effect.succeed(undefined),
        deleteFile: () => Effect.succeed(undefined),
        getIndexedFiles: () => Effect.succeed(new Map([[modFile, "old-file-hash"]])),
        getFileChunkHashes: () =>
          Effect.succeed(
            new Map([
              ["chunk-keep", unchangedHash],
              ["chunk-removed", "removed-hash"],
            ]),
          ),
        setLibraryMeta: () => Effect.succeed(undefined),
        getLibraryMeta: () => Effect.succeed(null),
        listModules: () => Effect.succeed([]),
        search: () => Effect.succeed([]),
      }))),
      Effect.provide(Layer.succeed(Qdrant, Qdrant.of({
        ensureAvailable: () => Effect.succeed(undefined),
        initializeCollection: () => Effect.succeed(undefined),
        deletePointsByFile: (filePath) => {
          deletedFiles.push(filePath);
          return Effect.succeed(undefined);
        },
        deletePointsByFiles: (filePaths) => {
          deletedFiles.push(...filePaths);
          return Effect.succeed(undefined);
        },
        deletePointsByIds: (ids) => {
          deletedPointIds.push(...ids);
          return Effect.succeed(undefined);
        },
        upsertPoints: () => Effect.succeed(undefined),
        searchPoints: () => Effect.succeed([]),
      }))),
      Effect.provide(Layer.succeed(RelationshipGraph, RelationshipGraph.of({
        replaceAll: () => Effect.succeed(undefined),
        findRelated: () => Effect.succeed([]),
      }))),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    const result = await Effect.runPromise(program);
    expect(result.chunkCount).toBe(2);
    expect(embeddedInputs).toEqual(["new enriched"]);
    expect(deletedFiles).toEqual([]);
    expect(deletedPointIds).toHaveLength(1);
  });
});
