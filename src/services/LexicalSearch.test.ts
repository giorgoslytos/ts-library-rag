import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigProvider, Effect } from "effect";
import {
  LexicalSearch,
  LexicalSearchLayer,
  type LexicalDocument,
} from "./LexicalSearch.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("LexicalSearch", () => {
  it("finds split identifier terms and atomically replaces a file's entries", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "rag-lexical-db-"),
    );
    tempDirs.push(directory);
    const filePath = path.join(directory, "users.ts");
    const provider = ConfigProvider.fromUnknown({
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      CHAT_MODEL: "chat",
      EMBEDDING_MODEL: "embed",
      QDRANT_URL: "http://qdrant",
      QDRANT_COLLECTION: "test",
      LIBRARY_VERSION: "current",
      KNOWLEDGE_DIR: directory,
      RELATIONSHIPS_DIR: directory,
      CHUNK_SIZE: 1000,
      TOP_K: 4,
    });

    const document: LexicalDocument = {
      id: "get-user-by-id",
      filePath,
      moduleName: "users",
      kind: "source-declaration",
      symbolName: "getUserById",
      symbolPath: "UserRepository.getUserById",
      startLine: 10,
      endLine: 18,
      content: "Returns a user record by its identifier.",
      enrichedContent: "UserRepository.getUserById",
      version: "current",
    };

    const program = Effect.scoped(
      Effect.gen(function* () {
        const lexicalSearch = yield* LexicalSearch;
        yield* lexicalSearch.replaceFile(filePath, [document]);
        const results = yield* lexicalSearch.search("user ID lookup", 10);
        yield* lexicalSearch.replaceFile(filePath, [
          { ...document, id: "new-entry", symbolName: "createUser", content: "Create a user." },
        ]);
        const oldResults = yield* lexicalSearch.search("getUserById", 10);
        const newResults = yield* lexicalSearch.search("createUser", 10);
        const docEntry: LexicalDocument = {
          ...document,
          id: "doc-guide",
          filePath: "docs/user.md",
          kind: "markdown-doc",
          symbolName: "UserGuide",
          symbolPath: "UserGuide",
          content: "Guide for creating a user.",
        };
        yield* lexicalSearch.replaceFile("docs/user.md", [docEntry], "hash-doc");
        const apiOnly = yield* lexicalSearch.search("user", 10, [
          "source-declaration",
        ]);
        const docsOnly = yield* lexicalSearch.search("user", 10, [
          "markdown-doc",
        ]);
        yield* lexicalSearch.setLibraryMeta({
          libraryName: "acme",
          libraryVersion: "1.0.0",
          libraryDescription: "Acme helpers",
          libraryKeywords: ["acme", "utils"],
          moduleHighlights: ["acme", "acme/users"],
          relationshipAnalysisAvailable: true,
          knowledgeDir: directory,
          indexedAt: "2026-01-01T00:00:00.000Z",
        });
        const chunkHashes = yield* lexicalSearch.getFileChunkHashes(filePath);
        const meta = yield* lexicalSearch.getLibraryMeta();
        const modules = yield* lexicalSearch.listModules();
        return { results, oldResults, newResults, apiOnly, docsOnly, meta, modules, chunkHashes };
      }).pipe(
        Effect.provide(LexicalSearchLayer),
        Effect.provide(ConfigProvider.layer(provider)),
      ),
    );

    const { results, oldResults, newResults, apiOnly, docsOnly, meta, modules, chunkHashes } =
      await Effect.runPromise(program);
    expect(results).toEqual([expect.objectContaining({
      id: "get-user-by-id",
      symbolPath: "UserRepository.getUserById",
      startLine: 10,
      endLine: 18,
    })]);
    expect(oldResults.some((result) => result.id === "get-user-by-id")).toBe(
      false,
    );
    expect(newResults).toHaveLength(1);
    expect(apiOnly.every((item) => item.kind === "source-declaration")).toBe(true);
    expect(docsOnly.every((item) => item.kind === "markdown-doc")).toBe(true);
    expect(meta?.libraryName).toBe("acme");
    expect(meta?.libraryDescription).toBe("Acme helpers");
    expect(meta?.libraryKeywords).toEqual(["acme", "utils"]);
    expect(meta?.moduleHighlights).toEqual(["acme", "acme/users"]);
    expect(meta?.relationshipAnalysisAvailable).toBe(true);
    expect(chunkHashes.get("new-entry")).toBeDefined();
    expect(modules.length).toBeGreaterThanOrEqual(2);
  });
});
