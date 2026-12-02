import "dotenv/config";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigProvider, Effect, Layer, ManagedRuntime, pipe } from "effect";
import { AppConfig, resolveConfiguredLibraryVersion } from "./config.js";
import type { ChunkKind } from "./domain/DocumentChunk.js";
import { EmbeddingsLayer } from "./services/Embeddings.js";
import {
  LexicalSearch,
  LexicalSearchLayer,
  type ModuleSummary,
} from "./services/LexicalSearch.js";
import { OpenAIClientLayer } from "./services/OpenAIClient.js";
import { discoverLibraryMetadata } from "./services/PackageMetadata.js";
import { QdrantLayer } from "./services/Qdrant.js";
import { Search, SearchLayer } from "./services/Search.js";
import {
  RelationshipGraph,
  RelationshipGraphLayer,
} from "./services/RelationshipGraph.js";
import { createMcpServer } from "./mcpServer.js";

const buildServerLayer = (configLayer: Layer.Layer<never>) => {
  const openAiLayer = OpenAIClientLayer.pipe(Layer.provide(configLayer));
  const qdrantLayer = QdrantLayer.pipe(Layer.provide(configLayer));
  const lexicalLayer = LexicalSearchLayer.pipe(Layer.provide(configLayer));
  const graphLayer = RelationshipGraphLayer.pipe(Layer.provide(configLayer));
  const embeddingsLayer = EmbeddingsLayer.pipe(
    Layer.provide(openAiLayer),
    Layer.provide(configLayer),
  );
  const searchLayer = SearchLayer.pipe(
    Layer.provide(embeddingsLayer),
    Layer.provide(lexicalLayer),
    Layer.provide(qdrantLayer),
    Layer.provide(configLayer),
  );

  return Layer.mergeAll(searchLayer, lexicalLayer, graphLayer);
};

const isCaseInsensitivePlatform =
  process.platform === "win32" || process.platform === "darwin";

const normalizePathForContainment = (value: string): string =>
  isCaseInsensitivePlatform ? value.toLowerCase() : value;

export const selectModuleHighlights = (
  modules: readonly ModuleSummary[],
  limit = 12,
): readonly string[] => {
  const counts = new Map<string, number>();
  for (const mod of modules) {
    counts.set(mod.moduleName, (counts.get(mod.moduleName) ?? 0) + mod.chunkCount);
  }
  return [...counts.entries()]
    .sort((a, b) => {
      const depthDiff = a[0].split("/").length - b[0].split("/").length;
      if (depthDiff !== 0) return depthDiff;
      return b[1] - a[1] || a[0].localeCompare(b[0]);
    })
    .slice(0, limit)
    .map(([name]) => name);
};

const parseCommaSeparated = (value: string): readonly string[] =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

export const readLibraryFileSafe = async (
  knowledgeDir: string,
  requestedPath: string,
  startLine?: number,
  endLine?: number,
): Promise<string> => {
  const resolvedRoot = path.resolve(knowledgeDir);
  const resolvedTarget = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(resolvedRoot, requestedPath);

  if (
    startLine !== undefined &&
    (!Number.isInteger(startLine) || startLine < 1)
  ) {
    throw new Error("startLine must be a positive integer.");
  }
  if (
    endLine !== undefined &&
    (!Number.isInteger(endLine) || endLine < 1)
  ) {
    throw new Error("endLine must be a positive integer.");
  }
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    throw new Error("endLine must be greater than or equal to startLine.");
  }

  let realRoot: string;
  let realTarget: string;
  try {
    [realRoot, realTarget] = await Promise.all([
      fs.realpath(resolvedRoot),
      fs.realpath(resolvedTarget),
    ]);
  } catch (error) {
    throw new Error(
      `Unable to resolve ${requestedPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  const normalizedRoot = normalizePathForContainment(realRoot);
  const normalizedTarget = normalizePathForContainment(realTarget);
  if (
    normalizedTarget !== normalizedRoot &&
    !normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)
  ) {
    throw new Error(
      `Access denied: ${requestedPath} is outside the indexed library directory.`,
    );
  }

  const content = await fs.readFile(realTarget, "utf8");
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const from = startLine ?? 1;
  if (from > lines.length) {
    return `File has ${lines.length} lines; requested startLine ${from} is out of range.`;
  }
  const requestedEnd = endLine ?? Math.min(lines.length, from + 199);
  const to = Math.min(lines.length, requestedEnd, from + 199);

  return lines
    .slice(from - 1, to)
    .map((line, index) => `${from + index}: ${line}`)
    .join("\n");
};

export const startMcpServer = async (
  relationshipAnalysisAvailable = true,
  configLayer: Layer.Layer<never> = ConfigProvider.layer(
    ConfigProvider.fromEnv(),
  ),
): Promise<void> => {
  console.error("Initializing tsLibraryRag MCP runtime...");
  const runtime = ManagedRuntime.make(buildServerLayer(configLayer));

  let startupInfo;
  try {
    startupInfo = await runtime.runPromise(
      Effect.gen(function* () {
        const lexical = yield* LexicalSearch;
        const [libraryMeta, modules, config] = yield* Effect.all([
          lexical.getLibraryMeta(),
          lexical.listModules(),
          AppConfig,
        ]);
        const resolvedKnowledgeDir = path.resolve(
          libraryMeta?.knowledgeDir ?? config.knowledgeDir,
        );
        const configuredVersion =
          yield* resolveConfiguredLibraryVersion(config);
        return {
          libraryMeta,
          modules,
          config,
          resolvedKnowledgeDir,
          configuredVersion,
        };
      }),
    );
  } catch (cause) {
    await runtime.dispose();
    throw new Error("Failed to initialize MCP runtime and load library metadata.", {
      cause,
    });
  }

  const {
    libraryMeta,
    modules,
    config,
    resolvedKnowledgeDir,
    configuredVersion,
  } = startupInfo;
  const fallbackPkgMeta =
    !libraryMeta || !libraryMeta.libraryDescription
      ? await discoverLibraryMetadata(resolvedKnowledgeDir).catch(() => null)
      : null;

  const libraryName =
    libraryMeta?.libraryName ?? fallbackPkgMeta?.libraryName;
  const libraryVersion =
    configuredVersion !== "current"
      ? configuredVersion
      : (libraryMeta?.libraryVersion ?? fallbackPkgMeta?.libraryVersion);
  const libraryDescription =
    config.libraryDescription.trim() ||
    libraryMeta?.libraryDescription ||
    fallbackPkgMeta?.libraryDescription ||
    undefined;
  const envKeywords = parseCommaSeparated(config.libraryKeywords);
  const libraryKeywords =
    envKeywords.length > 0
      ? envKeywords
      : (libraryMeta?.libraryKeywords ?? fallbackPkgMeta?.libraryKeywords);
  const moduleHighlights =
    libraryMeta?.moduleHighlights && libraryMeta.moduleHighlights.length > 0
      ? libraryMeta.moduleHighlights
      : selectModuleHighlights(modules);
  const relationshipsEnabled =
    relationshipAnalysisAvailable &&
    (libraryMeta?.relationshipAnalysisAvailable ?? true);

  const libraryRoot = resolvedKnowledgeDir;
  const server = createMcpServer(
    (query: string, limit?: number, kinds?: readonly ChunkKind[]) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const search = yield* Search;
          return yield* search.search(query, limit, kinds);
        }),
      ),
    relationshipsEnabled
      ? (symbol: string, limit?: number) =>
          runtime.runPromise(
            Effect.gen(function* () {
              const graph = yield* RelationshipGraph;
              return yield* graph.findRelated(symbol, limit);
            }),
          )
      : undefined,
    {
      ...(libraryName ? { libraryName } : {}),
      ...(libraryVersion ? { libraryVersion } : {}),
      ...(libraryDescription ? { libraryDescription } : {}),
      ...(libraryKeywords && libraryKeywords.length > 0
        ? { libraryKeywords }
        : {}),
      ...(moduleHighlights.length > 0 ? { moduleHighlights } : {}),
      ...(config.mcpServerName.trim()
        ? { serverName: config.mcpServerName.trim() }
        : {}),
      ...(config.mcpToolPrefix.trim()
        ? { toolPrefix: config.mcpToolPrefix.trim() }
        : {}),
      listModules: () =>
        runtime.runPromise(
          Effect.gen(function* () {
            const lexical = yield* LexicalSearch;
            const [meta, currentModules] = yield* Effect.all([
              lexical.getLibraryMeta(),
              lexical.listModules(),
            ]);
            return { meta, modules: currentModules };
          }),
        ),
      ...(libraryRoot
        ? {
            readFile: (filePath: string, startLine?: number, endLine?: number) =>
              readLibraryFileSafe(libraryRoot, filePath, startLine, endLine),
          }
        : {}),
    },
  );

  const shutdown = async () => {
    await server.close().catch(() => undefined);
    await runtime.dispose().catch(() => undefined);
  };

  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  const transport = new StdioServerTransport();
  console.error("Connecting MCP server over stdio...");
  try {
    await server.connect(transport);
  } catch (cause) {
    await server.close().catch(() => undefined);
    await runtime.dispose().catch(() => undefined);
    throw new Error("Failed to connect MCP server over stdio.", { cause });
  }
  console.error("tsLibraryRag MCP server started and ready for requests.");
};

const isDirectExecution = (): boolean => {
  const entryPath = process.argv[1];
  if (!entryPath) return false;
  return (
    path.resolve(entryPath).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
  );
};

if (isDirectExecution()) {
  startMcpServer().catch((error) => {
    console.error("Failed to start tsLibraryRag MCP server:", error);
    process.exitCode = 1;
  });
}
