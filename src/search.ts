import "dotenv/config";
import { ConfigProvider, Effect, Layer, pipe } from "effect";
import { EmbeddingsLayer } from "./services/Embeddings.js";
import { LexicalSearchLayer } from "./services/LexicalSearch.js";
import { OpenAIClientLayer } from "./services/OpenAIClient.js";
import { QdrantLayer } from "./services/Qdrant.js";
import { Search, SearchLayer } from "./services/Search.js";

const query = process.argv.slice(2).join(" ");

if (query.length === 0) {
  console.error('Usage: npm run search -- "How do Layers work?"');
  process.exitCode = 1;
} else {
  const configLayer = ConfigProvider.layer(ConfigProvider.fromEnv());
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

  const program = Effect.gen(function* () {
    const search = yield* Search;
    return yield* search.search(query);
  });

  Effect.runPromise(Effect.scoped(pipe(program, Effect.provide(searchLayer))))
    .then((results) => {
      console.log(JSON.stringify(results, null, 2));
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
