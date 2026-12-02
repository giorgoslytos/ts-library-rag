import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  Context,
  Effect,
  Layer,
  Schema,
} from "effect";
import { AppConfig, resolveRelationshipsFile } from "../config.js";

export type GraphSymbolKind =
  | "module"
  | "function"
  | "method"
  | "constructor"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "property";

export type RelationshipKind =
  | "calls"
  | "imports"
  | "exports"
  | "extends"
  | "implements"
  | "type_reference";

export interface CodeRelationship {
  readonly sourceFile: string;
  readonly sourceSymbol: string;
  readonly sourceQualifiedName: string;
  readonly sourceKind: GraphSymbolKind;
  readonly targetFile: string;
  readonly targetSymbol: string;
  readonly targetQualifiedName: string;
  readonly targetKind: GraphSymbolKind;
  readonly relation: RelationshipKind;
}

export interface RelatedSymbol {
  readonly direction: "outgoing" | "incoming";
  readonly relation: RelationshipKind;
  readonly sourceFile: string;
  readonly sourceSymbol: string;
  readonly sourceQualifiedName: string;
  readonly sourceKind: GraphSymbolKind;
  readonly targetFile: string;
  readonly targetSymbol: string;
  readonly targetQualifiedName: string;
  readonly targetKind: GraphSymbolKind;
}

export class RelationshipGraphError extends Schema.TaggedError<RelationshipGraphError>()(
  "RelationshipGraphError",
  {
    cause: Schema.Unknown,
    message: Schema.String,
  },
) {}

export class RelationshipGraph extends Context.Service<
  RelationshipGraph,
  {
    readonly replaceAll: (
      relationships: readonly CodeRelationship[],
    ) => Effect.Effect<void, RelationshipGraphError>;
    readonly findRelated: (
      symbol: string,
      limit?: number,
    ) => Effect.Effect<readonly RelatedSymbol[], RelationshipGraphError>;
  }
>()("@app/RelationshipGraph") {}

const column = (row: Record<string, unknown>, key: string): string => {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`Relationship graph returned an invalid ${key} value`);
  }
  return value;
};

const isGraphSymbolKind = (value: string): value is GraphSymbolKind =>
  value === "module" ||
  value === "function" ||
  value === "method" ||
  value === "constructor" ||
  value === "class" ||
  value === "interface" ||
  value === "type" ||
  value === "enum" ||
  value === "variable" ||
  value === "property";

const toRelatedSymbol = (row: Record<string, unknown>): RelatedSymbol => {
  const direction = column(row, "direction");
  if (direction !== "incoming" && direction !== "outgoing") {
    throw new Error("Relationship graph returned an invalid direction");
  }

  const relation = column(row, "relation");
  if (
    relation !== "calls" &&
    relation !== "imports" &&
    relation !== "exports" &&
    relation !== "extends" &&
    relation !== "implements" &&
    relation !== "type_reference"
  ) {
    throw new Error("Relationship graph returned an invalid relationship");
  }

  const sourceKind = column(row, "source_kind");
  const targetKind = column(row, "target_kind");
  if (!isGraphSymbolKind(sourceKind) || !isGraphSymbolKind(targetKind)) {
    throw new Error("Relationship graph returned an invalid symbol kind");
  }

  return {
    direction,
    relation,
    sourceFile: column(row, "source_file"),
    sourceSymbol: column(row, "source_symbol"),
    sourceQualifiedName: column(row, "source_qualified_name"),
    sourceKind,
    targetFile: column(row, "target_file"),
    targetSymbol: column(row, "target_symbol"),
    targetQualifiedName: column(row, "target_qualified_name"),
    targetKind,
  };
};

const openDatabase = (databasePath: string): DatabaseSync => {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS relationships (
        source_file TEXT NOT NULL,
        source_symbol TEXT NOT NULL,
        source_qualified_name TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        target_file TEXT NOT NULL,
        target_symbol TEXT NOT NULL,
        target_qualified_name TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        relation TEXT NOT NULL,
        PRIMARY KEY (
          source_file,
          source_qualified_name,
          target_file,
          target_qualified_name,
          relation
        )
      );
      CREATE INDEX IF NOT EXISTS relationships_source_name
        ON relationships(source_symbol COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS relationships_source_qualified_name
        ON relationships(source_qualified_name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS relationships_target_name
        ON relationships(target_symbol COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS relationships_target_qualified_name
        ON relationships(target_qualified_name COLLATE NOCASE);
    `);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
};

export const RelationshipGraphLayer = Layer.effect(
  RelationshipGraph,
  Effect.gen(function* () {
    const { relationshipsDir } = yield* AppConfig;
    const resolvedDatabasePath = yield* resolveRelationshipsFile(
      relationshipsDir,
      "relationships.sqlite",
    ).pipe(
      Effect.mapError((cause) =>
        new RelationshipGraphError({
          cause,
          message: "Failed to resolve relationship graph database path",
        }),
      ),
    );
    const database = yield* Effect.acquireRelease(
      Effect.try({
        try: () => openDatabase(resolvedDatabasePath),
        catch: (cause) =>
          new RelationshipGraphError({
            cause,
            message: `Failed to open relationship graph database ${resolvedDatabasePath}`,
          }),
      }),
      (openedDatabase) => Effect.sync(() => openedDatabase.close()),
    );

    return RelationshipGraph.of({
      replaceAll: (relationships) =>
        Effect.try({
          try: () => {
            database.exec("BEGIN IMMEDIATE");
            try {
              database.exec("DELETE FROM relationships");
              const insert = database.prepare(`
                INSERT INTO relationships (
                  source_file, source_symbol, source_qualified_name, source_kind,
                  target_file, target_symbol, target_qualified_name, target_kind,
                  relation
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              `);
              for (const relationship of relationships) {
                insert.run(
                  relationship.sourceFile,
                  relationship.sourceSymbol,
                  relationship.sourceQualifiedName,
                  relationship.sourceKind,
                  relationship.targetFile,
                  relationship.targetSymbol,
                  relationship.targetQualifiedName,
                  relationship.targetKind,
                  relationship.relation,
                );
              }
              database.exec("COMMIT");
            } catch (error) {
              database.exec("ROLLBACK");
              throw error;
            }
          },
          catch: (cause) =>
            new RelationshipGraphError({
              cause,
              message: "Failed to replace relationship graph",
            }),
        }),

      findRelated: (symbol, limit = 20) =>
        Effect.try({
          try: () => {
            if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
              throw new RangeError("Relationship limit must be between 1 and 100");
            }
            const rows = database.prepare(`
              SELECT 'outgoing' AS direction, relation,
                source_file, source_symbol, source_qualified_name, source_kind,
                target_file, target_symbol, target_qualified_name, target_kind
              FROM relationships
              WHERE source_symbol = ? COLLATE NOCASE
                OR source_qualified_name = ? COLLATE NOCASE
              UNION ALL
              SELECT 'incoming' AS direction, relation,
                source_file, source_symbol, source_qualified_name, source_kind,
                target_file, target_symbol, target_qualified_name, target_kind
              FROM relationships
              WHERE target_symbol = ? COLLATE NOCASE
                OR target_qualified_name = ? COLLATE NOCASE
              ORDER BY relation, source_file
              LIMIT ?
            `).all(symbol, symbol, symbol, symbol, limit);
            return rows.map((row) => {
              if (!row || typeof row !== "object") {
                throw new Error("Relationship graph returned an invalid row");
              }
              return toRelatedSymbol(row);
            });
          },
          catch: (cause) =>
            new RelationshipGraphError({
              cause,
              message: `Failed to query relationships for ${symbol}`,
            }),
        }),
    });
  }),
);
