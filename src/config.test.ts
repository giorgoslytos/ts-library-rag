import { ConfigProvider, Effect } from "effect";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AppConfig,
  applicationRoot,
  resolveConfiguredLibraryVersion,
  resolveQdrantCollectionName,
  resolveRelationshipsFile,
  resolveUserPath,
  validateExistingDirectory,
} from "./config.js";

const configProvider = (values: Record<string, unknown>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown({
    EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
    EMBEDDING_MODEL: "embed",
    QDRANT_URL: "http://qdrant",
    RELATIONSHIPS_DIR: "./.data",
    ...values,
  }));

describe("AppConfig", () => {
  it("fails when RELATIONSHIPS_DIR is missing", async () => {
    await expect(
      Effect.runPromise(
        AppConfig.pipe(
          Effect.provide(
            configProvider({
              RELATIONSHIPS_DIR: undefined,
            }),
          ),
        ),
      ),
    ).rejects.toThrow("RELATIONSHIPS_DIR");
  });

  it("loads RELATIONSHIPS_DIR and supports KNOWLEDGE_VERSION fallback", async () => {
    const config = await Effect.runPromise(
      AppConfig.pipe(
        Effect.provide(
          configProvider({
            RELATIONSHIPS_DIR: "./.data/effect",
            KNOWLEDGE_VERSION: "4.x",
          }),
        ),
      ),
    );

    expect(config.relationshipsDir).toBe("./.data/effect");
    await expect(
      Effect.runPromise(resolveConfiguredLibraryVersion(config)),
    ).resolves.toBe("4.x");
  });

  it("defaults and sanitizes the Qdrant collection using the directory and library version", async () => {
    const config = await Effect.runPromise(
      AppConfig.pipe(
        Effect.provide(
          configProvider({
            KNOWLEDGE_DIR: "./packages/fp-ts",
            QDRANT_COLLECTION: "",
            LIBRARY_VERSION: "2.16.x",
          }),
        ),
      ),
    );

    expect(config.qdrantCollection).toBe("fp-ts-2.16.x");
    expect(resolveQdrantCollectionName("./packages/ts pattern!", "2.16/x"))
      .toBe("ts-pattern-2.16-x");
    expect(
      resolveQdrantCollectionName(
        "./packages/ts-pattern",
        "2.16.x",
        "custom collection!",
      ),
    ).toBe("custom-collection");
  });

  it("resolves relationship database files from normalized existing directories", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-db-dir-"));
    try {
      const relativeDir = path.relative(applicationRoot, tempDir);
      await expect(
        Effect.runPromise(
          resolveRelationshipsFile(`"${relativeDir}"`, "search.sqlite"),
        ),
      ).resolves.toBe(path.join(tempDir, "search.sqlite"));
      await expect(
        Effect.runPromise(resolveRelationshipsFile("''", "search.sqlite")),
      ).rejects.toThrow("RELATIONSHIPS_DIR must not be empty");
      await expect(
        Effect.runPromise(
          resolveRelationshipsFile(
            path.join(tempDir, "missing"),
            "search.sqlite",
          ),
        ),
      ).rejects.toThrow("Directory does not exist");

      const filePath = path.join(tempDir, "not-a-directory");
      await fs.writeFile(filePath, "data", "utf8");
      await expect(
        Effect.runPromise(
          resolveRelationshipsFile(filePath, "search.sqlite"),
        ),
      ).rejects.toThrow("Path is not a directory");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves relative, quoted, and home-directory user paths", () => {
    const baseDir = path.resolve(os.tmpdir(), "workspace");
    expect(resolveUserPath("../effect", baseDir)).toBe(
      path.resolve(baseDir, "../effect"),
    );
    expect(resolveUserPath('"./packages/core"', baseDir)).toBe(
      path.resolve(baseDir, "packages/core"),
    );
    expect(resolveUserPath("~/data/effect", baseDir)).toBe(
      path.resolve(os.homedir(), "data/effect"),
    );
  });

  it("validates whether a directory exists and rejects missing or file paths", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-dir-check-"));
    try {
      await expect(
        Effect.runPromise(validateExistingDirectory(tempDir)),
      ).resolves.toBe(path.resolve(tempDir));
      await expect(
        Effect.runPromise(
          validateExistingDirectory(path.join(tempDir, "missing")),
        ),
      ).rejects.toThrow("Directory does not exist");

      const filePath = path.join(tempDir, "file.txt");
      await fs.writeFile(filePath, "hello", "utf8");
      await expect(
        Effect.runPromise(validateExistingDirectory(filePath)),
      ).rejects.toThrow("Path is not a directory");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
