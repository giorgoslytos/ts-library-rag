import {
  Context,
  Effect,
  Layer,
  Option as O,
  Schema,
} from "effect";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { API as TypeScriptAPI } from "typescript/async";
import type { Node as TSNode } from "typescript/ast";
import * as AST from "typescript/ast/is";
import {
  AppConfig,
  resolveConfiguredLibraryVersion,
} from "../config.js";
import { ChunkKind, DocumentChunk } from "../domain/DocumentChunk.js";
import { analyzeRelationships } from "./RelationshipAnalyzer.js";
import type { CodeRelationship } from "./RelationshipGraph.js";

export class ChunkError extends Schema.TaggedError<ChunkError>()("ChunkError", {
  cause: Schema.Unknown,
  filePath: Schema.String,
  message: Schema.String,
}) {}

export interface RawDocument {
  readonly filePath: string;
  readonly displayPath?: string;
  readonly content: string;
  readonly moduleName?: string;
  readonly version?: string;
}

export class Chunker extends Context.Service<
  Chunker,
  {
    readonly chunkDocument: (
      doc: RawDocument,
    ) => Effect.Effect<readonly DocumentChunk[], ChunkError>;
    readonly analyzeRelationships: (
      files: readonly string[],
    ) => Effect.Effect<readonly CodeRelationship[], ChunkError>;
  }
>()("@app/Chunker") {}

// -----------------------------------------------------------------------------
// Pure Metadata & Formatting Helpers
// -----------------------------------------------------------------------------

const inferKind = (filePath: string): ChunkKind => {
  const normalized = filePath.toLowerCase();
  if (normalized.includes("migration")) return "migration-guide";
  if (normalized.includes("example")) return "example";
  if (normalized.endsWith(".md") || normalized.endsWith(".mdx")) {
    return "markdown-doc";
  }
  return "source-declaration";
};

const inferModuleName = (filePath: string): string =>
  path.basename(filePath, path.extname(filePath));

const makeDeterministicId = (
  filePath: string,
  symbolPath: string,
  content: string,
  occurrence = 0,
): string =>
  crypto
    .createHash("sha256")
    .update(
      occurrence === 0
        ? `${filePath}::${symbolPath}::${content}`
        : `${filePath}::${symbolPath}::${content}::${occurrence}`,
    )
    .digest("hex");

const createIdAllocator = () => {
  const seen = new Map<string, number>();
  return (filePath: string, symbolPath: string, content: string): string => {
    const key = `${filePath}\0${symbolPath}\0${content}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return makeDeterministicId(filePath, symbolPath, content, occurrence);
  };
};

const formatEnrichedContent = (params: {
  filePath: string;
  moduleName: string;
  kind: ChunkKind;
  symbolName: string | null;
  symbolPath: string;
  version: string;
  content: string;
}): string =>
  [
    `File: ${params.filePath}`,
    `Module: ${params.moduleName}`,
    `Kind: ${params.kind}`,
    `Symbol: ${params.symbolName ?? "N/A"}`,
    `Symbol path: ${params.symbolPath}`,
    `Version: ${params.version}`,
    "",
    params.content,
  ].join("\n");

// -----------------------------------------------------------------------------
// 1. TypeScript AST Chunker (Preserves JSDoc + Declarations)
// -----------------------------------------------------------------------------

const extractSymbolName = (node: TSNode): string | null => {
  if (
    AST.isFunctionDeclaration(node) ||
    AST.isClassDeclaration(node) ||
    AST.isInterfaceDeclaration(node) ||
    AST.isTypeAliasDeclaration(node) ||
    AST.isEnumDeclaration(node) ||
    AST.isModuleDeclaration(node)
  ) {
    return node.name?.text ?? null;
  }
  if (AST.isVariableStatement(node)) {
    const firstDecl = node.declarationList.declarations[0];
    return firstDecl && AST.isIdentifier(firstDecl.name)
      ? firstDecl.name.text
      : null;
  }
  return null;
};

export const estimateTokenCount = (text: string): number =>
  (text.match(/[\p{L}\p{N}_]+|[^\s]/gu) ?? []).reduce(
    (count, token) => count + Math.max(1, Math.ceil(token.length / 4)),
    0,
  );

const getTokenBudget = (
  chunkSize: number,
  headerOverhead = 0,
): number => {
  if (!Number.isFinite(chunkSize) || chunkSize < 1) {
    throw new RangeError("CHUNK_SIZE must be a positive finite number");
  }
  const raw = Math.floor(chunkSize);
  if (headerOverhead > 0 && raw >= headerOverhead + 64) {
    return raw - headerOverhead;
  }
  return raw;
};

interface TextSlice {
  readonly text: string;
  readonly startLineOffset: number;
  readonly endLineOffset: number;
}

const splitOversizedLine = (line: string, maxTokens: number): string[] => {
  const parts = line.match(/\S+\s*/gu) ?? [line];
  const slices: string[] = [];
  let current = "";

  for (const part of parts) {
    if (estimateTokenCount(part) > maxTokens) {
      if (current.length > 0) {
        slices.push(current);
        current = "";
      }
      const characters = Array.from(part);
      const maxCharacters = Math.max(4, maxTokens * 4);
      for (let start = 0; start < characters.length; start += maxCharacters) {
        slices.push(
          characters.slice(start, start + maxCharacters).join(""),
        );
      }
      continue;
    }

    if (
      current.length > 0 &&
      estimateTokenCount(current + part) > maxTokens
    ) {
      slices.push(current);
      current = "";
    }
    current += part;
  }

  if (current.length > 0) slices.push(current);
  return slices;
};

const splitTextByTokenBudget = (
  text: string,
  maxTokens: number,
  overlap = 0,
): readonly TextSlice[] => {
  const budget = Math.max(1, Math.floor(maxTokens));
  const overlapBudget = Math.max(
    0,
    Math.min(budget - 1, Math.floor(overlap)),
  );
  if (estimateTokenCount(text) <= budget) {
    return [
      {
        text,
        startLineOffset: 0,
        endLineOffset: text.split("\n").length - 1,
      },
    ];
  }

  const lines = text.split("\n");
  const slices: TextSlice[] = [];
  let currentLines: string[] = [];
  let currentStartLine = 0;

  const flush = (endLine: number) => {
    const value = currentLines.join("\n");
    if (value.trim().length > 0) {
      slices.push({
        text: value,
        startLineOffset: currentStartLine,
        endLineOffset: endLine,
      });
    }
    if (overlapBudget === 0) {
      currentLines = [];
      return;
    }
    const retained: string[] = [];
    let retainedTokens = 0;
    for (let index = currentLines.length - 1; index >= 0; index -= 1) {
      const line = currentLines[index] ?? "";
      const lineTokens = estimateTokenCount(line);
      if (retainedTokens + lineTokens > overlapBudget) break;
      retained.unshift(line);
      retainedTokens += lineTokens;
    }
    currentLines = retained;
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    if (estimateTokenCount(line) > budget) {
      if (currentLines.length > 0) flush(lineIndex - 1);
      for (const part of splitOversizedLine(line, budget)) {
        slices.push({
          text: part,
          startLineOffset: lineIndex,
          endLineOffset: lineIndex,
        });
      }
      currentStartLine = lineIndex + 1;
      continue;
    }

    const proposed = [...currentLines, line].join("\n");
    if (
      currentLines.length > 0 &&
      estimateTokenCount(proposed) > budget
    ) {
      flush(lineIndex - 1);
      currentStartLine = lineIndex;
    } else if (currentLines.length === 0) {
      currentStartLine = lineIndex;
    }
    currentLines.push(line);
  }
  if (currentLines.length > 0) flush(lines.length - 1);

  return slices;
};

const lineNumberAt = (
  sourceFile: ReturnType<TSNode["getSourceFile"]>,
  position: number,
): number =>
  sourceFile.getLineAndCharacterOfPosition(position).line + 1;

interface ChunkUnit {
  readonly symbol: string | null;
  readonly symbolPath: string;
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
}

const getMemberName = (
  node: TSNode,
  sourceFile: ReturnType<TSNode["getSourceFile"]>,
  index: number,
): string => {
  if (AST.isConstructorDeclaration(node)) return "constructor";
  if (
    AST.isMethodDeclaration(node) ||
    AST.isPropertyDeclaration(node) ||
    AST.isGetAccessorDeclaration(node) ||
    AST.isSetAccessorDeclaration(node)
  ) {
    return AST.isIdentifier(node.name)
      ? node.name.text
      : node.name.getText(sourceFile);
  }
  return `member-${index + 1}`;
};

const splitFunctionBody = (
  node: TSNode,
  sourceFile: ReturnType<TSNode["getSourceFile"]>,
  symbol: string | null,
  symbolPath: string,
  maxTokens: number,
): readonly ChunkUnit[] | null => {
  let body: TSNode | undefined;
  if (
    AST.isFunctionDeclaration(node) ||
    AST.isMethodDeclaration(node) ||
    AST.isConstructorDeclaration(node) ||
    AST.isGetAccessorDeclaration(node) ||
    AST.isSetAccessorDeclaration(node)
  ) {
    body = node.body;
  } else if (AST.isVariableStatement(node)) {
    const declaration = node.declarationList.declarations[0];
    const initializer = declaration?.initializer;
    if (
      initializer &&
      (AST.isArrowFunction(initializer) ||
        AST.isFunctionExpression(initializer))
    ) {
      body = initializer.body;
    }
  }
  if (!body || !AST.isBlock(body) || body.statements.length === 0) return null;

  const prefixLength = body.getStart(sourceFile) - node.getFullStart();
  const prefix = `${node.getFullText(sourceFile).slice(0, prefixLength).trim()} {`;
  const suffix = "}";
  const statementBudget = Math.max(
    1,
    maxTokens - estimateTokenCount(prefix) - estimateTokenCount(suffix),
  );
  const units: ChunkUnit[] = [];
  const nodeStartLine = lineNumberAt(sourceFile, node.getFullStart());
  const nodeEndLine = lineNumberAt(sourceFile, node.getEnd());
  let statements: string[] = [];
  let sliceStartLine = nodeStartLine;
  let sliceEndLine = nodeStartLine;

  const flush = () => {
    if (statements.length === 0) return;
    units.push({
      symbol,
      symbolPath,
      text: `${prefix}\n${statements.join("\n")}\n${suffix}`,
      startLine: units.length === 0 ? nodeStartLine : sliceStartLine,
      endLine: Math.max(
        units.length === 0 ? nodeStartLine : sliceStartLine,
        sliceEndLine,
      ),
    });
    statements = [];
  };

  for (const statement of body.statements) {
    const text = statement.getFullText(sourceFile).trim();
    if (text.length === 0) continue;
    const stmtStartLine = lineNumberAt(sourceFile, statement.getFullStart());
    const stmtEndLine = lineNumberAt(sourceFile, statement.getEnd());

    if (estimateTokenCount(text) > statementBudget) {
      flush();
      for (const slice of splitTextByTokenBudget(text, statementBudget)) {
        units.push({
          symbol,
          symbolPath,
          text: `${prefix}\n${slice.text}\n${suffix}`,
          startLine:
            units.length === 0
              ? nodeStartLine
              : stmtStartLine + slice.startLineOffset,
          endLine: Math.min(nodeEndLine, stmtStartLine + slice.endLineOffset),
        });
      }
      continue;
    }

    const proposed = [...statements, text].join("\n");
    if (
      statements.length > 0 &&
      estimateTokenCount(proposed) > statementBudget
    ) {
      flush();
    }
    if (statements.length === 0) {
      sliceStartLine = stmtStartLine;
    }
    statements.push(text);
    sliceEndLine = stmtEndLine;
  }
  flush();
  return units;
};

const splitClassMembers = (
  node: TSNode,
  sourceFile: ReturnType<TSNode["getSourceFile"]>,
  parentPath: string,
  maxTokens: number,
): readonly ChunkUnit[] => {
  const members =
    AST.isClassDeclaration(node) || AST.isInterfaceDeclaration(node)
      ? node.members
      : [];
  const units: ChunkUnit[] = [];
  let groupedMembers: string[] = [];
  let groupedNames: string[] = [];
  let groupStartLine = 0;
  let groupEndLine = 0;

  const flushGroup = () => {
    if (groupedMembers.length === 0) return;
    const text = groupedMembers.join("\n\n");
    const symbol = groupedNames.join(", ");
    units.push({
      symbol,
      symbolPath: groupedNames
        .map((name) => `${parentPath}.${name}`)
        .join(", "),
      text,
      startLine: groupStartLine,
      endLine: groupEndLine,
    });
    groupedMembers = [];
    groupedNames = [];
  };

  members.forEach((member, index) => {
    const name = getMemberName(member, sourceFile, index);
    const text = member.getFullText(sourceFile).trim();
    if (text.length === 0) return;

    const startLine = lineNumberAt(sourceFile, member.getFullStart());
    const endLine = lineNumberAt(sourceFile, member.getEnd());
    if (estimateTokenCount(text) > maxTokens) {
      flushGroup();
      const bodyUnits = splitFunctionBody(
        member,
        sourceFile,
        name,
        `${parentPath}.${name}`,
        maxTokens,
      );
      if (bodyUnits) units.push(...bodyUnits);
      else {
        for (const slice of splitTextByTokenBudget(text, maxTokens)) {
          units.push({
            symbol: name,
            symbolPath: `${parentPath}.${name}`,
            text: slice.text,
            startLine: startLine + slice.startLineOffset,
            endLine: startLine + slice.endLineOffset,
          });
        }
      }
      return;
    }

    const proposed = [...groupedMembers, text].join("\n\n");
    if (
      groupedMembers.length > 0 &&
      estimateTokenCount(proposed) > maxTokens
    ) {
      flushGroup();
    }
    if (groupedMembers.length === 0) groupStartLine = startLine;
    groupedMembers.push(text);
    groupedNames.push(name);
    groupEndLine = endLine;
  });

  flushGroup();
  return units;
};

export const chunkTypeScript = async (
  doc: RawDocument,
  version: string,
  chunkSize: number,
  tsApi: TypeScriptAPI,
  chunkOverlap = 0,
): Promise<readonly DocumentChunk[]> => {
  const retainedFile = await tsApi.createSourceFile(doc.filePath, doc.content);
  try {
    const sourceFile = retainedFile.sourceFile;

    const kind = inferKind(doc.filePath);
    const moduleName = doc.moduleName ?? inferModuleName(doc.filePath);
    const displayPath = doc.displayPath ?? doc.filePath;
    const headerOverhead = estimateTokenCount(
      formatEnrichedContent({
        filePath: displayPath,
        moduleName,
        kind,
        symbolName: moduleName,
        symbolPath: moduleName,
        version,
        content: "",
      }),
    );

    const maxTokens = getTokenBudget(chunkSize, headerOverhead);
    const units: ChunkUnit[] = [];
    let smallGroupTexts: string[] = [];
    let smallGroupSymbols: string[] = [];
    let smallGroupStartLine = 0;
    let smallGroupEndLine = 0;

    const flushSmallGroup = () => {
      if (smallGroupTexts.length === 0) return;
      const text = smallGroupTexts.join("\n\n");
      const uniqueSymbols = [...new Set(smallGroupSymbols)];
      const symbol =
        uniqueSymbols.length > 0 ? uniqueSymbols.join(", ") : null;
      const symbolPath = symbol ?? moduleName;
      units.push({
        symbol,
        symbolPath,
        text,
        startLine: smallGroupStartLine,
        endLine: smallGroupEndLine,
      });
      smallGroupTexts = [];
      smallGroupSymbols = [];
    };

    for (const node of sourceFile.statements) {
      if (AST.isImportDeclaration(node)) continue;

      const fullText = node.getFullText(sourceFile).trim();
      if (fullText.length === 0) continue;

      const symbol = extractSymbolName(node);
      const symbolPath = symbol ?? moduleName;
      const startLine = lineNumberAt(sourceFile, node.getFullStart());
      const endLine = lineNumberAt(sourceFile, node.getEnd());

      if (
        estimateTokenCount(fullText) > maxTokens &&
        (AST.isClassDeclaration(node) || AST.isInterfaceDeclaration(node))
      ) {
        flushSmallGroup();
        const memberUnits = splitClassMembers(
          node,
          sourceFile,
          symbolPath,
          maxTokens,
        );
        if (memberUnits.length > 0) units.push(...memberUnits);
        else {
          units.push({ symbol, symbolPath, text: fullText, startLine, endLine });
        }
        continue;
      }

      if (estimateTokenCount(fullText) > maxTokens) {
        flushSmallGroup();
        const bodyUnits = splitFunctionBody(
          node,
          sourceFile,
          symbol,
          symbolPath,
          maxTokens,
        );
        if (bodyUnits) {
          units.push(...bodyUnits);
          continue;
        }
        for (const slice of splitTextByTokenBudget(fullText, maxTokens, chunkOverlap)) {
          units.push({
            symbol,
            symbolPath,
            text: slice.text,
            startLine: startLine + slice.startLineOffset,
            endLine: startLine + slice.endLineOffset,
          });
        }
        continue;
      }

      const proposed = [...smallGroupTexts, fullText].join("\n\n");
      if (
        smallGroupTexts.length > 0 &&
        estimateTokenCount(proposed) > maxTokens
      ) {
        flushSmallGroup();
      }
      if (smallGroupTexts.length === 0) {
        smallGroupStartLine = startLine;
      }
      smallGroupTexts.push(fullText);
      if (symbol) smallGroupSymbols.push(symbol);
      smallGroupEndLine = endLine;
    }
    flushSmallGroup();

    if (units.length === 0 && doc.content.trim().length > 0) {
      for (const slice of splitTextByTokenBudget(
        doc.content.trim(),
        maxTokens,
        chunkOverlap,
      )) {
        units.push({
          symbol: moduleName,
          symbolPath: moduleName,
          text: slice.text,
          startLine: 1 + slice.startLineOffset,
          endLine: 1 + slice.endLineOffset,
        });
      }
    }

    const allocateId = createIdAllocator();
    return units.map((unit) => {
      const content = unit.text;
      return new DocumentChunk({
        id: allocateId(doc.filePath, unit.symbolPath, content),
        filePath: doc.filePath,
        moduleName,
        kind,
        symbolName: O.fromNullishOr(unit.symbol),
        symbolPath: unit.symbolPath,
        startLine: unit.startLine,
        endLine: Math.max(unit.startLine, unit.endLine),
        content,
        enrichedContent: formatEnrichedContent({
          filePath: displayPath,
          moduleName,
          kind,
          symbolName: unit.symbol,
          symbolPath: unit.symbolPath,
          version,
          content,
        }),
      });
    });
  } finally {
    await retainedFile.dispose();
  }
};

// -----------------------------------------------------------------------------
// 2. Markdown Header-Aware Chunker (Protects Fenced Code Blocks)
// -----------------------------------------------------------------------------

export const chunkMarkdown = (
  doc: RawDocument,
  version: string,
  chunkSize: number,
  chunkOverlap = 0,
): readonly DocumentChunk[] => {
  const kind = inferKind(doc.filePath);
  const moduleName = doc.moduleName ?? inferModuleName(doc.filePath);
  const displayPath = doc.displayPath ?? doc.filePath;

  const lines = doc.content.split(/\r?\n/);
  const sections: Array<{
    headingPath: string;
    lines: string[];
    startLine: number;
  }> = [];

  const headingStack: string[] = [];
  let currentLines: string[] = [];
  let currentHasHeading = false;
  let currentStartLine = 1;
  let activeFence: { readonly char: "`" | "~"; readonly length: number } | null =
    null;

  const flushSection = () => {
    const bodyLines = currentHasHeading ? currentLines.slice(1) : currentLines;
    if (bodyLines.some((line) => line.trim().length > 0)) {
      sections.push({
        headingPath: headingStack.join(" > ") || moduleName,
        lines: currentLines,
        startLine: currentStartLine,
      });
    }
  };

  lines.forEach((line, lineIndex) => {
    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const trailing = (fenceMatch[2] ?? "").trim();
      const char = marker[0] as "`" | "~";
      if (!activeFence) {
        activeFence = { char, length: marker.length };
      } else if (
        char === activeFence.char &&
        marker.length >= activeFence.length &&
        trailing.length === 0
      ) {
        activeFence = null;
      }
    }

    // Only split on Markdown headings when NOT inside a fenced code block
    const headingMatch = !activeFence ? /^(#{1,6})\s+(.+)$/.exec(line) : null;

    if (headingMatch) {
      flushSection();
      currentLines = [];
      currentHasHeading = false;
      const level = headingMatch[1]?.length ?? 1;
      const heading = headingMatch[2];
      if (heading === undefined) {
        currentLines.push(line);
        currentStartLine = lineIndex + 1;
        return;
      }
      headingStack[level - 1] = heading.trim();
      headingStack.length = level;
      currentLines = [line];
      currentHasHeading = true;
      currentStartLine = lineIndex + 1;
    } else {
      if (currentLines.length === 0) currentStartLine = lineIndex + 1;
      currentLines.push(line);
    }
  });
  flushSection();

  const headerOverhead = estimateTokenCount(
    formatEnrichedContent({
      filePath: displayPath,
      moduleName,
      kind,
      symbolName: moduleName,
      symbolPath: moduleName,
      version,
      content: "",
    }),
  );
  const maxTokens = getTokenBudget(chunkSize, headerOverhead);
  const allocateId = createIdAllocator();
  return sections.flatMap((section) => {
      const leadingLineOffset = Math.max(
        0,
        section.lines.findIndex((line) => line.trim().length > 0),
      );
      const rawSection = section.lines.join("\n");
      const slices = splitTextByTokenBudget(rawSection, maxTokens, chunkOverlap);

      return slices.map((slice) => {
        const symbolName =
          section.headingPath.split(" > ").at(-1) ?? moduleName;
        const startLine =
          section.startLine + leadingLineOffset + slice.startLineOffset;
        const endLine =
          section.startLine + leadingLineOffset + slice.endLineOffset;
        return new DocumentChunk({
          id: allocateId(doc.filePath, section.headingPath, slice.text),
          filePath: doc.filePath,
          moduleName,
          kind,
          symbolName: O.some(symbolName),
          symbolPath: section.headingPath,
          startLine,
          endLine: Math.max(startLine, endLine),
          content: slice.text,
          enrichedContent: formatEnrichedContent({
            filePath: displayPath,
            moduleName,
            kind,
            symbolName,
            symbolPath: section.headingPath,
            version,
            content: slice.text,
          }),
        });
      });
    });
};

export const chunkText = (
  doc: RawDocument,
  version: string,
  chunkSize: number,
  chunkOverlap = 0,
): readonly DocumentChunk[] => {
  const kind = inferKind(doc.filePath);
  const moduleName = doc.moduleName ?? inferModuleName(doc.filePath);
  const displayPath = doc.displayPath ?? doc.filePath;
  const headerOverhead = estimateTokenCount(
    formatEnrichedContent({
      filePath: displayPath,
      moduleName,
      kind,
      symbolName: moduleName,
      symbolPath: moduleName,
      version,
      content: "",
    }),
  );
  const chunks = splitTextByTokenBudget(
    doc.content,
    getTokenBudget(chunkSize, headerOverhead),
    chunkOverlap,
  );
  const allocateId = createIdAllocator();

  return chunks.map((chunk) => {
    const content = chunk.text;
    const startLine = 1 + chunk.startLineOffset;
    return new DocumentChunk({
      id: allocateId(doc.filePath, moduleName, content),
      filePath: doc.filePath,
      moduleName,
      kind,
      symbolName: O.some(moduleName),
      symbolPath: moduleName,
      startLine,
      endLine: Math.max(startLine, 1 + chunk.endLineOffset),
      content,
      enrichedContent: formatEnrichedContent({
        filePath: displayPath,
        moduleName,
        kind,
        symbolName: moduleName,
        symbolPath: moduleName,
        version,
        content,
      }),
    });
  });
};

// -----------------------------------------------------------------------------
// 3. Service Layer Definition
// -----------------------------------------------------------------------------

export const ChunkerLayer = Layer.effect(
  Chunker,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const { chunkSize, chunkOverlap } = config;
    const libraryVersion = yield* resolveConfiguredLibraryVersion(config);
    const tsApi = yield* Effect.acquireRelease(
      Effect.sync(() => new TypeScriptAPI()),
      (api) => Effect.promise(() => api.close()),
    );

    return Chunker.of({
      analyzeRelationships: (files) =>
        Effect.tryPromise({
          try: () => analyzeRelationships(tsApi, files),
          catch: (cause) =>
            new ChunkError({
              cause,
              filePath: files[0] ?? "unknown",
              message: "Failed to analyze TypeScript relationships",
            }),
        }),
      chunkDocument: (doc) => {
        const ext = path.extname(doc.filePath).toLowerCase();
        const effectiveVersion = doc.version ?? libraryVersion;
        if (ext === ".md" || ext === ".mdx") {
          return Effect.try({
            try: () =>
              chunkMarkdown(doc, effectiveVersion, chunkSize, chunkOverlap),
            catch: (cause) =>
              new ChunkError({
                cause,
                filePath: doc.filePath,
                message: `Failed to chunk document: ${doc.filePath}`,
              }),
          });
        }

        if (![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"].includes(ext)) {
          return Effect.try({
            try: () =>
              chunkText(doc, effectiveVersion, chunkSize, chunkOverlap),
            catch: (cause) =>
              new ChunkError({
                cause,
                filePath: doc.filePath,
                message: `Failed to chunk file: ${doc.filePath}`,
              }),
          });
        }

        return Effect.tryPromise({
          try: () =>
            chunkTypeScript(
              doc,
              effectiveVersion,
              chunkSize,
              tsApi,
              chunkOverlap,
            ),
          catch: (cause) =>
            new ChunkError({
              cause,
              filePath: doc.filePath,
              message: `Failed to chunk document: ${doc.filePath}`,
            }),
        });
      },
    });
  }),
);
