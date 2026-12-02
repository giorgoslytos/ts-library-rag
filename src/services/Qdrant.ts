import "dotenv/config";
import {
  Console,
  Context,
  Effect,
  Layer,
  Schema,
} from "effect";
import { execFile } from "node:child_process";
import * as path from "node:path";
import { applicationRoot, AppConfig } from "../config.js";
import type { ChunkKind } from "../domain/DocumentChunk.js";

export interface QdrantPoint {
  readonly id: string;
  readonly vector: readonly number[];
  readonly payload: Record<string, unknown>;
}

export interface QdrantSearchResult {
  readonly id: string;
  readonly score: number;
  readonly payload: Record<string, unknown>;
}

export class QdrantError extends Schema.TaggedError<QdrantError>()(
  "QdrantError",
  {
    cause: Schema.Unknown,
    message: Schema.String,
  },
) {}

export class Qdrant extends Context.Service<
  Qdrant,
  {
    readonly ensureAvailable: () => Effect.Effect<void, QdrantError>;
    readonly initializeCollection: (
      dimension: number,
      embeddingModel?: string,
    ) => Effect.Effect<void, QdrantError>;
    readonly upsertPoints: (
      points: readonly QdrantPoint[],
      wait?: boolean,
    ) => Effect.Effect<void, QdrantError>;
    readonly deletePointsByFile: (
      filePath: string,
      wait?: boolean,
    ) => Effect.Effect<void, QdrantError>;
    readonly deletePointsByFiles: (
      filePaths: readonly string[],
      wait?: boolean,
    ) => Effect.Effect<void, QdrantError>;
    readonly deletePointsByIds: (
      ids: readonly string[],
      wait?: boolean,
    ) => Effect.Effect<void, QdrantError>;
    readonly searchPoints: (
      vector: readonly number[],
      limit: number,
      kinds?: readonly ChunkKind[],
    ) => Effect.Effect<readonly QdrantSearchResult[], QdrantError>;
  }
>()("@app/Qdrant") {}

const isQdrantReady = async (qdrantUrl: string): Promise<boolean> => {
  try {
    const response = await fetch(new URL("/readyz", qdrantUrl));
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
};

const startQdrantWithDockerCompose = (): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(
      "docker",
      [
        "compose",
        "-f",
        path.join(applicationRoot, "docker-compose.yml"),
        "up",
        "-d",
        "qdrant",
      ],
      {
        cwd: applicationRoot,
        windowsHide: true,
      },
      (error, _stdout, stderr) => {
        if (error) {
          const details = stderr.trim();
          reject(
            new Error(
              `Docker Compose could not start Qdrant: ${details || error.message}`,
              { cause: error },
            ),
          );
          return;
        }
        resolve();
      },
    );
  });

const isLoopbackUrl = (value: string): boolean => {
  try {
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "");
    return (
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "0.0.0.0" ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname)
    );
  } catch {
    return false;
  }
};

const request = (
  baseUrl: string,
  requestPath: string,
  method: string,
  body?: unknown,
): Effect.Effect<unknown, QdrantError> =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(`${baseUrl}${requestPath}`, {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

      if (!response.ok) {
        throw new Error(
          `Qdrant request failed (${response.status} ${response.statusText}): ${await response.text()}`,
        );
      }

      if (response.status === 204) return {};
      return await response.json();
    },
    catch: (cause) =>
      new QdrantError({
        cause,
        message: `Qdrant request failed: ${method} ${requestPath}`,
      }),
  });

export const QdrantLayer = Layer.effect(
  Qdrant,
  AppConfig.pipe(
    Effect.map(({ qdrantUrl, qdrantCollection, embedModel }) => {
      const collectionPath =
        `/collections/${encodeURIComponent(qdrantCollection)}`;

      const ensurePayloadIndexes = () =>
        Effect.all(
          ["filePath", "kind"].map((fieldName) =>
            request(
              qdrantUrl,
              `${collectionPath}/index`,
              "PUT",
              {
                field_name: fieldName,
                field_schema: "keyword",
              },
            ),
          ),
          { concurrency: 2 },
        ).pipe(Effect.asVoid);

      return Qdrant.of({
        ensureAvailable: () =>
          Effect.gen(function* () {
            if (yield* Effect.promise(() => isQdrantReady(qdrantUrl))) return;
            if (!isLoopbackUrl(qdrantUrl)) {
              return yield* Effect.fail(
                new QdrantError({
                  cause: null,
                  message:
                    `Qdrant is unavailable at ${qdrantUrl}. Automatic Docker startup ` +
                    "is only supported for a local Qdrant URL.",
                }),
              );
            }

            yield* Console.error(
              `Qdrant is unavailable at ${qdrantUrl}; starting it with docker-compose.yml...`,
            );
            yield* Effect.tryPromise({
              try: startQdrantWithDockerCompose,
              catch: (cause) =>
                new QdrantError({
                  cause,
                  message:
                    "Failed to start Qdrant with Docker Compose. Ensure Docker is installed and running.",
                }),
            });

            for (let attempt = 0; attempt < 30; attempt += 1) {
              if (yield* Effect.promise(() => isQdrantReady(qdrantUrl))) return;
              yield* Effect.promise(
                () => new Promise((resolve) => setTimeout(resolve, 1000)),
              );
            }

            return yield* Effect.fail(
              new QdrantError({
                cause: null,
                message:
                  `Qdrant did not become ready at ${qdrantUrl} after starting its Docker container.`,
              }),
            );
          }),

        initializeCollection: (dimension, embeddingModel) =>
          Effect.gen(function* () {
            const existing = yield* Effect.tryPromise({
              try: async () => {
                const response = await fetch(`${qdrantUrl}${collectionPath}`);
                if (response.status === 404) return null;
                if (!response.ok) {
                  throw new Error(
                    `Failed to inspect collection (${response.status} ${response.statusText})`,
                  );
                }
                return (await response.json()) as {
                  result?: {
                    config?: {
                      params?: {
                        vectors?: { size?: number };
                      };
                    };
                  };
                };
              },
              catch: (cause) =>
                new QdrantError({
                  cause,
                  message: `Failed to inspect Qdrant collection ${qdrantCollection}`,
                }),
            });

            if (existing === null) {
              yield* request(
                qdrantUrl,
                collectionPath,
                "PUT",
                {
                  vectors: {
                    size: dimension,
                    distance: "Cosine",
                  },
                },
              );
              yield* ensurePayloadIndexes();
              return;
            }

            const existingDimension =
              existing.result?.config?.params?.vectors?.size;
            if (
              existingDimension !== undefined &&
              existingDimension !== dimension
            ) {
              return yield* Effect.fail(
                new QdrantError({
                  cause: null,
                  message:
                    `Collection ${qdrantCollection} uses ${existingDimension} dimensions ` +
                    `but the embedding model uses ${dimension}`,
                }),
              );
            }

            const currentEmbeddingModel = embeddingModel ?? embedModel;
            const sample = yield* Effect.tryPromise({
              try: async () => {
                const response = await fetch(
                  `${qdrantUrl}${collectionPath}/points/scroll`,
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      limit: 1,
                      with_payload: true,
                    }),
                  },
                );
                if (!response.ok) {
                  throw new Error(
                    `Failed to inspect collection payload (${response.status} ${response.statusText})`,
                  );
                }
                return (await response.json()) as {
                  result?: {
                    points?: readonly {
                      payload?: Record<string, unknown>;
                    }[];
                  };
                };
              },
              catch: (cause) =>
                new QdrantError({
                  cause,
                  message: `Failed to inspect embedding metadata in ${qdrantCollection}`,
                }),
            });

            const existingEmbeddingModel =
              sample.result?.points?.[0]?.payload?.embeddingModel;
            if (
              typeof existingEmbeddingModel === "string" &&
              existingEmbeddingModel !== currentEmbeddingModel
            ) {
              return yield* Effect.fail(
                new QdrantError({
                  cause: null,
                  message:
                    `Collection ${qdrantCollection} was indexed with embedding model ` +
                    `${existingEmbeddingModel}, but ${currentEmbeddingModel} is configured`,
                }),
              );
            }
            yield* ensurePayloadIndexes();
          }),

        upsertPoints: (points, wait = true) =>
          Effect.gen(function* () {
            if (points.length === 0) return;
            yield* request(
              qdrantUrl,
              `${collectionPath}/points?wait=${wait ? "true" : "false"}`,
              "PUT",
              { points },
            );
          }),

        deletePointsByFile: (filePath, wait = true) =>
          request(
            qdrantUrl,
            `${collectionPath}/points/delete?wait=${wait ? "true" : "false"}`,
            "POST",
            {
              filter: {
                must: [
                  {
                    key: "filePath",
                    match: { value: filePath },
                  },
                ],
              },
            },
          ).pipe(Effect.asVoid),

        deletePointsByFiles: (filePaths, wait = true) =>
          Effect.gen(function* () {
            if (filePaths.length === 0) return;
            yield* request(
              qdrantUrl,
              `${collectionPath}/points/delete?wait=${wait ? "true" : "false"}`,
              "POST",
              {
                filter: {
                  must: [
                    {
                      key: "filePath",
                      match: { any: [...filePaths] },
                    },
                  ],
                },
              },
            );
          }),

        deletePointsByIds: (ids, wait = true) =>
          Effect.gen(function* () {
            if (ids.length === 0) return;
            yield* request(
              qdrantUrl,
              `${collectionPath}/points/delete?wait=${wait ? "true" : "false"}`,
              "POST",
              {
                points: [...ids],
              },
            );
          }),

        searchPoints: (vector, limit, kinds) =>
          request(
            qdrantUrl,
            `${collectionPath}/points/search`,
            "POST",
            {
              vector,
              limit,
              with_payload: true,
              ...(kinds && kinds.length > 0
                ? {
                    filter: {
                      must: [
                        {
                          key: "kind",
                          match: { any: [...kinds] },
                        },
                      ],
                    },
                  }
                : {}),
            },
          ).pipe(
            Effect.map((response) => {
              const result = (
                response as {
                  result?: readonly QdrantSearchResult[];
                }
              ).result;
              return result ?? [];
            }),
          ),
      });
    }),
  ),
);
