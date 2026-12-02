import { Config, Effect, Option as O } from "effect";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
export const applicationRoot = fileURLToPath(new URL("../", import.meta.url));

export const resolveUserPath = (
  input: string,
  baseDir = process.env.INIT_CWD?.trim() || process.cwd(),
): string => {
  let cleaned = input.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (cleaned === "~") {
    return path.resolve(os.homedir());
  }
  if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    return path.resolve(os.homedir(), cleaned.slice(2));
  }
  return path.resolve(baseDir, cleaned);
};

const sanitizeQdrantCollectionName = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 255)
    .replace(/[^A-Za-z0-9]+$/, "");

const resolveConfiguredVersionValue = (config: {
  readonly libraryVersion: string;
  readonly knowledgeVersion: string;
}): string => {
  const lib = config.libraryVersion.trim();
  if (lib.length > 0 && lib !== "current") return lib;
  const knowledge = config.knowledgeVersion.trim();
  if (knowledge.length > 0 && knowledge !== "current") return knowledge;
  return lib || knowledge;
};

export const resolveQdrantCollectionName = (
  knowledgeDirectory: string,
  libraryVersion = "",
  configuredCollection = "",
): string => {
  const defaultName = [
    path.basename(resolveUserPath(knowledgeDirectory)),
    libraryVersion.trim(),
  ].filter((part) => part.length > 0).join("-");
  return sanitizeQdrantCollectionName(configuredCollection.trim() || defaultName) ||
    "ts_library";
};

export const validateExistingDirectory = (
  directory: string,
): Effect.Effect<string, Error> => {
  const resolved = path.resolve(directory);
  return Effect.tryPromise({
    try: () => fs.stat(resolved),
    catch: (cause) =>
      new Error(`Directory does not exist: ${resolved}`, { cause }),
  }).pipe(
    Effect.flatMap((stats) =>
      stats.isDirectory()
        ? Effect.succeed(resolved)
        : Effect.fail(new Error(`Path is not a directory: ${resolved}`)),
    ),
  );
};

export const resolveRelationshipsFile = (
  relationshipsDir: string,
  fileName: string,
): Effect.Effect<string, Error> => {
  const trimmed = relationshipsDir.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (unquoted.length === 0) {
    return Effect.fail(new Error("RELATIONSHIPS_DIR must not be empty"));
  }
  const baseDir = resolveUserPath(unquoted, applicationRoot);
  return validateExistingDirectory(baseDir).pipe(
    Effect.map((resolvedDir) => path.join(resolvedDir, fileName)),
  );
};

export const AppConfig = Config.all({
  // OpenAI-compatible embedding and chat provider
  embeddingProviderUrl: Config.String("EMBEDDING_PROVIDER_URL"),
  embeddingApiKey: Config.String("EMBEDDING_API_KEY").pipe(
    Config.withDefault(""),
  ),
  chatModel: Config.String("CHAT_MODEL").pipe(Config.withDefault("")),
  embedModel: Config.String("EMBEDDING_MODEL"),
  embeddingBatchSize: Config.Number("EMBEDDING_BATCH_SIZE").pipe(
    Config.withDefault(64),
  ),
  embeddingConcurrency: Config.Number("EMBEDDING_CONCURRENCY").pipe(
    Config.withDefault(2),
  ),
  embeddingMaxBatchTokens: Config.Number("EMBEDDING_MAX_BATCH_TOKENS").pipe(
    Config.withDefault(16384),
  ),
  embeddingQueryPrefix: Config.String("EMBEDDING_QUERY_PREFIX").pipe(
    Config.withDefault("search_query"),
  ),
  embeddingDocumentPrefix: Config.String("EMBEDDING_DOCUMENT_PREFIX").pipe(
    Config.withDefault("search_document"),
  ),

  // Qdrant
  qdrantUrl: Config.String("QDRANT_URL"),
  qdrantCollection: Config.option(Config.String("QDRANT_COLLECTION")),

  // Library Knowledge Base
  libraryVersion: Config.String("LIBRARY_VERSION").pipe(Config.withDefault("")),
  knowledgeVersion: Config.String("KNOWLEDGE_VERSION").pipe(
    Config.withDefault(""),
  ),
  libraryDescription: Config.String("LIBRARY_DESCRIPTION").pipe(
    Config.withDefault(""),
  ),
  libraryKeywords: Config.String("LIBRARY_KEYWORDS").pipe(
    Config.withDefault(""),
  ),
  knowledgeDir: Config.String("KNOWLEDGE_DIR").pipe(Config.withDefault(".")),
  ignoreGlobs: Config.String("IGNORE_GLOBS").pipe(Config.withDefault("")),

  // MCP Presentation
  mcpServerName: Config.String("MCP_SERVER_NAME").pipe(Config.withDefault("")),
  mcpToolPrefix: Config.String("MCP_TOOL_PREFIX").pipe(Config.withDefault("")),

  // RAG / Chunking Parameters (parsed as Numbers)
  chunkSize: Config.Number("CHUNK_SIZE").pipe(Config.withDefault(1000)),
  chunkOverlap: Config.Number("CHUNK_OVERLAP").pipe(Config.withDefault(0)),
  topK: Config.Number("TOP_K").pipe(Config.withDefault(4)),
  relationshipsDir: Config.String("RELATIONSHIPS_DIR"),
}).pipe(
  Config.map((config) => {
    const libraryVersion = resolveConfiguredVersionValue(config);
    const configuredCollection = O.getOrElse(
      config.qdrantCollection,
      () => "",
    );
    return {
      ...config,
      qdrantCollection: resolveQdrantCollectionName(
        config.knowledgeDir,
        libraryVersion,
        configuredCollection,
      ),
    };
  }),
);

export const resolveConfiguredLibraryVersion = (config: {
  readonly libraryVersion: string;
  readonly knowledgeVersion: string;
}): Effect.Effect<string> =>
  Effect.sync(() => resolveConfiguredVersionValue(config) || "current");
