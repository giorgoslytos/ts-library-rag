import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigProvider, Effect } from "effect";
import { RelationshipGraph, RelationshipGraphLayer } from "./RelationshipGraph.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("RelationshipGraph", () => {
  it("supports exact incoming and outgoing symbol lookups", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "rag-graph-db-"),
    );
    tempDirs.push(directory);
    const provider = ConfigProvider.fromUnknown({
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      CHAT_MODEL: "chat",
      EMBEDDING_MODEL: "embed",
      QDRANT_URL: "http://qdrant",
      QDRANT_COLLECTION: "test",
      LIBRARY_VERSION: "current",
      KNOWLEDGE_DIR: directory,
      RELATIONSHIPS_DIR: directory,
      CHUNK_SIZE: 1000,
      TOP_K: 4,
    });

    const program = Effect.scoped(
      Effect.gen(function* () {
        const graph = yield* RelationshipGraph;
        yield* graph.replaceAll([
          {
            sourceFile: path.join(directory, "payments.ts"),
            sourceSymbol: "processPayment",
            sourceQualifiedName: "processPayment",
            sourceKind: "function",
            targetFile: path.join(directory, "charges.ts"),
            targetSymbol: "chargeCard",
            targetQualifiedName: "chargeCard",
            targetKind: "function",
            relation: "calls",
          },
        ]);
        const incoming = yield* graph.findRelated("chargeCard");
        const outgoing = yield* graph.findRelated("PROCESSPAYMENT");
        return { incoming, outgoing };
      }).pipe(
        Effect.provide(RelationshipGraphLayer),
        Effect.provide(ConfigProvider.layer(provider)),
      ),
    );

    const result = await Effect.runPromise(program);
    expect(result.incoming).toEqual([
      expect.objectContaining({
        direction: "incoming",
        sourceSymbol: "processPayment",
        targetSymbol: "chargeCard",
        relation: "calls",
      }),
    ]);
    expect(result.outgoing).toEqual([
      expect.objectContaining({
        direction: "outgoing",
        sourceSymbol: "processPayment",
        targetSymbol: "chargeCard",
        relation: "calls",
      }),
    ]);
  });
});
