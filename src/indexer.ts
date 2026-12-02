import "dotenv/config";
import { ConfigProvider, Effect, Layer, pipe } from "effect";
import { resolveUserPath } from "./config.js";
import { ChunkerLayer } from "./services/Chunker.js";
import { EmbeddingsLayer } from "./services/Embeddings.js";
import { LexicalSearchLayer } from "./services/LexicalSearch.js";
import { OpenAIClientLayer } from "./services/OpenAIClient.js";
import { Indexer, IndexerLayer } from "./services/Indexer.js";
import { QdrantLayer } from "./services/Qdrant.js";
import { RelationshipGraphLayer } from "./services/RelationshipGraph.js";

const targetDir = process.argv[2]?.trim();
const configLayer = ConfigProvider.layerAdd(
  ConfigProvider.fromUnknown(
    targetDir ? { KNOWLEDGE_DIR: resolveUserPath(targetDir) } : {},
  ),
  { asPrimary: true },
);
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
  const result = yield* indexer.indexKnowledge();
  const updatedFileCount = Math.max(0, result.fileCount - result.skippedFileCount);
  console.log(
    `Done. Indexed ${result.chunkCount} chunks from ${updatedFileCount} updated files ` +
      `(${result.skippedFileCount} unchanged skipped) and ${result.relationshipCount} code relationships.`,
  );
});

Effect.runPromise(Effect.scoped(pipe(program, Effect.provide(indexerLayer)))).catch(
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
