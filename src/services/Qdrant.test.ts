import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigProvider, Effect } from "effect";
import { Qdrant, QdrantLayer } from "./Qdrant.js";

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn((
    _command: string,
    _args: readonly string[],
    _options: unknown,
    callback: (
      error: Error | null,
      stdout: string,
      stderr: string,
    ) => void,
  ) => callback(null, "", "")),
}));

vi.mock("node:child_process", () => ({ execFile: execFileMock }));

const provider = ConfigProvider.fromUnknown({
  EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
  CHAT_MODEL: "chat",
  EMBEDDING_MODEL: "embed",
  QDRANT_URL: "http://qdrant",
  QDRANT_COLLECTION: "test",
  LIBRARY_VERSION: "current",
  KNOWLEDGE_DIR: "./knowledge",
  CHUNK_SIZE: 1000,
  TOP_K: 4,
  RELATIONSHIPS_DIR: "./.data",
});

afterEach(() => {
  vi.unstubAllGlobals();
  execFileMock.mockClear();
});

describe("Qdrant", () => {
  it("recognizes an already-ready Qdrant server", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("OK", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const program = Effect.gen(function* () {
      const qdrant = yield* Qdrant;
      yield* qdrant.ensureAvailable();
    }).pipe(
      Effect.provide(QdrantLayer),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    await Effect.runPromise(program);
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("http://qdrant/readyz"),
    );
  });

  it("starts the local Qdrant service with Docker Compose when unavailable", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValueOnce(new Response("OK", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const localProvider = ConfigProvider.fromUnknown({
      QDRANT_URL: "http://127.0.0.1:6333",
      QDRANT_COLLECTION: "test",
      EMBEDDING_PROVIDER_URL: "http://embedding-provider/v1",
      CHAT_MODEL: "chat",
      EMBEDDING_MODEL: "embed",
      RELATIONSHIPS_DIR: "./.data",
    });
    const program = Effect.gen(function* () {
      const qdrant = yield* Qdrant;
      yield* qdrant.ensureAvailable();
    }).pipe(
      Effect.provide(QdrantLayer),
      Effect.provide(ConfigProvider.layer(localProvider)),
    );

    await Effect.runPromise(program);
    expect(execFileMock).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["compose", "up", "-d", "qdrant"]),
      expect.objectContaining({ cwd: expect.any(String) }),
      expect.any(Function),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("creates a collection with the embedding dimension and payload indexes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const program = Effect.gen(function* () {
      const qdrant = yield* Qdrant;
      yield* qdrant.initializeCollection(768);
    }).pipe(
      Effect.provide(QdrantLayer),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    await Effect.runPromise(program);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://qdrant/collections/test",
      expect.objectContaining({
        method: "PUT",
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "http://qdrant/collections/test/index",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      "http://qdrant/collections/test/index",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("rejects a collection with an incompatible dimension", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            result: {
              config: {
                params: {
                  vectors: { size: 384 },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const program = Effect.gen(function* () {
      const qdrant = yield* Qdrant;
      yield* qdrant.initializeCollection(768);
    }).pipe(
      Effect.provide(QdrantLayer),
      Effect.provide(ConfigProvider.layer(provider)),
    );

    await expect(Effect.runPromise(program)).rejects.toBeDefined();
  });
});
