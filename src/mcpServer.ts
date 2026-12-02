import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ChunkKind } from "./domain/DocumentChunk.js";
import type { SearchResult } from "./services/Search.js";
import type { RelatedSymbol } from "./services/RelationshipGraph.js";
import type { LibraryMeta, ModuleSummary } from "./services/LexicalSearch.js";

export type SearchHandler = (
  query: string,
  limit?: number,
  kinds?: readonly ChunkKind[],
) => Promise<readonly SearchResult[]>;

export type RelationshipHandler = (
  symbol: string,
  limit?: number,
) => Promise<readonly RelatedSymbol[]>;

export type ListModulesHandler = () => Promise<{
  readonly meta: LibraryMeta | null;
  readonly modules: readonly ModuleSummary[];
}>;

export type ReadLibraryFileHandler = (
  filePath: string,
  startLine?: number,
  endLine?: number,
) => Promise<string>;

export interface McpServerOptions {
  readonly listModules?: ListModulesHandler;
  readonly readFile?: ReadLibraryFileHandler;
  readonly libraryName?: string;
  readonly libraryVersion?: string;
  readonly libraryDescription?: string;
  readonly libraryKeywords?: readonly string[];
  readonly moduleHighlights?: readonly string[];
  readonly serverName?: string;
  readonly toolPrefix?: string;
}

const toSlug = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const normalizeToolPrefix = (value: string | undefined): string => {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return "";
  const cleaned = trimmed
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? `${cleaned}_` : "";
};

const formatDisplayLabel = (options?: McpServerOptions): string => {
  const libraryLabel = options?.libraryName?.trim() || "this TypeScript library";
  const version = options?.libraryVersion?.trim() ?? "";
  if (version.length === 0 || version === "current") {
    return libraryLabel;
  }
  const normalizedVersion = version.startsWith("v") ? version : `v${version}`;
  return `${libraryLabel} (${normalizedVersion})`;
};

const formatScopeContext = (options?: McpServerOptions): string => {
  const clauses: string[] = [];
  const description = options?.libraryDescription?.trim();
  if (description) {
    clauses.push(description);
  }
  const keywords = (options?.libraryKeywords ?? [])
    .map((kw) => kw.trim())
    .filter((kw) => kw.length > 0)
    .slice(0, 15);
  if (keywords.length > 0) {
    clauses.push(`Keywords: ${keywords.join(", ")}`);
  }
  const modules = (options?.moduleHighlights ?? [])
    .map((mod) => mod.trim())
    .filter((mod) => mod.length > 0)
    .slice(0, 12);
  if (modules.length > 0) {
    clauses.push(`Modules: ${modules.join(", ")}`);
  }
  return clauses.length > 0 ? ` [${clauses.join(" | ")}]` : "";
};

const formatSearchResults = (results: readonly SearchResult[]): string => {
  if (results.length === 0) {
    return "No matching results found.";
  }

  const compact = results.map((result) => ({
    filePath: result.filePath,
    moduleName: result.moduleName,
    kind: result.kind,
    symbolPath: result.symbolPath,
    ...(result.startLine !== null && result.endLine !== null
      ? { lines: `${result.startLine}-${result.endLine}` }
      : {}),
    score: Number(result.score.toFixed(4)),
    content: result.content,
  }));

  return JSON.stringify(compact);
};

export const createMcpServer = (
  search: SearchHandler,
  findRelated?: RelationshipHandler,
  options?: McpServerOptions,
): McpServer => {
  const displayLabel = formatDisplayLabel(options);
  const scopeContext = formatScopeContext(options);
  const toolPrefix = normalizeToolPrefix(options?.toolPrefix);
  const toolName = (base: string): string => `${toolPrefix}${base}`;
  const serverName =
    options?.serverName?.trim() ||
    (options?.libraryName?.trim()
      ? `tsLibraryRag-${toSlug(options.libraryName) || "library"}`
      : "tsLibraryRag");

  const server = new McpServer(
    {
      name: serverName,
      version: "1.0.0",
    },
    {
      instructions:
        `You have access to indexed documentation, TypeScript API declarations, ` +
        `module listings, and source files for ${displayLabel}.${scopeContext} ` +
        `ALWAYS call ${toolName("search_library_api")}, ${toolName("search_library_docs")}, ` +
        `or ${toolName("list_library_modules")} ` +
        `before answering questions or writing code that uses ${displayLabel}. ` +
        `Do not guess import paths, types, or function signatures from memory.`,
    },
  );

  const registerSearchTool = (
    name: string,
    description: string,
    kinds: readonly ChunkKind[],
  ): void => {
    server.registerTool(
      name,
      {
        description,
        inputSchema: {
          query: z
            .string()
            .trim()
            .min(1)
            .describe("The question, symbol name, or topic to search for."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(20)
            .optional()
            .describe("Maximum number of matching chunks to return (1-20)."),
        },
      },
      async ({ query, limit }) =>
        safeHandler(async () =>
          formatSearchResults(await search(query, limit, kinds))
        ),
    );
  };

// Standardize tool handler outputs: always returns well-structured response, no raw throws.
async function safeHandler(
  fn: () => Promise<string>,
): Promise<{
  isError?: boolean;
  content: { type: "text"; text: string }[];
}> {
  try {
    const text = await fn();
    return {
      content: [
        {
          type: "text",
          text,
        },
      ],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

const searchTools = [
  {
    name: toolName("search_library_docs"),
    description:
      `Search ${displayLabel} documentation, guides, migration notes, and examples for relevant context.` +
      `${scopeContext}`,
    kinds: ["markdown-doc", "migration-guide", "example"] as const,
  },
  {
    name: toolName("search_library_api"),
    description:
      `Search ${displayLabel} TypeScript API declarations, source code, and usage examples for relevant context.` +
      `${scopeContext}`,
    kinds: ["source-declaration", "example"] as const,
  },
];

searchTools.forEach(({ name, description, kinds }) =>
  registerSearchTool(name, description, kinds)
);

  if (findRelated) {
    server.registerTool(
      toolName("find_library_relationships"),
      {
        description:
          `Find ${displayLabel} code symbols that call, import, export, extend, implement, or reference a TypeScript symbol.` +
          `${scopeContext}`,
        inputSchema: {
          symbol: z
            .string()
            .trim()
            .min(1)
            .describe("Exact symbol or qualified name."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe("Maximum number of relationships to return (1-100)."),
        },
      },
      async ({ symbol, limit }) =>
        safeHandler(async () =>
          JSON.stringify(await findRelated(symbol, limit))
        ),
    );
  }

  if (options?.listModules) {
    const listModules = options.listModules;
    server.registerTool(
      toolName("list_library_modules"),
      {
        description:
          `List ${displayLabel}'s name, version, and available module import paths so you can use accurate imports.` +
          `${scopeContext}`,
        inputSchema: {},
      },
      async () =>
        safeHandler(async () => JSON.stringify(await listModules())),
    );
  }

  if (options?.readFile) {
    const readFile = options.readFile;
    server.registerTool(
      toolName("read_library_file"),
      {
        description:
          `Read a specific file (or line range) from ${displayLabel} to inspect full type signatures or surrounding context.` +
          `${scopeContext}`,
        inputSchema: {
          filePath: z
            .string()
            .trim()
            .min(1)
            .describe("Absolute or library-relative path to the file."),
          startLine: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("1-based start line number."),
          endLine: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("1-based end line number."),
        },
      },
      async ({ filePath, startLine, endLine }) =>
        safeHandler(async () => readFile(filePath, startLine, endLine)),
    );
  }

  if (options?.listModules || options?.libraryName) {
    const listModules = options?.listModules;
    server.registerResource(
      "library-overview",
      "library://overview",
      {
        title: `${displayLabel} Overview`,
        description:
          `Overview, keywords, and indexed module import paths for ${displayLabel}.${scopeContext}`,
        mimeType: "application/json",
      },
      async (uri) => {
        const summary = listModules ? await listModules() : null;
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                {
                  libraryName: options?.libraryName ?? summary?.meta?.libraryName ?? null,
                  libraryVersion:
                    options?.libraryVersion ?? summary?.meta?.libraryVersion ?? null,
                  description:
                    options?.libraryDescription ??
                    summary?.meta?.libraryDescription ??
                    null,
                  keywords:
                    options?.libraryKeywords ?? summary?.meta?.libraryKeywords ?? [],
                  moduleHighlights:
                    options?.moduleHighlights ?? summary?.meta?.moduleHighlights ?? [],
                  modules: summary?.modules ?? [],
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    );
  }

  return server;
};
