# Changelog

## [Unreleased]

### Added
- `npm run benchmark` measures token use and call-graph accuracy on any indexed project; results are in docs/BENCHMARKS.md and replace the README's earlier, unsupported figures
- Calls, method owners, inheritance and imports for Python, Go, Java, Rust, C, C++, C#, Ruby, PHP, Kotlin and Scala. Previously only TypeScript and JavaScript files were linked to each other
- Links between files in the UI now include function calls, not only imports

### Changed
- The MCP server updates the index before it answers when files have changed, so an assistant sees the code it has just written
- Indexing writes only what changed. On an 887,000-line project a first index went from 59 to 18 seconds and an update from over a minute to 11
- The database is less than half the size. Existing ones are upgraded automatically, once
- Symbol IDs no longer depend on line numbers
- Binary files and files over 2 MB are skipped
- Commands start in about 0.2 seconds instead of 0.5, because language grammars load only when files are parsed
- Removed eight packages that nothing used, about 96 MB
- Packages needed only to build the UI are no longer installed with the tool
- `chat` sends the matching source code to the AI provider, not only names and locations. `--json` prints JSON; it was ignored before
- `diff` compares your files with the last index and names removed code. It used to show whatever changed in the 24 hours before that index
- `code-brain --version` and the MCP server report the version in `package.json`, now 2.0.0
- MCP answers are plain text grouped by file instead of JSON, about a third of the size, and name every symbol with its file and lines; `project_path` defaults to the current folder
- `callers` and `callees` return direct calls only, for every definition with that name. Use `impact` for indirect ones
- AI exports contain the most-used code instead of an alphabetical slice, use short IDs, and stay within `--max-tokens`
- Ambiguous calls are left unresolved instead of linked to the first match
- Calls follow written types (parameters, fields, return values), so `cxt.gen.add()` reaches the right class, and calls on types from outside the project are no longer guessed
- `update` rebuilds the graph once after an upgrade that changes how links are found
- **New UI**: one toolbar, separated folder groups, an Insights panel that loads by itself, search across every symbol, working light mode, and blast radius/paths in the main graph
- **The graph server listens on 127.0.0.1 by default.** Set `HOST` to change it (production, Render and proxied deployments still listen on all interfaces)
- `.env` files, private keys and lockfiles are never indexed
- AI exports are written without indentation
- An open UI refreshes after `index`, `update` or `watch`, even from another process

### Security
- Removed `templates/github-action.yml`. A pull request with a crafted file name could run commands in the workflow, and failed checks were reported as a score of 100
- Updated all packages with known vulnerabilities; `npm audit` went from 34 reports (6 critical) to none. This includes major upgrades of `simple-git`, `adm-zip` and `rimraf`
- Node 22.12 or newer is now required
- Removed seven optional grammar packages (Dart, Dockerfile, HCL, SQL, TOML, Vue, YAML) whose requested versions were never published. They never installed, and they broke `npm ci` after any package update

### Fixed
- Queries, reports and MCP answers in a project that was never indexed said "none found". They now say to run `index`, and warn when the index is out of date
- `query` reported "0 callers" for a name that does not exist, and exited with success for an unknown query type
- The circular-dependency rule listed a cycle more than once, could blame a file outside it, and could take forever on layered imports
- The npm package contained the VS Code extension's installed packages: 30 MB instead of 0.6
- `init` keeps the database out of git by itself
- Every update discarded AI summaries and embeddings, and made `diff` report the whole project as changed
- `watch` ignored any project whose path contained "dist"
- Non-TypeScript files over 32 KB were dropped, and one syntax error discarded a whole file
- `watch` lost links between files after an edit
- Large projects: re-indexing time grew with the square of the project size, and deep call chains could overflow the stack
- `index` crashed when `networkx` or Python was missing, and on Haskell data types
- Parallel parsing started one worker per file and was slower than parsing sequentially
- Dead-code results listed unresolved calls and exported functions
- `summarize` always crashed on start. It also sent every request three times, and asked about packages outside the project
- `chat` and `summarize` used Claude models that have been retired. The default is now `claude-sonnet-5-6`
- `chat --provider openai` used `gpt-4-turbo-preview`, which has been shut down. The default is now `gpt-6.2-sol`
- `chat` could drop words from the streamed answer
- `chat` found no code for most questions unless embeddings were set up, because every word had to match
- `query --type path` never found a path
- Markdown files directly in `docs/` and API schemas in the project root were never indexed. They are now found at any depth, and follow the project's `exclude` list
- Excluding `build` also skipped folders such as `builder/` when looking for docs and schemas
- Opening a GitHub repository whose default branch is `master` failed, and search found nothing in a repository opened that way
- The treemap could not be saved as a PNG image, and "Find path" said "-1 steps" when there was no path
- The first group of the graph could not be opened from the API (`community=0`)
- A malformed request got an HTML error page that could show local file paths, and unknown `/api` addresses got the UI page. Both now answer with a JSON error
- `--focus <folder>` exported nothing, in the CLI, the MCP server and the UI
- The `cbv2` export left out functions and classes. It now keeps the most used code and says when it was cut
- Public methods in Rust, Java and C# were treated as unused, C# return types were always `void`, and `Main` was not an entry point. `find_dead_exports` no longer lists methods, which are not exported by themselves
- MCP `query_pattern` ignored `namespace` and `has_edge_type`, and `not_edge_type` never found anything
- The MCP server kept answering from the old index after `clean` and `index`
- `export --model` did nothing and was removed; use `--max-tokens`
- VS Code extension: dead code, bridge warnings and the importance line above functions never appeared, choosing a caller or dead function opened nothing, the `name:` filter was ignored, and an unknown symbol showed "NaN%". Its 34 type errors are fixed, and the build now checks types
- The VS Code extension could not be packaged, because its icon file is missing from the repository
- `query --type cycles`, `analyze` and `detect_cycles` could overflow the stack on very long call chains
- `fn.call(...)` and `fn.apply(...)` count as calls to `fn`
- `assemble_context` returned mostly unrelated code. It now ranks symbols by the words they share with the task, including the comment above them, and puts tests last. In 30 questions about unfamiliar projects it found the right code in the first 10 results 23 times, up from 6
- Template tags, `super()`, functions in TypeScript namespaces and calls through `self.field` were missed or misplaced
- `this.method()`, `Class.method()`, constructor calls, JSX usage and lazy `import()` now resolve correctly
- CSS, HTML, JSON, YAML, TOML, Bash, Swift, Dart, Lua and similar files were dropped from the graph
- C# `using` statements were ignored
- `"include": ["src/**"]` matched nothing and `"exclude": []` excluded everything
- Git churn was always empty; `analyze` always reported 0 unresolved calls
- Source view returned 403 for projects opened through a symlink
- Running several commands at once failed with "Cannot write to directory"

## [2.0.0] - 2026-05-06

### Major Enhancements

#### Performance
- **10,000× faster BFS** - Fixed O(n²) algorithm to O(n)
- **10-333× faster vector search** - Added sqlite-vec support with HNSW indexing
- **10× token efficiency** - New CBv2 export format with compact tuples
- **~500 tokens saved** - Removed getAIRules from exports

#### Intelligence
- **PageRank importance scoring** - Graph-based importance calculation
- **Recency-weighted importance** - Boosts recently modified code
- **Dead code detection** - Finds unreachable symbols
- **Cycle detection** - Tarjan's SCC algorithm
- **Bridge node detection** - Betweenness centrality
- **Call count metrics** - In/out degree tracking
- **Topological sort** - Build order analysis

#### New Features
- **Smart Context Assembler** - Task-aware code selection (bug_fix, feature_add, refactor, understand, test)
- **Pattern Query Engine** - Structural pattern matching (functions without error handling, classes without tests, etc.)
- **Causal Impact Tracer** - Blast radius calculation and refactoring effort estimation
- **Architecture Invariant Detector** - Enforce architectural rules with health scoring
- **CBv2 Export Format** - Compact tuple-based format for 10× token efficiency

### Bug Fixes
- Fixed Levenshtein clustering causing silent data corruption
- Fixed MCP cache invalidation (now uses lastIndexedAt)
- Fixed ProvenanceTracker memory leak
- Fixed token budget estimation (now accurate within 20%)
- Fixed cross-language detection
- Removed duplicate importance field
- Fixed migration v13 to handle importance_score → importance rename

### Breaking Changes
- Removed MODEL_CONTEXT_WINDOWS - now requires explicit maxTokens parameter
- Schema upgraded to v13 - automatic migration on first run

### Documentation
- Added comprehensive sqlite-vec setup guide
- Added AGENT_SYSTEM_PROMPT.md with AI rules
- Added verification script with 46 checks
- Updated all MCP tool descriptions

### Technical Details
- Schema version: 13
- New columns: importance, is_entry_point, is_dead, is_bridge, call_count_in, call_count_out
- New indexes for efficient queries
- sqlite-vec support with automatic detection and graceful fallback

## [1.0.0] - Previous Release

Initial release with basic code indexing and graph building.
