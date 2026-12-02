import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import fg from "fast-glob";
import {
  Context,
  Console,
  Effect,
  Layer,
  Option as O,
  pipe,
  Schema,
} from "effect";
import {
  AppConfig,
  resolveConfiguredLibraryVersion,
  validateExistingDirectory,
} from "../config.js";
import type { DocumentChunk } from "../domain/DocumentChunk.js";
import { Chunker, estimateTokenCount } from "./Chunker.js";
import { Embeddings } from "./Embeddings.js";
import {
  LexicalSearch,
  type LexicalDocument,
  type LexicalFileUpdate,
  type ModuleSummary,
} from "./LexicalSearch.js";
import { Qdrant, type QdrantPoint } from "./Qdrant.js";
import {
  discoverLibraryMetadata,
  resolveModuleImportPath,
} from "./PackageMetadata.js";
import { RelationshipGraph } from "./RelationshipGraph.js";

export class IndexerError extends Schema.TaggedError<IndexerError>()(
  "IndexerError",
  {
    cause: Schema.Unknown,
    message: Schema.String,
  },
) {}

export interface IndexResult {
  readonly fileCount: number;
  readonly skippedFileCount: number;
  readonly chunkCount: number;
  readonly relationshipCount: number;
  readonly relationshipAnalysisAvailable: boolean;
}

export class Indexer extends Context.Service<
  Indexer,
  {
    readonly indexKnowledge: () => Effect.Effect<
      IndexResult,
      IndexerError
    >;
  }
>()("@app/Indexer") {}

const qdrantBatchSize = 100;
const fileReadChunkSize = 32;
const fileReadConcurrency = 8;

const makeTokenAwareBatches = (
  chunks: readonly DocumentChunk[],
  maxBatchSize: number,
  maxBatchTokens: number,
): readonly (readonly DocumentChunk[])[] => {
  const sizeLimit = Math.max(1, Math.floor(maxBatchSize));
  const tokenLimit = Math.max(1, Math.floor(maxBatchTokens));
  const batches: DocumentChunk[][] = [];
  let current: DocumentChunk[] = [];
  let currentTokens = 0;

  for (const chunk of chunks) {
    const chunkTokens = estimateTokenCount(chunk.enrichedContent);
    if (
      current.length > 0 &&
      (current.length >= sizeLimit || currentTokens + chunkTokens > tokenLimit)
    ) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(chunk);
    currentTokens += chunkTokens;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
};

const chunkArray = <T>(
  values: readonly T[],
  size: number,
): readonly (readonly T[])[] => {
  const batches: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    batches.push(values.slice(index, index + size));
  }
  return batches;
};

const hashChunkPayload = (version: string, enrichedContent: string): string =>
  crypto
    .createHash("sha256")
    .update(`${version}\0${enrichedContent}`)
    .digest("hex");

const parseCommaSeparated = (value: string): readonly string[] =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

const selectModuleHighlights = (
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

const toUuid = (hash: string): string =>
  [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `4${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join("-");

const makePointId = (documentId: string): string =>
  toUuid(
    crypto
      .createHash("sha256")
      .update(documentId)
      .digest("hex"),
  );

const supportedKnowledgeFiles = [
  "**/*.{ts,tsx,js,jsx,md,mdx,mts,cts}",
  "**/package.json",
];

const ignoredKnowledgeGlobs = [
  "**/node_modules/**",
  "**/.git/**",
  "**/coverage/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
];

const discoverKnowledgeFiles = async (
  directory: string,
  extraIgnoreGlobs: readonly string[] = [],
): Promise<string[]> => {
  const allFiles = (
    await fg(supportedKnowledgeFiles, {
      cwd: directory,
      absolute: true,
      onlyFiles: true,
      ignore: [...ignoredKnowledgeGlobs, ...extraIgnoreGlobs],
    })
  ).map((filePath) => path.resolve(filePath)).filter(
    (filePath) => path.basename(filePath).toLowerCase() !== "changelog.md",
  );

  const isBuildArtifact = (filePath: string): boolean => {
    const rel = path.relative(directory, filePath).replace(/\\/g, "/");
    return /(?:^|\/)(?:dist|build)\//i.test(rel);
  };

  const hasNonBuildTypeScript = allFiles.some(
    (filePath) =>
      !isBuildArtifact(filePath) && /\.(?:[cm]?ts|tsx)$/i.test(filePath),
  );

  return hasNonBuildTypeScript
    ? allFiles.filter((filePath) => !isBuildArtifact(filePath))
    : allFiles;
};

export const IndexerLayer = Layer.effect(
  Indexer,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const chunker = yield* Chunker;
    const embeddings = yield* Embeddings;
    const lexicalSearch = yield* LexicalSearch;
    const qdrant = yield* Qdrant;
    const relationshipGraph = yield* RelationshipGraph;

    return Indexer.of({
      indexKnowledge: () =>
        Effect.gen(function* () {
          const absoluteKnowledgeDir = path.resolve(config.knowledgeDir);
          yield* validateExistingDirectory(absoluteKnowledgeDir).pipe(
            Effect.mapError((cause) =>
              new IndexerError({
                cause,
                message: cause.message,
              }),
            ),
          );

          const extraIgnores = parseCommaSeparated(config.ignoreGlobs);
          const [files, metadata] = yield* Effect.tryPromise({
            try: () =>
              Promise.all([
                discoverKnowledgeFiles(absoluteKnowledgeDir, extraIgnores),
                discoverLibraryMetadata(absoluteKnowledgeDir),
              ]),
            catch: (cause) =>
              new IndexerError({
                cause,
                message: `Failed to discover knowledge files in ${absoluteKnowledgeDir}`,
              }),
          });
          if (files.length === 0) {
            return yield* Effect.fail(
              new IndexerError({
                cause: null,
                message:
                  `No supported documentation or source files found in ${absoluteKnowledgeDir}`,
              }),
            );
          }

          const configuredVersion = yield* resolveConfiguredLibraryVersion(
            config,
          );
          const effectiveVersion =
            configuredVersion === "current"
              ? metadata.libraryVersion
              : configuredVersion;
          const embeddingBatchSize = Math.max(
            1,
            Math.floor(config.embeddingBatchSize),
          );
          const embeddingConcurrency = Math.max(
            1,
            Math.floor(config.embeddingConcurrency),
          );
          const embeddingMaxBatchTokens = Math.max(
            1,
            Math.floor(config.embeddingMaxBatchTokens),
          );
          yield* qdrant.ensureAvailable().pipe(
            Effect.mapError(
              (cause) =>
                new IndexerError({
                  cause,
                  message: "Failed to make Qdrant available",
                }),
            ),
          );

          const probe = yield* embeddings.embedDocument("dimension probe").pipe(
            Effect.mapError((cause) =>
              new IndexerError({
                cause,
                message: "Failed to determine embedding dimensions",
              }),
            ),
          );
          yield* qdrant.initializeCollection(probe.length, config.embedModel).pipe(
            Effect.mapError((cause) =>
              new IndexerError({
                cause,
                message: "Failed to initialize the Qdrant collection",
              }),
            ),
          );

          const previousFiles = yield* lexicalSearch.getIndexedFiles().pipe(
            Effect.mapError(
              (cause) =>
                new IndexerError({
                  cause,
                  message: "Failed to read indexed file manifest",
                }),
            ),
          );

          const currentFileSet = new Set(files);
          const staleFiles = [...previousFiles.keys()].filter(
            (staleFile) => !currentFileSet.has(staleFile),
          );
          if (staleFiles.length > 0) {
            for (const staleBatch of chunkArray(staleFiles, 200)) {
              yield* qdrant.deletePointsByFiles(staleBatch, true).pipe(
                Effect.mapError(
                  (cause) =>
                    new IndexerError({
                      cause,
                      message: `Failed to remove stale points for ${staleBatch.length} files`,
                    }),
                ),
              );
            }
            for (const staleFile of staleFiles) {
              yield* lexicalSearch.deleteFile(staleFile).pipe(
                Effect.mapError(
                  (cause) =>
                    new IndexerError({
                      cause,
                      message: `Failed to remove stale lexical entries for ${staleFile}`,
                    }),
                ),
              );
            }
          }

          const relationshipAnalysisAvailable = files.some((file) =>
            /\.(?:[cm]?ts|tsx)$/i.test(file),
          );

          let chunkCount = 0;
          let skippedFileCount = 0;
          const pendingChunks: DocumentChunk[] = [];
          const pendingPoints: QdrantPoint[] = [];
          const pendingLexicalUpdates: LexicalFileUpdate[] = [];
          const remainingChunksByFile = new Map<string, number>();
          const loggedEmbeddingDirectories = new Set<string>();

          const flushCompletedLexicalCheckpoints = () =>
            Effect.gen(function* () {
              const readyUpdates: LexicalFileUpdate[] = [];
              for (let index = pendingLexicalUpdates.length - 1; index >= 0; index -= 1) {
                const update = pendingLexicalUpdates[index];
                if (!update) continue;
                const remaining = remainingChunksByFile.get(update.filePath) ?? 0;
                if (remaining <= 0) {
                  readyUpdates.unshift(update);
                  pendingLexicalUpdates.splice(index, 1);
                  remainingChunksByFile.delete(update.filePath);
                }
              }
              if (readyUpdates.length > 0) {
                yield* lexicalSearch.replaceFiles(readyUpdates).pipe(
                  Effect.mapError(
                    (cause) =>
                      new IndexerError({
                        cause,
                        message: `Failed to checkpoint lexical search entries for ${readyUpdates.length} files`,
                      }),
                  ),
                );
              }
            });

          const createPoints = (chunkBatch: readonly DocumentChunk[]) =>
            Effect.gen(function* () {
              const directories = new Set(
                chunkBatch.map((chunk) =>
                  path
                    .relative(
                      absoluteKnowledgeDir,
                      path.dirname(chunk.filePath),
                    )
                    .replace(/\\/g, "/") || ".",
                ),
              );
              for (const directory of directories) {
                if (loggedEmbeddingDirectories.has(directory)) continue;
                loggedEmbeddingDirectories.add(directory);
                yield* Console.error(
                  `Creating embeddings from ${directory}...`,
                );
              }

              const vectors = yield* embeddings.embedDocuments(
                chunkBatch.map((chunk) => chunk.enrichedContent),
              ).pipe(
                Effect.mapError((cause) => {
                  const sourceFiles = [
                    ...new Set(chunkBatch.map((chunk) => chunk.filePath)),
                  ];
                  const listedFiles = sourceFiles.slice(0, 3).join(", ");
                  const suffix =
                    sourceFiles.length > 3
                      ? ` and ${sourceFiles.length - 3} more`
                      : "";
                  return new IndexerError({
                    cause,
                    message:
                      `Failed to embed ${chunkBatch.length} chunks from ${listedFiles}${suffix}`,
                  });
                }),
              );

              if (vectors.length !== chunkBatch.length) {
                return yield* Effect.fail(
                  new IndexerError({
                    cause: null,
                    message:
                      `Received ${vectors.length} embeddings for ${chunkBatch.length} chunks`,
                  }),
                );
              }

              const points: QdrantPoint[] = [];
              for (let index = 0; index < chunkBatch.length; index += 1) {
                const chunk = chunkBatch[index];
                const vector = vectors[index];
                if (!chunk || !vector) {
                  return yield* Effect.fail(
                    new IndexerError({
                      cause: null,
                      message: "Embedding provider did not return an embedding for a chunk",
                    }),
                  );
                }

                points.push({
                  id: makePointId(chunk.id),
                  vector,
                  payload: {
                    filePath: chunk.filePath,
                    moduleName: chunk.moduleName,
                    kind: chunk.kind,
                    embeddingModel: config.embedModel,
                    symbolName: pipe(
                      chunk.symbolName,
                      O.getOrElse(() => null),
                    ),
                    symbolPath: chunk.symbolPath,
                    startLine: chunk.startLine,
                    endLine: chunk.endLine,
                    content: chunk.content,
                    version: effectiveVersion,
                  },
                });
              }
              return points;
            });

          const uploadFullPointBatches = (waitForUpsert: boolean) =>
            Effect.gen(function* () {
              let uploaded = false;
              while (pendingPoints.length >= qdrantBatchSize) {
                yield* qdrant
                  .upsertPoints(
                    pendingPoints.splice(0, qdrantBatchSize),
                    waitForUpsert,
                  )
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new IndexerError({
                          cause,
                          message: "Failed to upsert an embedding batch",
                        }),
                    ),
                  );
                uploaded = true;
              }
              if (uploaded && waitForUpsert) {
                yield* flushCompletedLexicalCheckpoints();
              }
            });

          const processChunkBatches = (
            chunkBatches: readonly (readonly DocumentChunk[])[],
            waitForUpsert = false,
          ) =>
            Effect.gen(function* () {
              if (chunkBatches.length === 0) return;
              const pointsByBatch = yield* Effect.all(
                chunkBatches.map(createPoints),
                { concurrency: embeddingConcurrency },
              );
              for (const batch of chunkBatches) {
                for (const chunk of batch) {
                  const prev = remainingChunksByFile.get(chunk.filePath) ?? 0;
                  remainingChunksByFile.set(chunk.filePath, Math.max(0, prev - 1));
                }
              }
              pendingPoints.push(...pointsByBatch.flat());
              yield* uploadFullPointBatches(waitForUpsert);
            });

          for (const fileWindow of chunkArray(files, fileReadChunkSize)) {
            const preparedFiles = yield* Effect.all(
              fileWindow.map((filePath) =>
                Effect.gen(function* () {
                  const content = yield* Effect.tryPromise({
                    try: () => fs.readFile(filePath, "utf8"),
                    catch: (cause) =>
                      new IndexerError({
                        cause,
                        message: `Failed to read ${filePath}`,
                      }),
                  });
                  const contentHash = crypto
                    .createHash("sha256")
                    .update(content)
                    .digest("hex");
                  if (previousFiles.get(filePath) === contentHash) {
                    return { skipped: true as const, filePath };
                  }

                  const moduleName = resolveModuleImportPath(filePath, metadata);
                  const displayPath =
                    path
                      .relative(absoluteKnowledgeDir, filePath)
                      .replace(/\\/g, "/") || path.basename(filePath);
                  const chunks = yield* chunker
                    .chunkDocument({
                      filePath,
                      displayPath,
                      content,
                      moduleName,
                      version: effectiveVersion,
                    })
                    .pipe(
                      Effect.mapError((cause) =>
                        cause instanceof IndexerError
                          ? cause
                          : new IndexerError({
                              cause,
                              message: `Failed to chunk ${filePath}`,
                            }),
                      ),
                    );

                  const isExistingFile = previousFiles.has(filePath);
                  const existingChunkHashes = isExistingFile
                    ? yield* lexicalSearch.getFileChunkHashes(filePath).pipe(
                        Effect.mapError(
                          (cause) =>
                            new IndexerError({
                              cause,
                              message: `Failed to read chunk hashes for ${filePath}`,
                            }),
                        ),
                      )
                    : new Map<string, string>();

                  return {
                    skipped: false as const,
                    filePath,
                    contentHash,
                    chunks,
                    isExistingFile,
                    existingChunkHashes,
                  };
                }),
              ),
              { concurrency: fileReadConcurrency },
            );

            const filesToDeleteInQdrant: string[] = [];
            const pointIdsToDeleteInQdrant: string[] = [];

            for (const entry of preparedFiles) {
              if (entry.skipped) {
                skippedFileCount += 1;
                continue;
              }

              const {
                filePath,
                contentHash,
                chunks,
                isExistingFile,
                existingChunkHashes,
              } = entry;

              let chunksToEmbed: readonly DocumentChunk[];
              if (!isExistingFile) {
                chunksToEmbed = chunks;
              } else if (existingChunkHashes.size === 0) {
                filesToDeleteInQdrant.push(filePath);
                chunksToEmbed = chunks;
              } else {
                const newIds = new Set(chunks.map((chunk) => chunk.id));
                for (const oldId of existingChunkHashes.keys()) {
                  if (!newIds.has(oldId)) {
                    pointIdsToDeleteInQdrant.push(makePointId(oldId));
                  }
                }
                chunksToEmbed = chunks.filter((chunk) => {
                  const expectedHash = hashChunkPayload(
                    effectiveVersion,
                    chunk.enrichedContent,
                  );
                  return existingChunkHashes.get(chunk.id) !== expectedHash;
                });
              }

              const lexicalDocuments: LexicalDocument[] = chunks.map((chunk) => ({
                id: chunk.id,
                filePath: chunk.filePath,
                moduleName: chunk.moduleName,
                kind: chunk.kind,
                symbolName: pipe(
                  chunk.symbolName,
                  O.getOrElse(() => null),
                ),
                symbolPath: chunk.symbolPath,
                startLine: chunk.startLine,
                endLine: chunk.endLine,
                content: chunk.content,
                enrichedContent: chunk.enrichedContent,
                version: effectiveVersion,
              }));
              pendingLexicalUpdates.push({
                filePath,
                documents: lexicalDocuments,
                contentHash,
              });
              remainingChunksByFile.set(filePath, chunksToEmbed.length);
              pendingChunks.push(...chunksToEmbed);
              chunkCount += chunks.length;
            }

            if (filesToDeleteInQdrant.length > 0) {
              yield* qdrant.deletePointsByFiles(filesToDeleteInQdrant, false).pipe(
                Effect.mapError(
                  (cause) =>
                    new IndexerError({
                      cause,
                      message: `Failed to remove old points for ${filesToDeleteInQdrant.length} files`,
                    }),
                ),
              );
            }
            if (pointIdsToDeleteInQdrant.length > 0) {
              yield* qdrant.deletePointsByIds(pointIdsToDeleteInQdrant, false).pipe(
                Effect.mapError(
                  (cause) =>
                    new IndexerError({
                      cause,
                      message: `Failed to remove ${pointIdsToDeleteInQdrant.length} modified chunk points`,
                    }),
                ),
              );
            }

            const windowThreshold = embeddingBatchSize * embeddingConcurrency;
            while (pendingChunks.length >= windowThreshold) {
              const queuedBatches = makeTokenAwareBatches(
                pendingChunks,
                embeddingBatchSize,
                embeddingMaxBatchTokens,
              );
              if (queuedBatches.length <= embeddingConcurrency) {
                const slice = pendingChunks.splice(0, windowThreshold);
                yield* processChunkBatches(
                  makeTokenAwareBatches(
                    slice,
                    embeddingBatchSize,
                    embeddingMaxBatchTokens,
                  ),
                  false,
                );
              } else {
                const readyBatches = queuedBatches.slice(0, embeddingConcurrency);
                const consumedCount = readyBatches.reduce(
                  (sum, batch) => sum + batch.length,
                  0,
                );
                pendingChunks.splice(0, consumedCount);
                yield* processChunkBatches(readyBatches, false);
              }
            }
          }

          if (pendingChunks.length > 0) {
            yield* processChunkBatches(
              makeTokenAwareBatches(
                pendingChunks.splice(0),
                embeddingBatchSize,
                embeddingMaxBatchTokens,
              ),
              true,
            );
          }
          if (pendingPoints.length > 0) {
            yield* qdrant.upsertPoints(pendingPoints.splice(0), true).pipe(
              Effect.mapError(
                (cause) =>
                  new IndexerError({
                    cause,
                    message: "Failed to upsert the final embedding batch",
                  }),
              ),
            );
          }
          yield* flushCompletedLexicalCheckpoints();

          let relationshipCount = 0;
          if (
            relationshipAnalysisAvailable &&
            (skippedFileCount < files.length || previousFiles.size === 0)
          ) {
            const relationships = yield* chunker
              .analyzeRelationships(files)
              .pipe(
                Effect.mapError((cause) =>
                  new IndexerError({
                    cause,
                    message: "Failed to analyze knowledge-base relationships",
                  }),
                ),
              );
            relationshipCount = relationships.length;
            yield* relationshipGraph.replaceAll(relationships).pipe(
              Effect.mapError((cause) =>
                new IndexerError({
                  cause,
                  message: "Failed to store knowledge-base relationships",
                }),
              ),
            );
          }

          const modules = yield* lexicalSearch.listModules().pipe(
            Effect.mapError(
              (cause) =>
                new IndexerError({
                  cause,
                  message: "Failed to summarize indexed modules",
                }),
            ),
          );
          const moduleHighlights = selectModuleHighlights(modules);
          const envDescription = config.libraryDescription.trim();
          const envKeywords = parseCommaSeparated(config.libraryKeywords);
          const effectiveDescription =
            envDescription || metadata.libraryDescription;
          const effectiveKeywords =
            envKeywords.length > 0 ? envKeywords : metadata.libraryKeywords;

          yield* lexicalSearch
            .setLibraryMeta({
              libraryName: metadata.libraryName,
              libraryVersion: effectiveVersion,
              ...(effectiveDescription
                ? { libraryDescription: effectiveDescription }
                : {}),
              ...(effectiveKeywords.length > 0
                ? { libraryKeywords: effectiveKeywords }
                : {}),
              ...(moduleHighlights.length > 0 ? { moduleHighlights } : {}),
              relationshipAnalysisAvailable,
              knowledgeDir: absoluteKnowledgeDir,
              indexedAt: new Date().toISOString(),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new IndexerError({
                    cause,
                    message: "Failed to store library metadata",
                  }),
              ),
            );

          return {
            fileCount: files.length,
            skippedFileCount,
            chunkCount,
            relationshipCount,
            relationshipAnalysisAvailable,
          };
        }),
    });
  }),
);
