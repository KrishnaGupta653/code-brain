# code-brain

**A map of your code, for you and your AI assistant.**

`code-brain` reads a codebase and records what is in it and how it connects: files, functions, classes, calls and imports. Explore that map in the browser, query it from the terminal, or let an AI assistant ask it questions instead of opening file after file.

## Why code-brain?

### The Problem
- **Raw file dumps:** 500K+ tokens → exceeds AI context limits
- **Manual selection:** Miss important dependencies and relationships
- **Grep/search:** No understanding of code structure or relationships

### The Solution
- **Structured graph:** Nodes (symbols) + Edges (relationships)
- **Short answers:** "who calls this?" takes about 50 to 80 tokens instead of the 6,000 to 68,000 needed to read the matching files ([benchmarks](docs/BENCHMARKS.md))
- **Quick updates:** Only what changed is written, and an open UI refreshes itself
- **AI-optimized:** Hierarchical exports with importance ranking

## Quick Start

Needs Node 22.12+ and git. Run once, from this folder:

```bash
npm install
npm run build
npm link        # makes the `code-brain` command available everywhere
```

Then, in any project you want to explore:

```bash
cd /path/to/your/project
code-brain init      # creates .codebrain/ and .codebrainrc.json
code-brain index     # reads the code and builds the graph
code-brain graph     # opens the UI server at http://localhost:3000
```

After changing code, run `code-brain update`, or leave `code-brain watch` running in a second terminal. An open UI refreshes by itself.

### Using the UI

| Do this | To |
|---|---|
| Click a file | See its source and what it is connected to |
| Press `/` and type | Find any function, class or file |
| Right-click a file | Show its blast radius, or find a path to another file |
| Press `B` | Show everything affected by changing the selection |
| Open a row under **Insights** | List unused code, complex files, security signals and rule violations |
| Change **Color** | Colour files by folder, type, importance, git churn or unused code |
| Use the download button | Export for an AI assistant, or as Markdown, PNG or SVG |

Press `?` for all shortcuts.

### Using it with an AI assistant

```bash
code-brain export --format ai -o context.json                     # whole project
code-brain export --format ai --focus src/auth --max-tokens 8000 -o auth.json
```

Or let the assistant query the graph directly over MCP. For Claude Code:

```bash
claude mcp add code-brain -- code-brain mcp
```

Run it inside a project you have already indexed. Before each answer it checks for edited files and updates the index, so the assistant also sees code it has just written. The assistant can then ask who calls a function, what a change would affect, or for the code relevant to a task, and gets back names with exact files and lines. This is much cheaper than pasting an export, because it only fetches what each question needs.

`code-brain chat "how does login work?"` answers from the terminal; it needs `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or a local Ollama. The matching source code is sent to the provider you pick; with Ollama it stays on your computer.

### Good to know

- **Language support varies:**

  | Languages | What you get |
  |---|---|
  | TypeScript, JavaScript, Python, Go, Java, Rust, C, C++, C#, Ruby, PHP | Symbols, calls and inheritance; links between files (C# and Go packages are linked through calls) |
  | Kotlin, Scala, Elixir, Haskell | The same, but less tested |
  | Swift, Dart, Lua, SQL, Vue, Svelte and others | Names of functions and classes only, unless their optional tree-sitter grammar is installed |
  | JSON, YAML, CSS, HTML, Markdown | Listed as files |

- **Calls are matched by name and context, not by a compiler.** When a call could mean several things it is left unresolved rather than guessed, so expect some missing links, mostly on untyped variables.
- **Size:** this repository indexes in 2 seconds into 12 MB. The largest project tested, 887,000 lines of Python, took 18 seconds and 240 MB, and updates in about 11 seconds.
- **Secrets and lockfiles are never indexed** (`.env`, private keys, `package-lock.json` and similar).
- **The UI is only reachable from your own machine.** Set `HOST=0.0.0.0` to expose it, together with `CODE_BRAIN_API_KEY`, because it serves your source code.
- **Python is optional.** `python3 -m pip install -r python/requirements.txt` adds community detection; everything else works without it.

## Features

### Core Capabilities
- **15 Languages**: TypeScript, JavaScript, Java, Python, Go, Rust, C#, C/C++, Ruby, PHP, Kotlin, Scala, Elixir, Haskell, and more
- **AST-Based Parsing**: Tree-sitter for accurate symbol extraction
- **Real-Time Updates**: WebSocket-based live graph updates
- **Chat Interface**: Natural language queries with multi-provider AI support
- **Git Integration**: Blame, hotspots, churn analysis

### Intelligence Features (v2.0)
- **PageRank Importance**: Graph-based importance scoring
- **Dead Code Detection**: Finds unreachable symbols
- **Cycle Detection**: Identifies circular dependencies
- **Bridge Detection**: Finds critical connection points
- **Recency Weighting**: Prioritizes recently modified code
- **Smart Context Assembly**: Task-aware code selection
- **Pattern Queries**: Structural pattern matching
- **Impact Analysis**: Blast radius calculation
- **Architecture Rules**: Enforce invariants with health scoring

### Search
- **Full-text search**: BM25 ranking over every symbol
- **Hybrid search**: Adds vector similarity when embeddings are configured

### AI Integration
- **MCP Server**: Model Context Protocol for AI assistants
- **Multi-Provider Chat**: Anthropic Claude, OpenAI, Ollama (local)
- **Embeddings**: OpenAI, Anthropic/Voyage, Ollama support
- **Hierarchical Exports**: Project → Modules → Symbols structure

### Performance & Scale
- **Scalable**: Handles 100K+ node graphs with LOD rendering
- **Fast Search**: FTS5 full-text search with BM25 ranking
- **Incremental Updates**: Hash-based change detection; AI summaries and embeddings of unchanged code are kept
- **Parallel Parsing**: Multi-core processing for large repos
- **Analytics**: Centrality, community detection, hotspot analysis

### Developer Experience
- **Query Language**: Find callers, callees, cycles, dead code, orphans, impact
- **Visual Graph UI**: Interactive 2D/3D graph visualization with live code viewer
- **Watch Mode**: Auto-update on file changes
- **Export Formats**: JSON, YAML, AI-optimized

### Security & Production
- **Enterprise Security**: Helmet, rate limiting, SSRF protection, input sanitization
- **API Key Auth**: Optional authentication for team/CI environments
- **SQLite Storage**: Persistent, portable, no external dependencies
- **Fault Tolerant**: Continues on parse errors with automatic fallback

## Benchmarks

Median tokens to answer "who calls this function?", over 100 functions per project:

| Project | code-brain | Search results | Reading the matching files |
|---|---|---|---|
| Zod | 82 | 366 | 68,215 |
| Ajv | 52 | 124 | 6,298 |
| Python standard library (part) | 71 | 140 | 19,951 |
| Go `net/http` and others | 67 | 198 | 39,075 |

The answers also name the calling function and leave out false matches. Checked against the Go and TypeScript compilers on code not used for tuning, 99% of the calls found are correct, and 93% (Go) and 99% (TypeScript) of all calls are found. Python is less certain, because its code rarely states types.

[docs/BENCHMARKS.md](docs/BENCHMARKS.md) has the full results, the method, its limits and how to run it on your own code.

## Highlights

- ✅ **PageRank importance** - Graph-based scoring
- ✅ **Dead code detection** - Find unreachable symbols
- ✅ **Cycle detection** - Identify circular dependencies
- ✅ **Impact analysis** - Blast radius calculation
- ✅ **Pattern queries** - Structural pattern matching
- ✅ **Smart context assembly** - Task-aware code selection
- ✅ **Real-time updates** during development
- ✅ **Chat interface** for natural language queries
- ✅ **Incremental updates** (hash-based, fast)
- ✅ **Git integration** (blame, hotspots, churn)

## How it compares

Checked against each project's own documentation on 28 December 2026. "Not listed" means its documentation pages we read don't mention the feature, not that it is impossible. These tools change quickly, so check before you decide.

| | code-brain | [CodeGraph](https://github.com/colbymchenry/codegraph) | [Graphify](https://github.com/Graphify-Labs/graphify) | [Serena](https://github.com/oraios/serena) | [Sourcegraph](https://sourcegraph.com/docs) | [GitHub Copilot](https://docs.github.com/en/copilot) |
|---|---|---|---|---|---|---|
| **What it is** | Code map with a UI | Code graph for AI agents | Knowledge graph of code, docs and media | Language-server tools for AI agents | Code search platform for companies | AI coding assistant |
| **License** | MIT | MIT | Apache-2.0 | GPL-3.0-or-later | Paid, from $16K a year | Free and paid plans; editor extension is MIT |
| **Code stays on your machine** | Yes | Yes | Yes for code; docs and images use an AI model | Runs as a local server | On your servers if self-hosted | No, uses GitHub's service |
| **Languages** | 11 fully linked, 4 less tested | 30+ | About 40 | Over 40 | 9 precise indexers, search for the rest | Not listed |
| **How links are found** | Tree-sitter parsing | Tree-sitter parsing | Tree-sitter parsing | Language servers | Compiler-grade indexes | Editor's language tools, semantic search |
| **MCP server** | Yes | Yes | Yes | Yes | Yes | Uses other MCP servers |
| **Graph in the browser** | Yes, 9 views | Announced for a later release | Yes | Not listed | Not listed | Not listed |
| **Callers and references** | Yes | Yes | Yes | Yes | Yes | Yes |
| **What a change affects** | Yes | Yes | Yes | Not listed | Not listed | Not listed |
| **Circular dependencies** | Yes | Yes | Yes | Not listed | Not listed | Not listed |
| **Unused code** | Yes | Not listed | Not listed | With a paid JetBrains plugin | Not listed | Not listed |
| **Git churn hotspots** | Yes | Not listed | Not listed | Not listed | Commit and diff search | Not listed |
| **Updates as you edit** | Yes: automatic over MCP, with `watch` elsewhere | Yes, automatic | Yes, with `watch` | Not listed | Not listed | Not listed |

**Choose something else if** you need a language outside our list (CodeGraph, Graphify, Serena), exact references and safe renames (Serena), documents and images in the same graph (Graphify), or search across many company repositories (Sourcegraph). CodeGraph and Graphify are also far more widely used.

**Choose code-brain if** you want to see and explore a project yourself as well as give it to an AI: the browser views, unused code, complexity, churn and architecture checks are in one local tool, and its call accuracy is [measured against a compiler](docs/BENCHMARKS.md).

This table lists features only. It says nothing about which tool is faster or more accurate.

## Architecture

The runtime is split into a Node product layer and a Python analytics layer.

- `src/cli`
  Handles `init`, `index`, `update`, `graph`, `chat`, and `export`.
- `src/parser`
  Deterministic parsing using tree-sitter (15 languages) and TypeScript compiler API.
- `src/graph`
  Graph construction, node/edge creation, relationship wiring.
- `src/storage`
  SQLite schema and persistence.
- `src/retrieval`
  Focus resolution, graph querying, hybrid search, and export bundle generation.
- `src/server`
  Graph UI HTTP server and JSON endpoints with security middleware.
- `src/python`
  Bridge to the Python analytics process.
- `python/analytics`
  NetworkX centrality, ranking, shortest-path, and clustering support.
- `ui/src`
  2D graph UI for browsing files, symbols, routes, config items, docs, and tests.
- `tests`
  Parser, graph, export, and integration coverage.

## Folder Structure

```text
code-brain/
├── package.json
├── tsconfig.json
├── src/
│   ├── cli/
│   ├── config/
│   ├── graph/
│   ├── parser/
│   ├── python/
│   ├── retrieval/
│   ├── server/
│   ├── storage/
│   ├── types/
│   └── utils/
├── python/
│   ├── analytics/
│   └── requirements.txt
├── ui/src/
└── tests/
```

## What It Extracts

For supported languages (TypeScript, JavaScript, Java, Python, Go), `code-brain` deterministically extracts:

- files and project ownership
- imports and exports
- functions, classes, methods, interfaces, types, enums, variables, constants
- call relationships where directly detectable
- inheritance and interface implementation
- route definitions such as `app.get(...)` and `router.post(...)`
- config references such as `process.env.X`, `dotenv.config()`, and JSON config imports
- test definitions in `*.test.*`, `*.spec.*`, and `__tests__/`
- documentation references from JSDoc comments
- entry points from exported runtime symbols and common bootstrap files

Every node and edge carries provenance with source spans.

## Storage Model

SQLite is the durable source of persisted graph truth. It stores:

- projects
- indexed files and content hashes
- graph nodes
- graph edges
- provenance records
- ranking scores
- index state

Incremental updates use file hashes and re-index changed files plus importing dependents.

## Commands

All commands accept `--path <repo-root>`. If omitted, the current directory is used.

```bash
code-brain init
code-brain index
code-brain update
code-brain watch
code-brain graph
code-brain query --type callers --symbol MyFunction
code-brain analyze --git
code-brain export --format ai --max-tokens 100000
code-brain export --format ai --focus src/parser
code-brain clean --path /path/to/project --force
code-brain mcp
```

### `code-brain init`

Creates:

- `.codebrain/graph.db`
- `.codebrainrc.json`

### `code-brain index`

Scans the repository, parses supported files, builds the graph, and stores it in SQLite.

### `code-brain update`

Detects changed files using stored hashes and re-indexes changed files plus direct import/test dependents.

### `code-brain clean`

Removes the `.codebrain` directory and all indexed data from a repository.

```bash
# Show what will be deleted (requires --force to actually delete)
code-brain clean --path /path/to/project

# Delete without confirmation
code-brain clean --path /path/to/project --force
```

**Warning:** This permanently deletes:
- Graph database
- Embeddings
- Configuration
- All backups

Use this to:
- Free up disk space
- Start fresh with a clean index
- Remove code-brain from a project

### `code-brain watch`

Watches the repository for file changes and automatically updates the graph in real-time. Broadcasts updates via WebSocket to connected UI clients.

### `code-brain query`

Query the code graph with powerful analysis tools:

```bash
# Find all callers of a function
code-brain query --type callers --symbol MyFunction

# Find all callees from a function
code-brain query --type callees --symbol MyClass.method

# Detect circular dependencies
code-brain query --type cycles

# Find unused exports
code-brain query --type dead-exports

# Find orphaned files
code-brain query --type orphans

# Analyze impact of changing a symbol
code-brain query --type impact --symbol MyService

# Find path between two nodes
code-brain query --type path --from NodeA --to NodeB
```

### `code-brain analyze`

Generate comprehensive code quality reports:

```bash
# Basic analysis
code-brain analyze

# Include git statistics (hotspots, churn)
code-brain analyze --git

# JSON output
code-brain analyze --format json
```

### `code-brain mcp`

Start Model Context Protocol server for AI assistants:

```bash
code-brain mcp
```

It updates the index by itself when files have changed. It provides 11 tools:
- `get_graph_export` - Export code graph in AI format
- `search_symbols` - Search for symbols
- `find_callers` - Find callers of a symbol
- `find_callees` - Find callees from a symbol
- `detect_cycles` - Detect circular dependencies
- `find_dead_exports` - Find unused exports
- `analyze_impact` - Analyze impact of changes
- `semantic_search` - Search by words or, with embeddings, by meaning
- `query_pattern` - Find code by its structure
- `check_invariants` - Check architecture rules
- `assemble_context` - Collect the code relevant to a task

### `code-brain graph`

Starts the interactive graph visualization server at `http://localhost:3000`.

**Features:**
- **Live Code Viewer**: Click any node to see its source code with syntax highlighting
- **Interactive Navigation**: Zoom, pan, search, and filter nodes
- **Relationship Explorer**: See incoming/outgoing connections
- **Path Finding**: Right-click a file, choose "Start a path here", then right-click another
- **Real-Time Updates**: WebSocket-based live graph updates
- **Minimap**: Bird's-eye view of the entire graph
- **Analytics**: Centrality, importance, communities, cycles

**Usage:**
```bash
code-brain graph              # Start on default port 3000
code-brain graph --port 8080  # Custom port
```

Click any node to view:
- Node metadata (name, type, location)
- Source code with syntax highlighting (20+ languages)
- Relationships (callers, callees, dependencies)
- Toggle code visibility as needed

### `code-brain export --format ai`

Outputs a compact structured bundle with:

- project metadata
- query scope
- summaries
- verified nodes
- verified edges
- ranking scores when Python analytics succeeds

#### Token-Limited Exports

For constrained LLM contexts, use `--max-tokens` to intelligently prune the export:

```bash
# Export with 2000 token budget (GPT-3.5 context)
code-brain export --format ai --max-tokens 2000 -o compact.json

# Export with 4000 token budget (Claude Opus context)
code-brain export --format ai --max-tokens 4000 -o medium.json

# Export with focus and token limit
code-brain export --format ai --focus src/auth --max-tokens 4000 -o auth-context.json
```

The exporter automatically ranks nodes by importance (using analytics centrality + node type priority) and includes the most critical nodes/edges within the token budget. Exports include a `truncated` flag indicating if content was pruned.

## Example Workflow

```bash
# Initialize
code-brain init --path /repo

# Index the repository
code-brain index --path /repo

# Start visual graph server
code-brain graph --path /repo

# Query the graph
code-brain query --type callers --symbol MyFunction --path /repo
code-brain query --type cycles --path /repo

# Analyze code quality
code-brain analyze --git --path /repo

# Export for AI
code-brain export --format ai --max-tokens 100000 --path /repo -o context.json

# Watch for changes (real-time updates)
code-brain watch --path /repo

# Update incrementally
code-brain update --path /repo

# Start MCP server for AI assistants
code-brain mcp
```

## Advanced Features

### Level-of-Detail (LOD) Rendering

The UI uses a 3-level LOD system for scalability:
- **Level 0**: Cluster view (30-100 community nodes)
- **Level 1**: File-level view (no methods)
- **Level 2**: Full detail with focus expansion

This allows instant loading of graphs with 100K+ nodes.

### Hierarchical AI Export

Exports use a 3-level structure optimized for AI consumption:
- **Project**: Overview, modules, unresolved calls
- **Modules**: Directory-level summaries with top symbols
- **Symbols**: Individual functions, classes, methods

Token budgets automatically prune based on importance scores.

### Git Integration

Track code evolution and identify hotspots:
```bash
code-brain analyze --git
```

Provides:
- File change frequency
- Author statistics
- Hotspot detection (high-churn files)
- Blame information

### Parallel Parsing

Automatically uses worker threads for large repositories:
- Automatic batch processing
- Fault-tolerant (continues on errors)

### Real-Time Updates

WebSocket-based live updates:
```bash
code-brain watch --path /repo
```

An open UI refreshes automatically, even though `watch` and `graph` run as separate processes.

## Export Shape

The AI export is a single structured object. It contains:

- `project`
- `nodes`
- `edges`
- `summaries`
- `query`
- `ranking`

All exported nodes and edges include provenance.

## Development

```bash
npm run build
npm test
```

## Configuration

Create `.codebrainrc.json` in your project root:

```json
{
  "include": ["src/**", "lib/**"],
  "exclude": ["node_modules", "dist", "build", "**/*.test.ts"],
  "languages": ["typescript", "javascript", "java", "python", "go"]
}
```

## API Endpoints

The graph server exposes several endpoints:

- `GET /api/graph?level=0` - Cluster view
- `GET /api/graph?level=1` - File-level view
- `GET /api/graph?level=2&focus=nodeId` - Full detail with focus
- `GET /api/graph?community=N` - Expand community
- `GET /api/search?q=query` - Full-text search
- `GET /api/node/:id` - Get node details
- `GET /api/analytics` - Get analytics results
- `GET /api/query/callers/:symbol` - Find callers
- `GET /api/query/callees/:symbol` - Find callees
- `GET /api/analyze/cycles` - Detect cycles
- `GET /api/analyze/dead-exports` - Find dead exports
- `WebSocket /ws` - Real-time updates

## Notes

- Parsing is deterministic and AST-based (tree-sitter for Java/Python/Go, TS compiler API for TS/JS).
- The parser is the source of truth for structure.
- Python analytics never invent structure or override parser truth.
- External modules and unresolved call targets are preserved explicitly instead of guessed.
- System is fault-tolerant: continues on parse errors with automatic fallback.
- Scales to 100K+ nodes with LOD rendering and analytics caching.

## Documentation

- **[docs/USER_GUIDE.md](docs/USER_GUIDE.md)** - Full user guide
- **[docs/BENCHMARKS.md](docs/BENCHMARKS.md)** - Measured token use, accuracy and speed
- **[docs/COMMANDS.md](docs/COMMANDS.md)** - CLI command reference
- **[SECURITY.md](SECURITY.md)** - Security features
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** - System architecture
- **[docs/API.md](docs/API.md)** - HTTP API reference
- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** - Deployment guide

## Use Cases

### 1. AI-Assisted Development
```bash
# Give AI an overview of the project
code-brain export --format ai -o context.json
cat context.json | your-ai-tool

# Natural language queries
code-brain chat "how does the authentication system work?"
code-brain chat "which functions have no tests?"
```

### 2. Code Review & Refactoring
```bash
# Find all callers before refactoring
code-brain query --type callers --symbol OldFunction

# Analyze impact of changes
code-brain query --type impact --symbol CriticalService

# Detect circular dependencies
code-brain query --type cycles
```

### 3. Onboarding & Documentation
```bash
# Visual exploration
code-brain graph

# Find entry points
code-brain query --type search --text "main"

# Export architecture overview
code-brain export --format ai --top 50 -o overview.json
```

### 4. Code Quality Analysis
```bash
# Find dead code
code-brain query --type dead-exports

# Find orphaned files
code-brain query --type orphans

# Analyze with git history
code-brain analyze --git
```

## Supported Languages

| Language | Parser | Features |
|----------|--------|----------|
| TypeScript | TS Compiler API | Full AST, type info, decorators |
| JavaScript | TS Compiler API | Full AST, JSX support |
| Java | Tree-sitter | Classes, methods, annotations, generics |
| Python | Tree-sitter | Functions, classes, decorators, type hints |
| Go | Tree-sitter | Functions, methods, structs, interfaces |
| Rust | Tree-sitter | Functions, structs, traits, impl blocks |
| C# | Tree-sitter | Classes, methods, properties, namespaces |
| C/C++ | Tree-sitter | Functions, structs, classes |
| Ruby | Tree-sitter | Classes, methods, modules |
| PHP | Tree-sitter | Classes, functions, traits |
| Kotlin | Tree-sitter | Classes, functions, objects |
| Scala | Tree-sitter | Classes, objects, traits |
| Elixir | Tree-sitter | Functions, modules |
| Haskell | Tree-sitter | Functions, types |
| **PDF** | Multi-modal | Documentation (Phase 1) |

All parsers support:
- Accurate symbol extraction
- Import/export tracking
- Test file detection
- Entry point detection
- Automatic fallback for large files

## License

MIT

