import {
  Array as A,
  Context,
  Effect,
  Layer,
  Option as O,
  pipe,
  Schema,
} from "effect";
import OpenAI from "openai";
import { AppConfig } from "../config.js";
import OpenAIClient from "./OpenAIClient.js";

export class EmbeddingError extends Schema.TaggedError<EmbeddingError>()(
  "EmbeddingError",
  {
    cause: Schema.Unknown,
    message: Schema.String,
  },
) {}

export class Embeddings extends Context.Service<
  Embeddings,
  {
    readonly embedQuery: (
      text: string,
    ) => Effect.Effect<number[], EmbeddingError>;
    readonly embedDocument: (
      text: string,
    ) => Effect.Effect<number[], EmbeddingError>;
    readonly embedDocuments: (
      texts: readonly string[],
    ) => Effect.Effect<number[][], EmbeddingError>;
  }
>()("@app/Embeddings") {}

const formatEmbeddingInput = (prefix: string, text: string): string => {
  const trimmed = prefix.trim();
  if (trimmed.length === 0) return text;
  return trimmed.endsWith(":") ? `${trimmed} ${text}` : `${trimmed}: ${text}`;
};

// 1. Pure constructor taking already-resolved dependencies
export const makeEmbedder =
  (client: OpenAI, baseUrl: string, model: string) =>
  (prefix: string) =>
  (text: string): Effect.Effect<number[], EmbeddingError> =>
    pipe(
      Effect.tryPromise({
        try: () =>
          client.embeddings.create({
            model,
            input: formatEmbeddingInput(prefix, text),
          }),
        catch: (cause) =>
          new EmbeddingError({
            cause,
            message: `Failed to generate ${prefix || "raw"} embedding with ${model} from ${baseUrl}`,
          }),
      }),
      Effect.flatMap((response) =>
        pipe(
          response.data,
          A.head,
          O.map((item) => item.embedding),
          Effect.fromOption(
            () =>
              new EmbeddingError({
                cause: null,
                message: "Embedding provider returned an empty embedding array",
              }),
          ),
        ),
      ),
    );

export const makeBatchEmbedder =
  (client: OpenAI, baseUrl: string, model: string) =>
  (prefix: string) =>
  (texts: readonly string[]): Effect.Effect<number[][], EmbeddingError> => {
    if (texts.length === 0) return Effect.succeed([]);

    return Effect.tryPromise({
      try: async () => {
        const response = await client.embeddings.create({
          model,
          input: texts.map((text) => formatEmbeddingInput(prefix, text)),
        });
        const vectors = new Map<number, number[]>();

        for (const item of response.data) {
          if (
            !Number.isInteger(item.index) ||
            item.index < 0 ||
            item.index >= texts.length ||
            vectors.has(item.index)
          ) {
            throw new Error("Embedding provider returned invalid embedding indexes");
          }
          vectors.set(item.index, item.embedding);
        }

        if (vectors.size !== texts.length) {
          throw new Error(
            `Embedding provider returned ${vectors.size} embeddings for ${texts.length} inputs`,
          );
        }

        return Array.from({ length: texts.length }, (_, index) => {
          const vector = vectors.get(index);
          if (!vector) {
            throw new Error(`Embedding provider omitted embedding ${index}`);
          }
          return vector;
        });
      },
      catch: (cause) =>
        new EmbeddingError({
          cause,
          message: `Failed to generate ${prefix || "raw"} embeddings with ${model} from ${baseUrl}`,
        }),
    });
  };

// 2. Resolve dependencies once in the Layer and inject them
export const EmbeddingsLayer = Layer.effect(
  Embeddings,
  pipe(
    Effect.all({
      client: OpenAIClient,
      config: AppConfig,
    }),
    Effect.map(
      ({
        client,
        config: {
          embeddingProviderUrl,
          embedModel,
          embeddingQueryPrefix,
          embeddingDocumentPrefix,
        },
      }) => {
        const embedWith = makeEmbedder(client, embeddingProviderUrl, embedModel);
        return Embeddings.of({
          embedQuery: embedWith(embeddingQueryPrefix),
          embedDocument: embedWith(embeddingDocumentPrefix),
          embedDocuments: makeBatchEmbedder(
            client,
            embeddingProviderUrl,
            embedModel,
          )(embeddingDocumentPrefix),
        });
      },
    ),
  ),
);
