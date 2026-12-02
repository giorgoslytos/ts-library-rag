import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type OpenAI from "openai";
import { makeBatchEmbedder, makeEmbedder } from "./Embeddings.js";

describe("Embeddings", () => {
  it("adds the document prefix and extracts the first embedding", async () => {
    const create = vi.fn().mockResolvedValue({
      data: [{ embedding: [0.1, 0.2, 0.3] }],
    });
    const client = {
      embeddings: { create },
    } as unknown as OpenAI;

    const embed = makeEmbedder(client, "http://embedding-provider/v1", "nomic")(
      "search_document",
    );
    const result = await Effect.runPromise(embed("Effect"));

    expect(result).toEqual([0.1, 0.2, 0.3]);
    expect(create).toHaveBeenCalledWith({
      model: "nomic",
      input: "search_document: Effect",
    });
  });

  it("returns a tagged error when the embedding provider returns no embedding", async () => {
    const client = {
      embeddings: {
        create: vi.fn().mockResolvedValue({ data: [] }),
      },
    } as unknown as OpenAI;

    const embed = makeEmbedder(client, "http://embedding-provider/v1", "nomic")(
      "search_query",
    );
    const exit = await Effect.runPromiseExit(embed("missing"));

    expect(exit._tag).toBe("Failure");
  });

  it("embeds multiple documents in one request and preserves input order", async () => {
    const create = vi.fn().mockResolvedValue({
      data: [
        { index: 1, embedding: [0.4, 0.5] },
        { index: 0, embedding: [0.1, 0.2] },
      ],
    });
    const client = {
      embeddings: { create },
    } as unknown as OpenAI;

    const embed = makeBatchEmbedder(client, "http://embedding-provider/v1", "nomic")(
      "search_document",
    );
    const result = await Effect.runPromise(embed(["first", "second"]));

    expect(result).toEqual([
      [0.1, 0.2],
      [0.4, 0.5],
    ]);
    expect(create).toHaveBeenCalledWith({
      model: "nomic",
      input: ["search_document: first", "search_document: second"],
    });
  });

  it("fails when the embedding provider omits an embedding from a batch", async () => {
    const client = {
      embeddings: {
        create: vi.fn().mockResolvedValue({
          data: [{ index: 0, embedding: [0.1, 0.2] }],
        }),
      },
    } as unknown as OpenAI;

    const embed = makeBatchEmbedder(client, "http://embedding-provider/v1", "nomic")(
      "search_document",
    );
    const exit = await Effect.runPromiseExit(embed(["first", "second"]));

    expect(exit._tag).toBe("Failure");
  });

  it("supports an empty prefix without inserting a colon", async () => {
    const create = vi.fn().mockResolvedValue({
      data: [{ index: 0, embedding: [0.2, 0.3] }],
    });
    const client = {
      embeddings: { create },
    } as unknown as OpenAI;

    const embed = makeBatchEmbedder(client, "http://embedding-provider/v1", "openai")(
      "",
    );
    const result = await Effect.runPromise(embed(["plain text"]));

    expect(result).toEqual([[0.2, 0.3]]);
    expect(create).toHaveBeenCalledWith({
      model: "openai",
      input: ["plain text"],
    });
  });
});
