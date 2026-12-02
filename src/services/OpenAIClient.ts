import { Context, Effect, Layer } from "effect";
import OpenAI from "openai";
import { AppConfig } from "../config.js";

export default class OpenAIClient extends Context.Service<
  OpenAIClient,
  OpenAI
>()("@app/OpenAIClient") {}

export const OpenAIClientLayer = Layer.effect(
  OpenAIClient,
  AppConfig.pipe(
    Effect.map(
      ({ embeddingProviderUrl, embeddingApiKey }) =>
        new OpenAI({
          baseURL: embeddingProviderUrl,
          apiKey: embeddingApiKey || "not-required",
        }),
    ),
  ),
);
