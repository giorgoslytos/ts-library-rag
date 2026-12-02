# tsLibraryRag

tsLibraryRag indexes documentation and source code for any TypeScript/JavaScript library and exposes hybrid semantic + lexical search, relationship lookup, module discovery, and file inspection through an MCP server.

## Requirements

- Node.js 22.13+ and npm
- An OpenAI-compatible embedding provider or model runtime
- Docker with Docker Compose (used to start Qdrant when it is unavailable)
- Any TypeScript/JavaScript library directory (source repo, monorepo, or `node_modules/<pkg>` with `.d.ts` + docs)

Copy `.env.example` to `.env` and configure the embedding-provider and Qdrant settings.
Keep `.env` local; it contains machine-specific configuration. When switching
embedding models, use a fresh Qdrant collection (`QDRANT_COLLECTION`) and reindex
`RELATIONSHIPS_DIR` is required; startup exits with an error if it is missing or empty.
It points to the directory where `relationships.sqlite` and `search.sqlite` are created and read.

## Build

```powershell
npm install
npm run build
```

## Step 1: Index a Library

Index any library directory (incremental hashing skips unchanged files and removes deleted files):

```powershell
npm start
```

In an interactive terminal, `npm start` asks for the library directory and any
missing configuration, then indexes the library. It does not start the MCP
server. To pass the directory directly instead:

```powershell
node dist/cli.js index C:\path\to\library
```

The CLI has four clear modes:

- `index C:\path\to\library` indexes or incrementally updates a library.
- `search "query" C:\path\to\library` searches an indexed library.
- `serve C:\path\to\library` starts the MCP server for that library.
- `C:\path\to\library` or `auto C:\path\to\library` interactively configures missing settings, updates `.env`, indexes the library, and starts MCP.

The directory is not copied into Qdrant or SQLite. It identifies the library
being indexed and enables the MCP file-reading tool to remain restricted to
that library.

Or using `KNOWLEDGE_DIR` / `npm run index`:

```powershell
npm run index -- C:\path\to\library
```

You can also set the required environment variables inline and index without
editing `.env`. Run these one-liners from the tsLibraryRag repository root.
Replace the example paths and embedding model/provider values. Keep
`QDRANT_COLLECTION` blank to derive it from the library directory and version;
the example below produces `ts-pattern-2.16.x`.

**Bash / Zsh**

```bash
export EMBEDDING_PROVIDER_URL="http://127.0.0.1:1234/v1" EMBEDDING_API_KEY="" EMBEDDING_MODEL="text-embedding-nomic-embed-text-v1.5" QDRANT_URL="http://127.0.0.1:6333" KNOWLEDGE_DIR="/path/to/ts-pattern" LIBRARY_VERSION="2.16.x" QDRANT_COLLECTION="" RELATIONSHIPS_DIR="/path/to/ts-library-rag-data/ts-pattern"; mkdir -p "$RELATIONSHIPS_DIR" && npm run index -- "$KNOWLEDGE_DIR"
```

**PowerShell**

```powershell
$env:EMBEDDING_PROVIDER_URL="http://127.0.0.1:1234/v1"; $env:EMBEDDING_API_KEY=""; $env:EMBEDDING_MODEL="text-embedding-nomic-embed-text-v1.5"; $env:QDRANT_URL="http://127.0.0.1:6333"; $env:KNOWLEDGE_DIR="C:\path\to\ts-pattern"; $env:LIBRARY_VERSION="2.16.x"; $env:QDRANT_COLLECTION=""; $env:RELATIONSHIPS_DIR="C:\path\to\ts-library-rag-data\ts-pattern"; New-Item -ItemType Directory -Force -Path $env:RELATIONSHIPS_DIR | Out-Null; npm run index -- $env:KNOWLEDGE_DIR
```

**Command Prompt (CMD)**

```cmd
set "EMBEDDING_PROVIDER_URL=http://127.0.0.1:1234/v1" && set "EMBEDDING_API_KEY=" && set "EMBEDDING_MODEL=text-embedding-nomic-embed-text-v1.5" && set "QDRANT_URL=http://127.0.0.1:6333" && set "KNOWLEDGE_DIR=C:\path\to\ts-pattern" && set "LIBRARY_VERSION=2.16.x" && set "QDRANT_COLLECTION=" && set "RELATIONSHIPS_DIR=C:\path\to\ts-library-rag-data\ts-pattern" && if not exist "%RELATIONSHIPS_DIR%" mkdir "%RELATIONSHIPS_DIR%" && npm run index -- "%KNOWLEDGE_DIR%"
```

A library's storage is configured through environment variables:

- Qdrant collection: `QDRANT_COLLECTION` (defaults to the sanitized last directory name, with `-LIBRARY_VERSION` appended when set; for example `ts-pattern-2.16.x`)
- SQLite index directory: required `RELATIONSHIPS_DIR` (stores `relationships.sqlite` and `search.sqlite`)
- Optional embedding & MCP tuning: `EMBEDDING_BATCH_SIZE`, `EMBEDDING_CONCURRENCY`, `EMBEDDING_MAX_BATCH_TOKENS`, `EMBEDDING_QUERY_PREFIX`, `EMBEDDING_DOCUMENT_PREFIX`, `IGNORE_GLOBS`, `LIBRARY_DESCRIPTION`, `LIBRARY_KEYWORDS`, `MCP_SERVER_NAME`, `MCP_TOOL_PREFIX`

Supported files: `.ts`, `.tsx`, `.js`, `.jsx`, `.d.ts`, `package.json`, `.md`, `.mdx`, `.mts`, and `.cts`.
`node_modules/`, `.git/`, `coverage/`, `__tests__/`, `*.test.*`, `*.spec.*`, and `CHANGELOG.md` are ignored automatically (`dist/` and `build/` are also skipped when TypeScript source files are present).

## Step 2: Run the MCP Server for Coding Agents

Start the MCP server directly without re-indexing on every launch:

```powershell
node dist/server.js
```

Or via `cli.js serve`:

```powershell
node dist/cli.js serve C:\path\to\library
```

`npm start` only indexes; use one of the server commands above when you want to
start the MCP server.

For MCP clients, configure stdio to run `npm run mcp` (via `tsx`, no build step needed) or compiled `dist/server.js`, and set `KNOWLEDGE_DIR` and `RELATIONSHIPS_DIR` in the server environment:

```json
{
  "mcpServers": {
    "tsLibraryRag-fp-ts": {
      "type": "stdio",
      "command": "npm",
      "args": [
        "--prefix",
        "C:\\Users\\George\\dev\\ts-library-rag",
        "run",
        "mcp"
      ],
      "tools": ["*"],
      "env": {
        "RELATIONSHIPS_DIR": "C:\\Users\\George\\dev\\ts-library-rag-data\\fp-ts",
        "QDRANT_COLLECTION": "fp-ts-2.16.x"
      }
    },
    "tsLibraryRag-ts-pattern": {
      "type": "stdio",
      "command": "npm",
      "args": [
        "--prefix",
        "C:\\Users\\George\\dev\\ts-library-rag",
        "run",
        "mcp"
      ],
      "tools": ["*"],
      "env": {
        "RELATIONSHIPS_DIR": "C:\\Users\\George\\dev\\ts-library-rag-data\\ts-pattern",
        "QDRANT_COLLECTION": "ts-pattern-5.x"
      }
    }
  }
}
```

## MCP Tools

- `search_library_docs`: Hybrid search filtered to documentation, guides, migration notes, and examples (`markdown-doc`, `migration-guide`, `example`).
- `search_library_api`: Hybrid search filtered to API declarations and usage examples (`source-declaration`, `example`) with exact symbol-name boosting.
- `find_library_relationships`: Finds callers, imports, exports, inheritance, implementations, and type references for a TypeScript symbol.
- `list_library_modules`: Lists the indexed library's name, version, and module import paths with chunk counts.
- `read_library_file`: Reads a specific file (and optional line range) from the indexed library directory when full signatures or surrounding context are needed.

## Other Commands

```bash
export QDRANT_COLLECTION="ts-library" RELATIONSHIPS_DIR="/path/to/ts-library-rag-data/ts-pattern"
npm run search -- "How does this library handle dependency injection?"
```

## How It Works (Architecture & Mechanism)

tsLibraryRag is built as a two-stage pipeline—**offline incremental indexing** followed by **hybrid retrieval over MCP**:

```text
Library Directory (KNOWLEDGE_DIR)
  │
  ├─► 1. Discovery & File Hashing (Indexer)
  │     └─ Skips unchanged files; removes deleted files
  │
  ├─► 2. Structure-Aware Chunking (Chunker)
  │     ├─ .ts/.tsx/.js/.jsx/.d.ts ──► TypeScript AST (JSDoc + declarations, member-level splits)
  │     ├─ .md/.mdx                ──► Heading-aware splitter (protects fences, skips heading-only sections)
  │     └─ Other text / JSON       ──► Token-budget splitter with overlap
  │
  ├─► 3. Chunk-Level Diffing & Dual Storage (Indexer + Embeddings)
  │     ├─ OpenAI-compatible /embeddings ──► Qdrant (dense vector index)
  │     └─ SQLite FTS5 (search.sqlite)   ──► Lexical BM25 index + chunk manifest
  │
  └─► 4. Static Relationship Analysis (RelationshipAnalyzer + RelationshipGraph)
        └─ TypeScript type checker ──► SQLite (relationships.sqlite)

Agent Query (CLI or MCP Server)
  │
  ├─► Qdrant Vector Search (semantic similarity)  ──┐
  ├─► SQLite FTS5 Search (BM25 lexical match)     ──┼─► Reciprocal Rank Fusion (RRF) + Exact Symbol Boost ─► Top-K Results
  ├─► relationships.sqlite                        ──► Symbol callers / imports / exports / types
  └─► KNOWLEDGE_DIR                               ──► Sandboxed line-range file reader
```

### 1. Discovery & Incremental Hashing

During indexing (`src/services/Indexer.ts`), the indexer scans `KNOWLEDGE_DIR` for supported source, declaration, documentation, and package files, while ignoring build/test/VCS artifacts (`node_modules/`, `.git/`, `coverage/`, `__tests__/`, `*.test.*`, `*.spec.*`, `CHANGELOG.md`, and `dist/`/`build/` when TypeScript source files are present).

- Each file is hashed (SHA-256) and compared against the `indexed_files` table in `search.sqlite`.
- Unchanged files are skipped, and files removed from disk are deleted from both Qdrant and `search.sqlite`.
- `PackageMetadata` reads `package.json` to capture the library name, version, description, keywords, and module highlights.

### 2. Structure-Aware Chunking

Files are split into `DocumentChunk` records (`src/services/Chunker.ts`) rather than arbitrary fixed-size text windows:

- **TypeScript / JavaScript (`chunkTypeScript`)**: Uses the TypeScript AST (`typescript/async`) to keep JSDoc comments attached to their declarations, groups small consecutive top-level declarations to fit the token budget, and splits oversized classes or namespaces along member boundaries.
- **Markdown / MDX (`chunkMarkdown`)**: Splits on Markdown headings outside fenced code blocks while maintaining a heading hierarchy (`symbolPath`, e.g., `pattern matching > match`). Heading-only sections with no body content are skipped rather than emitted as empty chunks, and oversized sections are split by token budget with overlap.
- **Fallback (`chunkText`)**: Splits remaining text/JSON files by token budget with overlap.

Every chunk receives a deterministic SHA-256 ID, metadata (`filePath`, `moduleName`, `kind`, `symbolName`, `symbolPath`, `startLine`, `endLine`), raw `content`, and `enrichedContent` (a metadata header prepended to the chunk text).

### 3. Chunk-Level Diffing, Embeddings & Dual Indexing

- **Chunk-level diffing**: Each chunk's version and `enrichedContent` are hashed and tracked in `chunk_manifest` (`search.sqlite`). Only new or modified chunks are sent to the embedding provider, while unchanged chunks reuse their existing vectors.
- **Embeddings (`src/services/Embeddings.ts`)**: `enrichedContent` is embedded in token-bounded batches via any OpenAI-compatible `/embeddings` endpoint (applying `EMBEDDING_DOCUMENT_PREFIX` for documents and `EMBEDDING_QUERY_PREFIX` for queries when configured).
- **Vector + Lexical stores**: Vectors and chunk payloads are upserted into Qdrant (`src/services/Qdrant.ts`; local Qdrant is started via `docker-compose.yml` if unavailable), and full-text searchable records are stored in SQLite FTS5 (`src/services/LexicalSearch.ts`, `search.sqlite`).

### 4. TypeScript Relationship Graph

`RelationshipAnalyzer` (`src/services/RelationshipAnalyzer.ts`) runs the TypeScript type checker across the library's source files to extract symbol-level edges—`calls`, `imports`, `exports`, `extends`, `implements`, and `type_reference`—and persists them in `relationships.sqlite` (`src/services/RelationshipGraph.ts`).

### 5. Hybrid Search & MCP Exposure

When a query arrives (`src/services/Search.ts`):

1. The query is embedded and searched against Qdrant (semantic similarity) **in parallel** with an FTS5 BM25 query against `search.sqlite` (exact/lexical matching), optionally filtered by chunk `kind` (`markdown-doc`, `migration-guide`, `example`, `source-declaration`).
2. Both candidate lists are merged using **Reciprocal Rank Fusion (RRF)** (`1 / (60 + rank)`).
3. Chunks whose `symbolName` or `symbolPath` exactly matches the query receive an exact-symbol score boost before returning the top-K results.

The MCP server (`src/mcpServer.ts`) exposes these capabilities to coding agents via stdio tools (`search_library_docs`, `search_library_api`, `find_library_relationships`, `list_library_modules`, and `read_library_file`, which is restricted to `KNOWLEDGE_DIR`), allowing agents to retrieve targeted docs/APIs first and read full file ranges only when needed.
