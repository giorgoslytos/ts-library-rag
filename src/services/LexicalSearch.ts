import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Context, Effect, Layer, Schema } from "effect";
import { AppConfig, resolveRelationshipsFile } from "../config.js";
import type { ChunkKind } from "../domain/DocumentChunk.js";

export interface LexicalDocument {
  readonly id: string;
  readonly filePath: string;
  readonly moduleName: string;
  readonly kind: ChunkKind;
  readonly symbolName: string | null;
  readonly symbolPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
  readonly enrichedContent: string;
  readonly version: string;
}

export interface LexicalSearchResult extends LexicalDocument {}
export interface ModuleSummary {
  readonly moduleName: string;
  readonly kind: ChunkKind;
  readonly chunkCount: number;
}

export interface LibraryMeta {
  readonly libraryName: string;
  readonly libraryVersion: string;
  readonly libraryDescription?: string;
  readonly libraryKeywords?: readonly string[];
  readonly moduleHighlights?: readonly string[];
  readonly relationshipAnalysisAvailable?: boolean;
  readonly knowledgeDir: string;
  readonly indexedAt: string;
}

export interface LexicalFileUpdate {
  readonly filePath: string;
  readonly documents: readonly LexicalDocument[];
  readonly contentHash?: string;
}

const parseChunkKind = (value: unknown): ChunkKind => {
  switch (value) {
    case "markdown-doc":
    case "migration-guide":
    case "example":
    case "source-declaration":
      return value;
    default:
      return "source-declaration";
  }
};
export class LexicalSearchError extends Schema.TaggedError<LexicalSearchError>()(
  "LexicalSearchError",
  {
    cause: Schema.Unknown,
    message: Schema.String,
  },
) {}

export class LexicalSearch extends Context.Service<
  LexicalSearch,
  {
    readonly replaceFile: (
      filePath: string,
      documents: readonly LexicalDocument[],
      contentHash?: string,
    ) => Effect.Effect<void, LexicalSearchError>;
    readonly replaceFiles: (
      updates: readonly LexicalFileUpdate[],
    ) => Effect.Effect<void, LexicalSearchError>;
    readonly deleteFile: (
      filePath: string,
    ) => Effect.Effect<void, LexicalSearchError>;
    readonly getIndexedFiles: () => Effect.Effect<
      ReadonlyMap<string, string>,
      LexicalSearchError
    >;
    readonly getFileChunkHashes: (
      filePath: string,
    ) => Effect.Effect<ReadonlyMap<string, string>, LexicalSearchError>;
    readonly setLibraryMeta: (
      meta: LibraryMeta,
    ) => Effect.Effect<void, LexicalSearchError>;
    readonly getLibraryMeta: () => Effect.Effect<
      LibraryMeta | null,
      LexicalSearchError
    >;
    readonly listModules: () => Effect.Effect<
      readonly ModuleSummary[],
      LexicalSearchError
    >;
    readonly search: (
      query: string,
      limit: number,
      kinds?: readonly ChunkKind[],
    ) => Effect.Effect<readonly LexicalSearchResult[], LexicalSearchError>;
  }
>()("@app/LexicalSearch") {}

const openDatabase = (databasePath: string): DatabaseSync => {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS lexical_chunks USING fts5(
        id UNINDEXED,
        file_path UNINDEXED,
        module_name UNINDEXED,
        kind UNINDEXED,
        symbol_name,
        symbol_path,
        start_line UNINDEXED,
        end_line UNINDEXED,
        content UNINDEXED,
        enriched_content UNINDEXED,
        version UNINDEXED,
        searchable_content
      );
      CREATE TABLE IF NOT EXISTS indexed_files (
        file_path TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunk_manifest (
        file_path TEXT NOT NULL,
        id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (file_path, id)
      );
      CREATE INDEX IF NOT EXISTS chunk_manifest_file
        ON chunk_manifest(file_path);
      CREATE TABLE IF NOT EXISTS library_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
};

const hashChunkPayload = (document: LexicalDocument): string =>
  crypto
    .createHash("sha256")
    .update(`${document.version}\0${document.enrichedContent}`)
    .digest("hex");

const parseStringArrayJson = (raw: string | undefined): readonly string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
};

const identifierTerms = (value: string): string[] => {
  const identifiers = value.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  return identifiers.flatMap((identifier) => [
    identifier,
    ...identifier
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .split(/[_$]+/)
      .filter((term) => term.length > 0),
  ]);
};

const makeMatchQuery = (query: string): string => {
  const terms = [...new Set(identifierTerms(query).map((term) => term.toLowerCase()))]
    .slice(0, 32);
  return terms.map((term) => `"${term}"*`).join(" OR ");
};

const toSearchableContent = (document: LexicalDocument): string =>
  [
    document.content,
    ...identifierTerms(document.symbolName ?? ""),
    ...identifierTerms(document.symbolPath),
  ].join(" ");

export const LexicalSearchLayer = Layer.effect(
  LexicalSearch,
  Effect.gen(function* () {
    const { relationshipsDir } = yield* AppConfig;
    const resolvedDatabasePath = yield* resolveRelationshipsFile(
      relationshipsDir,
      "search.sqlite",
    ).pipe(
      Effect.mapError((cause) =>
        new LexicalSearchError({
          cause,
          message: "Failed to resolve lexical search database path",
        }),
      ),
    );
    const database = yield* Effect.acquireRelease(
      Effect.try({
        try: () => openDatabase(resolvedDatabasePath),
        catch: (cause) =>
          new LexicalSearchError({
            cause,
            message: `Failed to open lexical search database ${resolvedDatabasePath}`,
          }),
      }),
      (openedDatabase) => Effect.sync(() => openedDatabase.close()),
    );

    const applyFileUpdates = (updates: readonly LexicalFileUpdate[]): void => {
      if (updates.length === 0) return;

      const deleteChunks = database.prepare(
        "DELETE FROM lexical_chunks WHERE file_path = ?",
      );
      const deleteChunkManifest = database.prepare(
        "DELETE FROM chunk_manifest WHERE file_path = ?",
      );
      const insertDocument = database.prepare(`
        INSERT INTO lexical_chunks (
          id, file_path, module_name, kind, symbol_name, symbol_path,
          start_line, end_line, content, enriched_content, version,
          searchable_content
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertChunkManifest = database.prepare(`
        INSERT INTO chunk_manifest (file_path, id, content_hash)
        VALUES (?, ?, ?)
      `);
      const upsertManifest = database.prepare(`
        INSERT INTO indexed_files (file_path, content_hash)
        VALUES (?, ?)
        ON CONFLICT(file_path) DO UPDATE SET content_hash = excluded.content_hash
      `);

      database.exec("BEGIN IMMEDIATE");
      try {
        for (const { filePath, documents, contentHash } of updates) {
          deleteChunks.run(filePath);
          deleteChunkManifest.run(filePath);
          for (const document of documents) {
            if (document.filePath !== filePath) {
              throw new Error(
                `Lexical document path ${document.filePath} does not match ${filePath}`,
              );
            }
            insertDocument.run(
              document.id,
              document.filePath,
              document.moduleName,
              document.kind,
              document.symbolName,
              document.symbolPath,
              document.startLine,
              document.endLine,
              document.content,
              document.enrichedContent,
              document.version,
              toSearchableContent(document),
            );
            insertChunkManifest.run(
              filePath,
              document.id,
              hashChunkPayload(document),
            );
          }
          if (contentHash !== undefined) {
            upsertManifest.run(filePath, contentHash);
          }
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    };

    return LexicalSearch.of({
      replaceFile: (filePath, documents, contentHash) =>
        Effect.try({
          try: () =>
            applyFileUpdates([
              contentHash !== undefined
                ? { filePath, documents, contentHash }
                : { filePath, documents },
            ]),
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: `Failed to update lexical search entries for ${filePath}`,
            }),
        }),

      replaceFiles: (updates) =>
        Effect.try({
          try: () => applyFileUpdates(updates),
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: `Failed to update lexical search entries for ${updates.length} files`,
            }),
        }),

      deleteFile: (filePath) =>
        Effect.try({
          try: () => {
            database.exec("BEGIN IMMEDIATE");
            try {
              database
                .prepare("DELETE FROM lexical_chunks WHERE file_path = ?")
                .run(filePath);
              database
                .prepare("DELETE FROM chunk_manifest WHERE file_path = ?")
                .run(filePath);
              database
                .prepare("DELETE FROM indexed_files WHERE file_path = ?")
                .run(filePath);
              database.exec("COMMIT");
            } catch (error) {
              database.exec("ROLLBACK");
              throw error;
            }
          },
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: `Failed to delete lexical search entries for ${filePath}`,
            }),
        }),

      getIndexedFiles: () =>
        Effect.try({
          try: () => {
            const rows = database
              .prepare("SELECT file_path, content_hash FROM indexed_files")
              .all();
            const map = new Map<string, string>();
            for (const row of rows) {
              if (row && typeof row === "object") {
                map.set(String(row.file_path), String(row.content_hash));
              }
            }
            return map;
          },
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: "Failed to read indexed file manifest",
            }),
        }),

      getFileChunkHashes: (filePath) =>
        Effect.try({
          try: () => {
            const manifestRows = database
              .prepare(
                "SELECT id, content_hash FROM chunk_manifest WHERE file_path = ?",
              )
              .all(filePath);
            const map = new Map<string, string>();
            if (manifestRows.length > 0) {
              for (const row of manifestRows) {
                if (row && typeof row === "object") {
                  map.set(String(row.id), String(row.content_hash));
                }
              }
              return map;
            }
            const fallbackRows = database
              .prepare(
                "SELECT id, version, enriched_content FROM lexical_chunks WHERE file_path = ?",
              )
              .all(filePath);
            for (const row of fallbackRows) {
              if (row && typeof row === "object") {
                const hash = crypto
                  .createHash("sha256")
                  .update(
                    `${String(row.version)}\0${String(row.enriched_content)}`,
                  )
                  .digest("hex");
                map.set(String(row.id), hash);
              }
            }
            return map;
          },
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: `Failed to read chunk manifest for ${filePath}`,
            }),
        }),

      setLibraryMeta: (meta) =>
        Effect.try({
          try: () => {
            const upsert = database.prepare(`
              INSERT INTO library_meta (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value
            `);
            database.exec("BEGIN IMMEDIATE");
            try {
              upsert.run("libraryName", meta.libraryName);
              upsert.run("libraryVersion", meta.libraryVersion);
              upsert.run("knowledgeDir", meta.knowledgeDir);
              upsert.run("indexedAt", meta.indexedAt);
              if (meta.libraryDescription !== undefined) {
                upsert.run("libraryDescription", meta.libraryDescription);
              }
              if (meta.libraryKeywords !== undefined) {
                upsert.run(
                  "libraryKeywords",
                  JSON.stringify(meta.libraryKeywords),
                );
              }
              if (meta.moduleHighlights !== undefined) {
                upsert.run(
                  "moduleHighlights",
                  JSON.stringify(meta.moduleHighlights),
                );
              }
              if (meta.relationshipAnalysisAvailable !== undefined) {
                upsert.run(
                  "relationshipAnalysisAvailable",
                  meta.relationshipAnalysisAvailable ? "true" : "false",
                );
              }
              database.exec("COMMIT");
            } catch (error) {
              database.exec("ROLLBACK");
              throw error;
            }
          },
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: "Failed to store library metadata",
            }),
        }),

      getLibraryMeta: () =>
        Effect.try({
          try: () => {
            const rows = database
              .prepare("SELECT key, value FROM library_meta")
              .all();
            if (rows.length === 0) return null;
            const entries = new Map<string, string>();
            for (const row of rows) {
              if (row && typeof row === "object") {
                entries.set(String(row.key), String(row.value));
              }
            }
            const libraryName = entries.get("libraryName");
            const libraryVersion = entries.get("libraryVersion");
            const knowledgeDir = entries.get("knowledgeDir");
            const indexedAt = entries.get("indexedAt");
            if (!libraryName || !libraryVersion || !knowledgeDir || !indexedAt) {
              return null;
            }
            const libraryDescription = entries.get("libraryDescription");
            const libraryKeywords = parseStringArrayJson(
              entries.get("libraryKeywords"),
            );
            const moduleHighlights = parseStringArrayJson(
              entries.get("moduleHighlights"),
            );
            const relFlag = entries.get("relationshipAnalysisAvailable");
            return {
              libraryName,
              libraryVersion,
              knowledgeDir,
              indexedAt,
              ...(libraryDescription ? { libraryDescription } : {}),
              ...(libraryKeywords.length > 0 ? { libraryKeywords } : {}),
              ...(moduleHighlights.length > 0 ? { moduleHighlights } : {}),
              ...(relFlag === "true" || relFlag === "false"
                ? { relationshipAnalysisAvailable: relFlag === "true" }
                : {}),
            };
          },
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: "Failed to read library metadata",
            }),
        }),

      listModules: () =>
        Effect.try({
          try: () => {
            const rows = database
              .prepare(`
                SELECT module_name, kind, COUNT(*) AS chunk_count
                FROM lexical_chunks
                GROUP BY module_name, kind
                ORDER BY module_name ASC, kind ASC
              `)
              .all();
            return rows.map((row) => {
              if (!row || typeof row !== "object") {
                throw new Error("Module summary returned an invalid row");
              }
              return {
                moduleName: String(row.module_name),
                kind: parseChunkKind(row.kind),
                chunkCount: Number(row.chunk_count),
              };
            });
          },
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: "Failed to list indexed modules",
            }),
        }),

      search: (query, limit, kinds) =>
        Effect.try({
          try: () => {
            if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
              throw new RangeError("Lexical search limit must be between 1 and 100");
            }
            const matchQuery = makeMatchQuery(query);
            if (matchQuery.length === 0) return [];

            const kindFilter =
              kinds && kinds.length > 0
                ? `AND kind IN (${kinds.map(() => "?").join(", ")})`
                : "";
            const params: (string | number)[] = [
              matchQuery,
              ...(kinds ?? []),
              limit,
            ];

            const rows = database
              .prepare(`
                SELECT id, file_path, module_name, kind, symbol_name, symbol_path,
                  start_line, end_line, content, enriched_content, version
                FROM lexical_chunks
                WHERE lexical_chunks MATCH ?
                ${kindFilter}
                ORDER BY bm25(
                  lexical_chunks,
                  0, 0, 0, 0, 4.0, 5.0, 0, 0, 0, 0, 0, 1.0
                ), file_path, start_line
                LIMIT ?
              `)
              .all(...params);

            return rows.map((row) => {
              if (!row || typeof row !== "object") {
                throw new Error("Lexical search returned an invalid row");
              }
              return {
                id: String(row.id),
                filePath: String(row.file_path),
                moduleName: String(row.module_name),
                kind: parseChunkKind(row.kind),
                symbolName:
                  typeof row.symbol_name === "string" ? row.symbol_name : null,
                symbolPath: String(row.symbol_path),
                startLine: Number(row.start_line),
                endLine: Number(row.end_line),
                content: String(row.content),
                enrichedContent: String(row.enriched_content),
                version: String(row.version),
              };
            });
          },
          catch: (cause) =>
            new LexicalSearchError({
              cause,
              message: `Failed to search lexical index for "${query}"`,
            }),
        }),
    });
  }),
);
