import { Schema } from "effect";

export const ChunkKind = Schema.Literals([
  "source-declaration",
  "migration-guide",
  "example",
  "markdown-doc",
]);

export type ChunkKind = typeof ChunkKind.Type;

export class DocumentChunk extends Schema.Class<DocumentChunk>("DocumentChunk")(
  {
    id: Schema.String,
    filePath: Schema.String,
    moduleName: Schema.String,
    kind: ChunkKind,
    symbolName: Schema.OptionFromNullOr(Schema.String),
    symbolPath: Schema.String,
    startLine: Schema.Number,
    endLine: Schema.Number,
    content: Schema.String,
    enrichedContent: Schema.String,
  },
) {}
