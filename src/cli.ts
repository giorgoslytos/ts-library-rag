import "dotenv/config";
import * as fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import * as readline from "node:readline/promises";
import * as path from "node:path";
import {
  Config,
  ConfigProvider,
  Console,
  Effect,
  Layer,
  Option as O,
  pipe,
} from "effect";
import {
  AppConfig,
  resolveQdrantCollectionName,
  resolveUserPath,
  validateExistingDirectory,
} from "./config.js";
import { Indexer, IndexerLayer } from "./services/Indexer.js";
import { ChunkerLayer } from "./services/Chunker.js";
import { EmbeddingsLayer } from "./services/Embeddings.js";
import { LexicalSearchLayer } from "./services/LexicalSearch.js";
import { OpenAIClientLayer } from "./services/OpenAIClient.js";
import { QdrantLayer } from "./services/Qdrant.js";
import { RelationshipGraphLayer } from "./services/RelationshipGraph.js";
import { Search, SearchLayer } from "./services/Search.js";
import { startMcpServer } from "./server.js";

type CliCommand =
  | { readonly mode: "index"; readonly directoryArg?: string }
  | { readonly mode: "interactive-index"; readonly directoryArg?: string }
  | { readonly mode: "search"; readonly query: string; readonly directoryArg?: string }
  | { readonly mode: "serve"; readonly directoryArg?: string }
  | { readonly mode: "auto"; readonly directoryArg?: string };

type DirectoryCompleter = (line: string) => Promise<[string[], string]>;

const completeDirectoryPaths: DirectoryCompleter = async (line) => {
  const quote = line.startsWith('"')
    ? '"'
    : line.startsWith("'")
      ? "'"
      : "";
  const inputPath = quote ? line.slice(1) : line;
  const hasTrailingSeparator =
    inputPath.endsWith(path.sep) || inputPath.endsWith("/");
  const parentInput = hasTrailingSeparator
    ? inputPath
    : path.dirname(inputPath);
  const prefix = hasTrailingSeparator ? "" : path.basename(inputPath);

  let entries: Dirent[];
  try {
    entries = await fs.readdir(
      resolveUserPath(parentInput || ".", process.cwd()),
      { withFileTypes: true },
    );
  } catch (cause) {
    const code =
      cause instanceof Error && "code" in cause ? cause.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return [[], line];
    throw cause;
  }

  const parentPrefix = hasTrailingSeparator
    ? inputPath
    : parentInput === "."
      ? ""
      : `${parentInput}${path.sep}`;
  const matches = entries
    .filter((entry) => {
      const matchesPrefix =
        process.platform === "win32"
          ? entry.name.toLowerCase().startsWith(prefix.toLowerCase())
          : entry.name.startsWith(prefix);
      return entry.isDirectory() && matchesPrefix;
    })
    .map((entry) => `${quote}${parentPrefix}${entry.name}${path.sep}`);
  return [matches, line];
};

const parseCliArgs = (argv: readonly string[]): CliCommand => {
  const [first, second] = argv;
  if (first === "interactive-index") {
    return second !== undefined
      ? { mode: "interactive-index", directoryArg: second }
      : { mode: "interactive-index" };
  }
  if (first === "index") {
    return second !== undefined
      ? { mode: "index", directoryArg: second }
      : { mode: "index" };
  }
  if (first === "serve") {
    return second !== undefined
      ? { mode: "serve", directoryArg: second }
      : { mode: "serve" };
  }
  if (first === "search") {
    const query = argv.slice(1).find((value) => value.trim().length > 0);
    if (!query) {
      throw new Error('Search mode requires a query, for example: search "How do Layers work?"');
    }
    const queryIndex = argv.indexOf(query);
    const directoryArg = argv.slice(queryIndex + 1).find((value) => value.trim().length > 0);
    return directoryArg
      ? { mode: "search", query, directoryArg }
      : { mode: "search", query };
  }
  return first !== undefined
    ? { mode: "auto", directoryArg: first }
    : { mode: "auto" };
};

const promptValidKnowledgeDirectory = async (
  defaultDirectory: string,
): Promise<string> => {
  while (true) {
    console.error(
      `Enter the library root directory to index or serve (Tab to complete directories)${defaultDirectory ? ` [${defaultDirectory}]` : ""}:`,
    );
    const terminal = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      completer: completeDirectoryPaths,
    });
    let answer: string;
    try {
      answer = await terminal.question("> ");
    } finally {
      terminal.close();
    }

    const selected = answer.trim() || defaultDirectory;
    const resolved = selected.length > 0 ? resolveUserPath(selected) : "";
    if (resolved.length === 0) {
      console.error("Knowledge directory cannot be empty.");
      continue;
    }

    try {
      return await Effect.runPromise(validateExistingDirectory(resolved));
    } catch (error) {
      console.error(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
};

const promptRelationshipsDirectory = async (): Promise<string> => {
  while (true) {
    const raw = await askInteractiveValue(
      "SQLite database directory (RELATIONSHIPS_DIR; Tab to complete directories)",
      undefined,
      completeDirectoryPaths,
    );
    if (raw.trim().length === 0) {
      console.error("RELATIONSHIPS_DIR cannot be empty.");
      continue;
    }
    const resolved = resolveUserPath(raw);
    try {
      const stats = await fs.stat(resolved);
      if (!stats.isDirectory()) {
        console.error(`Path is not a directory: ${resolved}`);
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(
          error instanceof Error ? error.message : String(error),
        );
        continue;
      }
    }
    return resolved;
  }
};

const resolveKnowledgeDirectory = (
  directoryArg?: string,
  promptForDirectory = false,
) =>
  Effect.gen(function* () {
    if (directoryArg && directoryArg.trim().length > 0) {
      return yield* validateExistingDirectory(resolveUserPath(directoryArg));
    }

    const configuredDirectory = yield* Config.String("KNOWLEDGE_DIR").pipe(
      Config.withDefault(""),
    );
    if (!process.stdin.isTTY) {
      if (!configuredDirectory) {
        return yield* Effect.fail(
          new Error(
            "KNOWLEDGE_DIR must be set (or a directory argument passed) when tsLibraryRag is started without an interactive terminal.",
          ),
        );
      }
      return yield* validateExistingDirectory(
        resolveUserPath(configuredDirectory),
      );
    }

    if (
      !promptForDirectory &&
      configuredDirectory &&
      configuredDirectory.trim().length > 0
    ) {
      return yield* validateExistingDirectory(
        resolveUserPath(configuredDirectory),
      );
    }

    const configuredDirectoryDefault = configuredDirectory.trim();
    return yield* Effect.tryPromise({
      try: () => promptValidKnowledgeDirectory(configuredDirectoryDefault),
      catch: (cause) =>
        new Error("Failed to read the knowledge directory.", { cause }),
    });
  });

const askInteractiveValue = async (
  label: string,
  defaultValue?: string,
  completer?: DirectoryCompleter,
): Promise<string> => {
  const terminal = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    completer,
  });
  try {
    const suffix = defaultValue ? ` [${defaultValue}]` : "";
    const answer = await terminal.question(`${label}${suffix}: `);
    return answer.trim() || defaultValue || "";
  } finally {
    terminal.close();
  }
};

const promptConfig = (knowledgeDirectory: string) => {
  return Config.all({
    embeddingProviderUrl: Config.String("EMBEDDING_PROVIDER_URL").pipe(
      Config.withDefault("http://127.0.0.1:1234/v1"),
    ),
    embeddingModel: Config.String("EMBEDDING_MODEL").pipe(
      Config.withDefault(""),
    ),
    embeddingApiKey: Config.String("EMBEDDING_API_KEY").pipe(
      Config.withDefault(""),
    ),
    chatModel: Config.String("CHAT_MODEL").pipe(Config.withDefault("")),
    qdrantUrl: Config.String("QDRANT_URL").pipe(
      Config.withDefault("http://127.0.0.1:6333"),
    ),
    qdrantCollection: Config.option(Config.String("QDRANT_COLLECTION")),
    libraryVersion: Config.String("LIBRARY_VERSION").pipe(
      Config.withDefault(""),
    ),
    relationshipsDir: Config.String("RELATIONSHIPS_DIR").pipe(
      Config.withDefault(""),
    ),
    chunkSize: Config.String("CHUNK_SIZE").pipe(Config.withDefault("1000")),
    chunkOverlap: Config.String("CHUNK_OVERLAP").pipe(Config.withDefault("0")),
    topK: Config.String("TOP_K").pipe(Config.withDefault("4")),
  });
};

const resolveInteractiveConfig = (knowledgeDirectory: string) =>
  Effect.gen(function* () {
    const current = yield* promptConfig(knowledgeDirectory);
    if (!process.stdin.isTTY) return {};

    return yield* Effect.tryPromise({
      try: async () => {
        const embeddingProviderUrl =
          current.embeddingProviderUrl.trim() ||
          await askInteractiveValue("Embedding provider URL", "http://127.0.0.1:1234/v1");
        const embeddingModel =
          current.embeddingModel.trim() || await askInteractiveValue("Embedding model");
        const embeddingApiKey = current.embeddingApiKey.trim() ||
          await askInteractiveValue("Embedding API key (optional)");
        const chatModel = current.chatModel.trim() ||
          await askInteractiveValue("Chat model (optional)");
        const qdrantUrl = current.qdrantUrl.trim() ||
          await askInteractiveValue("Qdrant URL", "http://127.0.0.1:6333");
        const chunkSize = current.chunkSize.trim() ||
          await askInteractiveValue("Chunk size", "1000");
        const chunkOverlap = current.chunkOverlap.trim() ||
          await askInteractiveValue("Chunk overlap", "0");
        const topK = current.topK.trim() ||
          await askInteractiveValue("Top K", "4");
        const libraryVersion = current.libraryVersion.trim() ||
          await askInteractiveValue("Library version (optional)");
        const relationshipsDir = current.relationshipsDir.trim()
          ? resolveUserPath(current.relationshipsDir)
          : await promptRelationshipsDirectory();
        const qdrantCollection = resolveQdrantCollectionName(
          knowledgeDirectory,
          libraryVersion,
          O.getOrElse(current.qdrantCollection, () => ""),
        );

        return {
          KNOWLEDGE_DIR: knowledgeDirectory,
          EMBEDDING_PROVIDER_URL: embeddingProviderUrl,
          EMBEDDING_MODEL: embeddingModel,
          EMBEDDING_API_KEY: embeddingApiKey,
          CHAT_MODEL: chatModel,
          QDRANT_URL: qdrantUrl,
          QDRANT_COLLECTION: qdrantCollection,
          LIBRARY_VERSION: libraryVersion,
          RELATIONSHIPS_DIR: relationshipsDir,
          CHUNK_SIZE: chunkSize,
          CHUNK_OVERLAP: chunkOverlap,
          TOP_K: topK,
        };
      },
      catch: (cause) => new Error("Failed to configure tsLibraryRag.", { cause }),
    });
  });

const persistEnv = async (env: NodeJS.ProcessEnv): Promise<void> => {
  const envPath = path.join(process.cwd(), ".env");
  const keys = [
    "KNOWLEDGE_DIR",
    "EMBEDDING_PROVIDER_URL",
    "EMBEDDING_MODEL",
    "EMBEDDING_API_KEY",
    "CHAT_MODEL",
    "QDRANT_URL",
    "QDRANT_COLLECTION",
    "LIBRARY_VERSION",
    "RELATIONSHIPS_DIR",
    "CHUNK_SIZE",
    "CHUNK_OVERLAP",
    "TOP_K",
  ];
  let content = "";
  try {
    content = await fs.readFile(envPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  for (const key of keys) {
    const value = env[key]?.trim();
    if (!value) continue;
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const line = `${key}=${value}`;
    if (new RegExp(`^${escapedKey}=.*$`, "m").test(content)) {
      content = content.replace(new RegExp(`^${escapedKey}=.*$`, "m"), line);
    } else {
      content = `${content.trimEnd()}${content.trimEnd() ? "\n" : ""}${line}\n`;
    }
  }
  await fs.writeFile(envPath, content, "utf8");
};

const indexKnowledge = (configLayer: Layer.Layer<never>) => {
  const openAiLayer = OpenAIClientLayer.pipe(Layer.provide(configLayer));
  const chunkerLayer = ChunkerLayer.pipe(Layer.provide(configLayer));
  const embeddingsLayer = EmbeddingsLayer.pipe(
    Layer.provide(openAiLayer),
    Layer.provide(configLayer),
  );
  const lexicalLayer = LexicalSearchLayer.pipe(Layer.provide(configLayer));
  const qdrantLayer = QdrantLayer.pipe(Layer.provide(configLayer));
  const graphLayer = RelationshipGraphLayer.pipe(Layer.provide(configLayer));

  const indexerLayer = IndexerLayer.pipe(
    Layer.provide(chunkerLayer),
    Layer.provide(embeddingsLayer),
    Layer.provide(lexicalLayer),
    Layer.provide(qdrantLayer),
    Layer.provide(graphLayer),
    Layer.provide(configLayer),
  );

  const program = Effect.gen(function* () {
    const indexer = yield* Indexer;
    return yield* indexer.indexKnowledge();
  });

  return Effect.scoped(pipe(program, Effect.provide(indexerLayer)));
};

const runIndex = (knowledgeDirectory: string, configLayer: Layer.Layer<never>) =>
  Effect.gen(function* () {
    const { qdrantCollection } = yield* AppConfig;
    yield* Console.error(
      `Indexing library knowledge from ${knowledgeDirectory} (collection: ${qdrantCollection})...`,
    );

    const result = yield* indexKnowledge(configLayer);
    const updatedFileCount = Math.max(0, result.fileCount - result.skippedFileCount);
    yield* Console.error(
      `Indexed ${result.chunkCount} chunks from ${updatedFileCount} updated files (${result.skippedFileCount} unchanged skipped).`,
    );
    if (result.relationshipAnalysisAvailable) {
      yield* Console.error(
        `Built a relationship graph with ${result.relationshipCount} relationships.`,
      );
    } else {
      yield* Console.error(
        "No TypeScript source found; relationship analysis is disabled.",
      );
    }
    return result;
  }).pipe(Effect.provide(configLayer));

const runSearch = (query: string, configLayer: Layer.Layer<never>) => {
  const openAiLayer = OpenAIClientLayer.pipe(Layer.provide(configLayer));
  const embeddingsLayer = EmbeddingsLayer.pipe(
    Layer.provide(openAiLayer),
    Layer.provide(configLayer),
  );
  const lexicalLayer = LexicalSearchLayer.pipe(Layer.provide(configLayer));
  const qdrantLayer = QdrantLayer.pipe(Layer.provide(configLayer));
  const searchLayer = SearchLayer.pipe(
    Layer.provide(embeddingsLayer),
    Layer.provide(lexicalLayer),
    Layer.provide(qdrantLayer),
    Layer.provide(configLayer),
  );

  return Effect.gen(function* () {
    const search = yield* Search;
    return yield* search.search(query);
  }).pipe(
    Effect.provide(searchLayer),
  );
};

const main = Effect.gen(function* () {
  const command = parseCliArgs(process.argv.slice(2));
  const knowledgeDirectory = yield* resolveKnowledgeDirectory(
    command.directoryArg,
    command.mode === "interactive-index",
  );
  const configOverrides = yield* resolveInteractiveConfig(knowledgeDirectory);
  const configLayer = ConfigProvider.layerAdd(
    ConfigProvider.fromUnknown(configOverrides),
    { asPrimary: true },
  );

  if (command.mode === "index" || command.mode === "interactive-index") {
    yield* runIndex(knowledgeDirectory, configLayer);
    return;
  }

  if (command.mode === "search") {
    const result = yield* Effect.scoped(runSearch(command.query, configLayer));
    yield* Console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command.mode === "serve" || !process.stdin.isTTY) {
    yield* Console.error(
      `Starting tsLibraryRag MCP server for ${knowledgeDirectory}...`,
    );
    yield* Effect.tryPromise({
      try: () => startMcpServer(true, configLayer),
      catch: (cause) => new Error("Failed to start the MCP server.", { cause }),
    });
    return;
  }

  yield* Effect.tryPromise({
    try: () => persistEnv(configOverrides),
    catch: (cause) => new Error("Failed to write .env configuration.", { cause }),
  });
  const result = yield* runIndex(knowledgeDirectory, configLayer);
  yield* Console.error("Starting the tsLibraryRag MCP server...");
  yield* Effect.tryPromise({
    try: () => startMcpServer(result.relationshipAnalysisAvailable, configLayer),
    catch: (cause) => new Error("Failed to start the MCP server.", { cause }),
  });
});

Effect.runPromise(main).catch(async (error: unknown) => {
  await Effect.runPromise(Console.error("tsLibraryRag failed:", error));
  process.exitCode = 1;
});
