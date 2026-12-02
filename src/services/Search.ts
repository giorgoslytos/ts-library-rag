import {
  Context,
  Effect,
  Layer,
  Schema,
} from "effect";
import { AppConfig } from "../config.js";
import type { ChunkKind } from "../domain/DocumentChunk.js";
import { Embeddings } from "./Embeddings.js";
import { LexicalSearch } from "./LexicalSearch.js";
import { Qdrant } from "./Qdrant.js";

export interface SearchResult {
  readonly score: number;
  readonly filePath: string;
  readonly moduleName: string;
  readonly kind: ChunkKind;
  readonly symbolName: string | null;
  readonly symbolPath: string | null;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly content: string;
  readonly enrichedContent: string;
  readonly version: string | null;
}

export class SearchError extends Schema.TaggedError<SearchError>()(
  "SearchError",
  {
    cause: Schema.Unknown,
    message: Schema.String,
  },
) {}

export class Search extends Context.Service<
  Search,
  {
    readonly search: (
      query: string,
      limit?: number,
      kinds?: readonly ChunkKind[],
    ) => Effect.Effect<readonly SearchResult[], SearchError>;
  }
>()("@app/Search") {}

const stringPayload = (
  payload: Record<string, unknown>,
  key: string,
): string | null =>
  typeof payload[key] === "string" ? payload[key] : null;

const numberPayload = (
  payload: Record<string, unknown>,
  key: string,
): number | null =>
  typeof payload[key] === "number" ? payload[key] : null;

const chunkKinds = new Set<ChunkKind>([
  "markdown-doc",
  "migration-guide",
  "example",
  "source-declaration",
]);

const kindPayload = (
  payload: Record<string, unknown>,
): ChunkKind => {
  const kind = stringPayload(payload, "kind");
  return kind && chunkKinds.has(kind as ChunkKind)
    ? (kind as ChunkKind)
    : "source-declaration";
};

const reciprocalRankConstant = 60;
const candidateMultiplier = 5;

const makeResultKey = (result: SearchResult): string =>
  [
    result.filePath,
    result.symbolPath ?? "",
    result.startLine ?? "",
    result.endLine ?? "",
    result.content,
  ].join("\u0000");

const toSearchResult = (
  payload: Record<string, unknown>,
  score: number,
): SearchResult => ({
  score,
  filePath: stringPayload(payload, "filePath") ?? "unknown",
  moduleName: stringPayload(payload, "moduleName") ?? "unknown",
  kind: kindPayload(payload),
  symbolName: stringPayload(payload, "symbolName"),
  symbolPath: stringPayload(payload, "symbolPath"),
  startLine: numberPayload(payload, "startLine"),
  endLine: numberPayload(payload, "endLine"),
  content: stringPayload(payload, "content") ?? "",
  enrichedContent: stringPayload(payload, "enrichedContent") ?? "",
  version: stringPayload(payload, "version"),
});

export const SearchLayer = Layer.effect(
  Search,
  Effect.gen(function* () {
    const { topK } = yield* AppConfig;
    const embeddings = yield* Embeddings;
    const lexicalSearch = yield* LexicalSearch;
    const qdrant = yield* Qdrant;

    return Search.of({
      search: (query, limit = topK, kinds) =>
        Effect.gen(function* () {
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            return yield* Effect.fail(
              new SearchError({
                cause: null,
                message: "Search limit must be an integer between 1 and 100",
              }),
            );
          }

          const vector = yield* embeddings.embedQuery(query).pipe(
            Effect.mapError((cause) =>
              new SearchError({
                cause,
                message: `Failed to embed search query: ${query}`,
              }),
            ),
          );

          const candidateLimit = Math.min(
            100,
            Math.max(limit * candidateMultiplier, 20),
          );
          const [vectorMatches, lexicalMatches] = yield* Effect.all(
            [
              qdrant.searchPoints(vector, candidateLimit, kinds).pipe(
                Effect.mapError(
                  (cause) =>
                    new SearchError({
                      cause,
                      message: "Failed to search the Qdrant collection",
                    }),
                ),
              ),
              lexicalSearch.search(query, candidateLimit, kinds).pipe(
                Effect.mapError(
                  (cause) =>
                    new SearchError({
                      cause,
                      message: "Failed to search the lexical index",
                    }),
                ),
              ),
            ] as const,
            { concurrency: 2 },
          );

          const fused = new Map<
            string,
            { result: SearchResult; score: number }
          >();
          const addRankedResults = (
            results: readonly { key: string; result: SearchResult }[],
          ) => {
            results.forEach(({ key, result }, index) => {
              const contribution =
                1 / (reciprocalRankConstant + index + 1);
              const current = fused.get(key);
              if (current) current.score += contribution;
              else fused.set(key, { result, score: contribution });
            });
          };

          addRankedResults(
            vectorMatches.map((match) => {
              const result = toSearchResult(match.payload, match.score);
              return {
                key: makeResultKey(result),
                result,
              };
            }),
          );
          addRankedResults(
            lexicalMatches.map((match) => {
              const result: SearchResult = {
                score: 0,
                filePath: match.filePath,
                moduleName: match.moduleName,
                kind: match.kind,
                symbolName: match.symbolName,
                symbolPath: match.symbolPath,
                startLine: match.startLine,
                endLine: match.endLine,
                content: match.content,
                enrichedContent: match.enrichedContent,
                version: match.version,
              };
              return { key: makeResultKey(result), result };
            }),
          );

          const normalizedQuery = query.trim().toLowerCase();
          return [...fused.values()]
            .map(({ result, score }) => {
              const symName = result.symbolName?.toLowerCase() ?? "";
              const symPath = result.symbolPath?.toLowerCase() ?? "";
              const exactBoost =
                normalizedQuery.length > 0 &&
                (symName === normalizedQuery ||
                  symPath === normalizedQuery ||
                  symPath.endsWith(`.${normalizedQuery}`))
                  ? 0.05
                  : 0;
              return { ...result, score: score + exactBoost };
            })
            .sort((left, right) => right.score - left.score)
            .slice(0, limit);
        }),
    });
  }),
);
