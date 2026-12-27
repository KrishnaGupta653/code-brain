import fs from "fs";
import os from "os";
import path from "path";
import { GraphModel, createGraphEdge, createGraphNode } from "./model.js";
import { SemanticAnalyzer } from "./semantics.js";
import { RelationshipAnalyzer } from "./relationships.js";
import { GraphAnalytics } from "./analytics.js";
import { Parser } from "../parser/index.js";
import { ParallelParser } from "../parser/parallel.js";
import { ProvenanceTracker } from "../provenance/tracker.js";
import { ImportResolver, languageFamily } from "./import-resolver.js";
import { returnedType, TypeHints } from "../parser/type-hints.js";
import {
  ParsedCall,
  ParsedFile,
  ParsedImport,
  ParsedImportBinding,
  ParsedSymbol,
} from "../types/models.js";
import { hashFile, logger, scanSourceFiles, stableId } from "../utils/index.js";

interface ResolvedImportTarget {
  type: "file" | "module";
  path: string;
  id: string;
}

interface SymbolCandidate {
  id: string;
  file: string;
  owner?: string;
  type: string;
  symbol: ParsedSymbol;
}

/** Where a call is written, which decides what the names in it mean. */
interface CallSite {
  file: string;
  owner?: string;
  types?: TypeHints;
  callerId?: string;
}

type ImportMap = Map<string, { resolvedFilePath: string; exportName: string }>;

interface TypeRef {
  name: string;
  file?: string;
}

// `JSON.parse()` or `Math.max()` never refer to project code, unless it defines that name itself.
const JS_GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis), "window", "document", "navigator", "localStorage", "sessionStorage", "location", "history"]);

const JS_BUILTIN_METHODS = [Object, Function, Array, String, Number, RegExp, Date, Map, Set, WeakMap, Promise, Error, Uint8Array]
  .flatMap((type) => Object.getOwnPropertyNames(type.prototype));

// Methods every standard library has. `x.append()` on an unknown object says nothing about
// which class it is, even if only one class in the project defines `append`.
const COMMON_METHODS = new Set((
  "get set add append push pop map filter find forEach reduce some every join split slice splice concat includes indexOf " +
  "replace trim match test keys values entries items sort reverse format strip lower upper startswith endswith encode decode " +
  "copy update clear remove delete has insert extend index count close read write open send flush fileno shutdown clone unwrap expect into iter " +
  "collect to_string as_ref as_str is_empty len toString equals hashCode size isEmpty contains length then catch next each " +
  "first last select lock unlock acquire release wait notify Lock Unlock RLock RUnlock Wait Done Load Store Flush Copy WriteByte WriteString Bytes Scan " +
  "Add Get Set Close Read Write String Error Len New ToString Equals Contains Remove"
).split(" ").concat(JS_BUILTIN_METHODS));

interface PathAlias {
  prefix: string;
  suffix: string;
  targets: string[];
}

export interface BuildProgress {
  phase:
    | "scan"
    | "parse"
    | "relationships"
    | "semantic"
    | "analytics"
    | "complete";
  current?: number;
  total?: number;
  filePath?: string;
  status?: "parsed" | "failed";
  message: string;
}

function countLines(filePath: string): number {
  try {
    return fs.readFileSync(filePath, "utf-8").trimEnd().split("\n").length;
  } catch {
    return 0;
  }
}

export class GraphBuilder {
  private graph: GraphModel = new GraphModel();
  private parsedFiles: Map<string, ParsedFile> = new Map();
  private fileIdMap: Map<string, string> = new Map();
  private symbolIdMap: Map<string, string> = new Map();
  private symbolsByName: Map<string, SymbolCandidate[]> = new Map();
  private importResolver = new ImportResolver("", []);
  private importedFiles: Map<string, Set<string>> = new Map();
  /** Per file: names bound to a whole module, e.g. `import * as x` or Python's `import a.b as x` */
  private moduleAliases: Map<string, Map<string, string>> = new Map();
  /** Base classes by `file::Class`, and by plain class name for when the file is unknown */
  private baseTypes: Map<string, TypeRef[]> = new Map();
  /** Per file: names that come from outside the project, e.g. `os` or `fmt` */
  private externalNames: Map<string, Set<string>> = new Map();
  private importMaps: Map<string, ImportMap> = new Map();
  /** Files that declare a module-level variable, by its name */
  private moduleVariables: Map<string, string[]> = new Map();
  private fileHashMap: Map<string, { hash: string; language: string; size: number }> = new Map();
  private projectId = "";
  private projectRoot = "";
  private pathAliases: PathAlias[] = [];
  private provenanceTracker = new ProvenanceTracker();

  /** Pass the same cache to later builds to skip parsing files that have not changed. */
  constructor(private parseCache?: Map<string, ParsedFile>) {}

  async buildFromRepository(
    root: string,
    include: string[] = ["**"],
    exclude: string[] = ["node_modules", "dist"],
    explicitFiles?: string[],
    useParallel: boolean = true,
    onProgress?: (progress: BuildProgress) => void,
  ): Promise<GraphModel> {
    this.graph = new GraphModel();
    this.parsedFiles.clear();
    this.fileIdMap.clear();
    this.symbolIdMap.clear();
    this.symbolsByName.clear();
    this.importedFiles.clear();
    this.moduleAliases.clear();
    this.baseTypes.clear();
    this.externalNames.clear();
    this.importMaps.clear();
    this.moduleVariables.clear();
    this.fileHashMap.clear();
    this.projectRoot = root;
    this.projectId = stableId("project", root);
    this.pathAliases = this.loadPathAliases(root);
    this.provenanceTracker = new ProvenanceTracker(); // fresh tracker per build

    logger.info(`Building graph from: ${root}`);

    const projectNode = createGraphNode(
      this.projectId,
      "project",
      path.basename(root),
      {
        file: root,
        startLine: 1,
        endLine: 1,
        startCol: 1,
        endCol: 1,
      },
      root,
      `Project ${path.basename(root)}`,
    );
    this.graph.addNode(projectNode);

    const files =
      explicitFiles && explicitFiles.length > 0
        ? [...explicitFiles].sort()
        : scanSourceFiles(root, include, exclude);
    logger.info(`Found ${files.length} source files`);
    onProgress?.({
      phase: "scan",
      current: 0,
      total: files.length,
      message: `Found ${files.length} source files`,
    });

    // Parse files (parallel or sequential)
    const parsed = new Map<string, ParsedFile>();
    for (const file of files) {
      const previous = this.parseCache?.get(file);
      if (previous && previous.hash === hashFile(file)) parsed.set(file, previous);
    }
    const toParse = files.filter((file) => !parsed.has(file));
    if (useParallel && toParse.length >= 10) {
      await this.parseFilesParallel(toParse, parsed, onProgress);
    } else {
      await this.parseFilesSequential(toParse, parsed, true, onProgress);
    }

    // Workers finish in any order; adding files in a fixed one keeps the graph reproducible.
    this.parseCache?.clear();
    for (const file of files) {
      const result = parsed.get(file);
      if (!result) continue;
      this.parseCache?.set(file, result);
      this.parsedFiles.set(file, result);
      this.addFileAndSymbols(file, result);
      this.fileHashMap.set(file, { hash: result.hash, language: result.language, size: fs.statSync(file).size });
    }

    onProgress?.({ phase: "relationships", message: "Building import relationships..." });
    await this.buildRelationshipEdges();

    // Apply semantic analysis for world-class exports
    logger.info("Analyzing semantic structure...");
    onProgress?.({ phase: "semantic", message: "Analyzing semantic structure..." });
    const semanticAnalyzer = new SemanticAnalyzer(this.graph, root);
    semanticAnalyzer.analyzeAllNodes();

    // Analyze relationships for explanations
    const relationshipAnalyzer = new RelationshipAnalyzer(this.graph);
    relationshipAnalyzer.analyzeAllEdges();

    // Run graph analytics (PageRank, dead code, cycles, bridges)
    logger.info("Running graph analytics...");
    onProgress?.({ phase: "analytics", message: "Running graph analytics..." });
    const analytics = new GraphAnalytics(this.graph);
    analytics.run();
    analytics.populateCallCounts();
    
    logger.success(
      `Graph built. ${this.graph.getStats().nodeCount} nodes, ${this.graph.getStats().edgeCount} edges`,
    );
    onProgress?.({
      phase: "complete",
      message: `Graph built. ${this.graph.getStats().nodeCount} nodes, ${this.graph.getStats().edgeCount} edges`,
    });
    return this.graph;
  }

  /**
   * Enrich file nodes with git metadata (author, last modified, commit SHA, created date).
   * This is an optional post-processing step that should be called after buildFromRepository.
   * Only call this if --git-blame flag is passed, as it adds latency.
   */
  async enrichWithGitMetadata(): Promise<void> {
    const { simpleGit } = await import('simple-git');
    const git = simpleGit(this.projectRoot);
    
    // Check if this is a git repo
    try {
      const isRepo = await git.checkIsRepo();
      if (!isRepo) {
        logger.debug('Not a git repository, skipping git metadata enrichment');
        return;
      }
    } catch {
      logger.debug('Git not available, skipping git metadata enrichment');
      return;
    }
    
    const fileNodes = this.graph.getNodes().filter(n => n.type === 'file');
    logger.info(`Enriching ${fileNodes.length} file nodes with git metadata...`);
    
    let enriched = 0;
    for (const node of fileNodes) {
      const filePath = node.location?.file ?? '';
      if (!filePath) continue;
      
      const gitMeta = await this.getGitMetadata(git, filePath);
      if (Object.keys(gitMeta).length > 0) {
        node.metadata = { ...node.metadata, ...gitMeta };
        enriched++;
      }
    }
    
    logger.info(`Enriched ${enriched} files with git metadata`);
  }

  /**
   * Get git metadata for a specific file.
   */
  private async getGitMetadata(git: any, filePath: string): Promise<{
    gitAuthor?: string;
    gitLastModified?: string;
    gitCommit?: string;
    gitCreatedAt?: string;
  }> {
    try {
      const relativePath = path.relative(this.projectRoot, filePath);
      
      // Get last commit for this file
      const log = await git.log({ file: relativePath, maxCount: 1 });
      const latest = log.latest;
      if (!latest) return {};
      
      // Get creation commit (first commit that added this file)
      const firstLog = await git.log({ 
        file: relativePath, 
        '--diff-filter': 'A', 
        maxCount: 1 
      });
      
      return {
        gitAuthor: latest.author_email,
        gitLastModified: latest.date,
        gitCommit: latest.hash.slice(0, 8),
        gitCreatedAt: firstLog.latest?.date,
      };
    } catch {
      return {}; // git not available or file not tracked — silently skip
    }
  }

  getGraph(): GraphModel {
    return this.graph;
  }

  getFileHashes(): Map<string, { hash: string; language: string; size: number }> {
    return new Map(this.fileHashMap);
  }

  private addFileAndSymbols(filePath: string, parsed: ParsedFile): void {
    let relativePath =
      path.relative(this.projectRoot, filePath) || path.basename(filePath);
    
    // Normalize path for consistency between local and remote repos
    // Strip common temporary/system prefixes to get clean project-relative paths
    relativePath = relativePath.replace(/\\/g, '/'); // Normalize separators
    
    const fileId = stableId("file", filePath);
    this.fileIdMap.set(filePath, fileId);

    const fileNode = createGraphNode(
      fileId,
      "file",
      relativePath,
      {
        file: filePath,
        startLine: 1,
        endLine: 1,
        startCol: 1,
        endCol: 1,
      },
      filePath,
      parsed.isTestFile
        ? "Test file"
        : parsed.isConfigFile
          ? "Config file"
          : "Source file",
      {
        language: parsed.language,
        lineCount: countLines(filePath),
        testFile: parsed.isTestFile,
        configFile: parsed.isConfigFile,
        entryPoints: parsed.entryPoints,
      },
    );
    fileNode.contentHash = parsed.hash;
    this.graph.addNode(fileNode);
    this.graph.addEdge(
      createGraphEdge(
        stableId("edge", "OWNS", this.projectId, fileId),
        "OWNS",
        this.projectId,
        fileId,
        true,
        [fileNode.location!],
      ),
    );

    const occurrences = new Map<string, number>();
    for (const symbol of parsed.symbols) {
      // Count repeats rather than using the line, so editing the top of a file does not
      // change the identity of everything below it.
      const signature = `${symbol.type}:${symbol.owner || ""}:${symbol.name}`;
      const occurrence = occurrences.get(signature) ?? 0;
      occurrences.set(signature, occurrence + 1);
      const symbolId = stableId(
        "sym",
        filePath,
        symbol.type,
        symbol.owner || "",
        symbol.name,
        occurrence,
      );
      this.symbolIdMap.set(
        `${filePath}::${symbol.owner || ""}::${symbol.name}`,
        symbolId,
      );
      if (["function", "method", "class", "interface", "type", "enum", "constant", "variable"].includes(symbol.type)) {
        const sameName = this.symbolsByName.get(symbol.name) ?? [];
        sameName.push({ id: symbolId, file: filePath, owner: symbol.owner, type: symbol.type, symbol });
        this.symbolsByName.set(symbol.name, sameName);
      }
      // A bare name means the top-level symbol; a method must not replace it.
      const bareKey = `${filePath}::${symbol.name}`;
      if (!symbol.owner || !this.symbolIdMap.has(bareKey)) {
        this.symbolIdMap.set(bareKey, symbolId);
      }

      const fullName = symbol.owner
        ? `${relativePath}#${symbol.owner}.${symbol.name}`
        : `${relativePath}#${symbol.name}`;

      const node = createGraphNode(
        symbolId,
        symbol.type,
        symbol.name,
        symbol.location,
        fullName,
        symbol.summary,
        {
          ...(symbol.metadata || {}),
          filePath,
          owner: symbol.owner,
          exported: symbol.isExported,
          ...(symbol.isExported && { isExported: true }),
          ...(symbol.params && { params: symbol.params }),
          ...(symbol.returnType && { returnType: symbol.returnType }),
        },
      );
      this.graph.addNode(node);

      this.graph.addEdge(
        createGraphEdge(
          stableId(
            "edge",
            "DEFINES",
            fileId,
            symbolId,
            symbol.location.startLine,
            symbol.location.startCol,
          ),
          "DEFINES",
          fileId,
          symbolId,
          true,
          [symbol.location],
        ),
      );

      if (symbol.isExported) {
        this.graph.addEdge(
          createGraphEdge(
            stableId("edge", "EXPORTS", fileId, symbolId),
            "EXPORTS",
            fileId,
            symbolId,
            true,
            [symbol.location],
          ),
        );
      }

      if (symbol.owner) {
        const ownerId =
          this.symbolIdMap.get(`${filePath}::${symbol.owner}`) ||
          this.symbolIdMap.get(`${filePath}::::${symbol.owner}`);
        if (ownerId) {
          this.graph.addEdge(
            createGraphEdge(
              stableId("edge", "OWNS", ownerId, symbolId),
              "OWNS",
              ownerId,
              symbolId,
              true,
              [symbol.location],
            ),
          );
        }
      }

      if (parsed.entryPoints.includes(symbol.name)) {
        this.graph.addEdge(
          createGraphEdge(
            stableId("edge", "ENTRY_POINT", this.projectId, symbolId),
            "ENTRY_POINT",
            this.projectId,
            symbolId,
            true,
            [symbol.location],
          ),
        );
      }
    }

    if (parsed.entryPoints.length > 0) {
      this.graph.addEdge(
        createGraphEdge(
          stableId("edge", "ENTRY_POINT", this.projectId, fileId),
          "ENTRY_POINT",
          this.projectId,
          fileId,
          true,
          [fileNode.location!],
        ),
      );
    }
  }

  private async buildRelationshipEdges(): Promise<void> {
    const ora = (await import('ora')).default;
    const spinner = ora('Building import relationships...').start();
    
    // First pass: build import resolver maps for all files
    const importResolverMaps = new Map<string, Map<string, { resolvedFilePath: string; exportName: string }>>();
    
    let processed = 0;
    const total = this.parsedFiles.size;
    const startTime = Date.now();
    
    this.importResolver = new ImportResolver(this.projectRoot, this.parsedFiles.keys());
    for (const [filePath, parsed] of this.parsedFiles) {
      parsed.imports = this.splitPackageImports(parsed.imports, filePath);
      const imported = new Set<string>();
      const moduleAliases = new Map<string, string>();
      this.importedFiles.set(filePath, imported);
      this.moduleAliases.set(filePath, moduleAliases);
      const external = new Set<string>();
      this.externalNames.set(filePath, external);
      const importAliasMap = new Map<string, { resolvedFilePath: string; exportName: string }>();
      
      for (const parsedImport of parsed.imports) {
        const target = this.resolveImportTarget(parsedImport, filePath);
        if (target.type === 'file') {
          imported.add(target.path);
          for (const binding of parsedImport.bindings) {
            if (binding.kind === 'namespace') moduleAliases.set(binding.localName, target.path);
          }
        } else if (this.isExternalModule(parsedImport.module)) {
          const names = parsedImport.bindings.map((binding) => binding.localName);
          (names.length > 0 ? names : [parsedImport.module.split(/[./\\]|::/).pop()!]).forEach((name) => external.add(name));
        }
        
        // For each binding, try to resolve to actual export
        for (const binding of parsedImport.bindings) {
          if (target.type === 'file') {
            const parsedTargetFile = this.parsedFiles.get(target.path);
            if (parsedTargetFile) {
              // Find matching export
              const matchedExport = parsedTargetFile.exports.find((item) => {
                if (binding.kind === 'default') {
                  return item.exportedName === 'default';
                }
                if (binding.kind === 'namespace') {
                  return false;
                }
                return (
                  item.exportedName === binding.importedName ||
                  item.name === binding.importedName
                );
              });
              
              if (matchedExport && matchedExport.name !== '*') {
                importAliasMap.set(binding.localName, {
                  resolvedFilePath: target.path,
                  exportName: matchedExport.name
                });
              }
            }
          }
        }
      }
      
      importResolverMaps.set(filePath, importAliasMap);
      this.importMaps.set(filePath, importAliasMap);
      for (const name of Object.keys(parsed.types ?? {})) {
        this.moduleVariables.set(name, [...(this.moduleVariables.get(name) ?? []), filePath]);
      }

      for (const symbol of parsed.symbols) {
        const bases = [symbol.extendsName, ...(symbol.implements ?? []), ...(symbol.embeds ?? [])].filter((base): base is string => Boolean(base) && base !== "?");
        if (bases.length === 0) continue;
        // `import AjvCore from "./core"` may rename the class it brings in.
        const refs = bases.map((base): TypeRef => {
          const name = base.split(".").pop()!;
          const source = importAliasMap.get(name);
          if (source) return { name: source.exportName, file: source.resolvedFilePath };
          return parsed.symbols.some((other) => other.name === name && other !== symbol) ? { name, file: filePath } : { name };
        });
        this.baseTypes.set(`${filePath}::${symbol.name}`, refs);
        if (!this.baseTypes.has(symbol.name)) this.baseTypes.set(symbol.name, refs);
      }
      
      processed++;
      if (processed % 10 === 0) {
        const percentage = Math.round((processed / total) * 100);
        const elapsed = Date.now() - startTime;
        const avgTimePerFile = elapsed / processed;
        const remaining = (total - processed) * avgTimePerFile;
        const remainingSeconds = Math.round(remaining / 1000);
        spinner.text = `Building import relationships: ${processed}/${total} (${percentage}%) - ${remainingSeconds}s remaining`;
      }
    }

    const phase1Time = Math.round((Date.now() - startTime) / 1000);
    spinner.text = `Building dependency edges... (Phase 1: ${phase1Time}s)`;
    processed = 0;
    const phase2Start = Date.now();

    // Second pass: build edges using import resolver maps
    for (const [filePath, parsed] of this.parsedFiles) {
      const fromFileId = this.fileIdMap.get(filePath);
      if (!fromFileId) {
        continue;
      }

      const importResolverMap = importResolverMaps.get(filePath) || new Map();

      for (const parsedImport of parsed.imports) {
        const target = this.resolveImportTarget(parsedImport, filePath);
        this.graph.addEdge(
          createGraphEdge(
            stableId(
              "edge",
              parsed.isTestFile ? "TESTS" : "IMPORTS",
              fromFileId,
              target.id,
              parsedImport.location.startLine,
              parsedImport.location.startCol,
            ),
            parsed.isTestFile ? "TESTS" : "IMPORTS",
            fromFileId,
            target.id,
            target.type !== "module" || !this.isExternalModule(target.path),
            [parsedImport.location],
            {
              module: parsedImport.module,
              bindings: parsedImport.bindings,
            },
          ),
        );

        if (target.type === "file") {
          this.graph.addEdge(
            createGraphEdge(
              stableId("edge", "DEPENDS_ON", fromFileId, target.id),
              "DEPENDS_ON",
              fromFileId,
              target.id,
              true,
              [parsedImport.location],
              {
                module: parsedImport.module,
              },
            ),
          );
        }

        for (const binding of parsedImport.bindings) {
          const resolvedSymbolId = this.resolveImportBindingTarget(
            target,
            binding,
          );
          if (resolvedSymbolId) {
            this.graph.addEdge(
              createGraphEdge(
                stableId(
                  "edge",
                  parsed.isTestFile ? "TESTS" : "IMPORTS",
                  fromFileId,
                  resolvedSymbolId,
                  parsedImport.location.startLine,
                  binding.localName,
                ),
                parsed.isTestFile ? "TESTS" : "IMPORTS",
                fromFileId,
                resolvedSymbolId,
                true,
                [parsedImport.location],
                {
                  importedName: binding.importedName,
                  localName: binding.localName,
                },
              ),
            );
          }
        }
      }

      for (const exportItem of parsed.exports) {
        if (exportItem.sourceModule) {
          const target = this.resolveImportTarget(
            {
              module: exportItem.sourceModule,
              location: exportItem.location,
              bindings: [],
              isTypeOnly: false,
            },
            filePath,
          );

          this.graph.addEdge(
            createGraphEdge(
              stableId(
                "edge",
                "EXPORTS",
                fromFileId,
                target.id,
                exportItem.exportedName,
              ),
              "EXPORTS",
              fromFileId,
              target.id,
              target.type === "file",
              [exportItem.location],
              {
                exportedName: exportItem.exportedName,
                sourceModule: exportItem.sourceModule,
              },
            ),
          );
        }
      }

      processed++;
      if (processed % 10 === 0) {
        const percentage = Math.round((processed / total) * 100);
        const elapsed = Date.now() - phase2Start;
        const avgTimePerFile = elapsed / processed;
        const remaining = (total - processed) * avgTimePerFile;
        const remainingSeconds = Math.round(remaining / 1000);
        spinner.text = `Building dependency edges: ${processed}/${total} (${percentage}%) - ${remainingSeconds}s remaining`;
      }
    }

    const phase2Time = Math.round((Date.now() - phase2Start) / 1000);
    spinner.succeed(`Built relationships for ${total} files (${phase1Time + phase2Time}s total)`);
    
    // Third pass: connect symbol relationships
    processed = 0;
    const phase3Start = Date.now();
    const spinnerSymbols = ora('Connecting symbol relationships...').start();
    
    for (const [filePath, parsed] of this.parsedFiles) {
      const importResolverMap = importResolverMaps.get(filePath) || new Map();
      
      const fileId = this.fileIdMap.get(filePath);
      for (const call of parsed.calls ?? []) {
        if (fileId) this.addCallEdge(fileId, { file: filePath }, call, parsed.isTestFile);
      }

      for (const symbol of parsed.symbols) {
        this.connectSymbolRelationships(
          filePath,
          symbol,
          importResolverMap,
          parsed.isTestFile,
        );
      }
      
      processed++;
      if (processed % 10 === 0) {
        const percentage = Math.round((processed / total) * 100);
        const elapsed = Date.now() - phase3Start;
        const avgTimePerFile = elapsed / processed;
        const remaining = (total - processed) * avgTimePerFile;
        const remainingSeconds = Math.round(remaining / 1000);
        spinnerSymbols.text = `Connecting symbol relationships: ${processed}/${total} (${percentage}%) - ${remainingSeconds}s remaining`;
      }
    }
    
    const phase3Time = Math.round((Date.now() - phase3Start) / 1000);
    spinnerSymbols.succeed(`Connected symbol relationships for ${total} files (${phase3Time}s)`);
  }

  private connectSymbolRelationships(
    filePath: string,
    symbol: ParsedSymbol,
    importResolverMap: Map<string, { resolvedFilePath: string; exportName: string }>,
    isTestFile: boolean,
  ): void {
    const symbolId = this.resolveLocalSymbolId(
      filePath,
      symbol.name,
      symbol.owner,
    );
    if (!symbolId) {
      return;
    }

    if (symbol.type === "class") {
      if (symbol.extendsName) {
        const importResolution = importResolverMap.get(symbol.extendsName);
        const targetId = importResolution
          ? this.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
          : undefined;
        
        const finalTarget =
          targetId ||
          this.resolveLocalSymbolId(filePath, symbol.extendsName) ||
          this.findGlobalSymbolId(symbol.extendsName, filePath);
          
        if (finalTarget) {
          this.graph.addEdge(
            createGraphEdge(
              stableId("edge", "EXTENDS", symbolId, finalTarget),
              "EXTENDS",
              symbolId,
              finalTarget,
              true,
              [symbol.location],
            ),
          );
        }
      }

      for (const implemented of symbol.implements || []) {
        const importResolution = importResolverMap.get(implemented);
        const targetId = importResolution
          ? this.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
          : undefined;
        
        const finalTarget =
          targetId ||
          this.resolveLocalSymbolId(filePath, implemented) ||
          this.findGlobalSymbolId(implemented, filePath);
          
        if (finalTarget) {
          this.graph.addEdge(
            createGraphEdge(
              stableId("edge", "IMPLEMENTS", symbolId, finalTarget),
              "IMPLEMENTS",
              symbolId,
              finalTarget,
              true,
              [symbol.location],
            ),
          );
        }
      }

      for (const decorator of symbol.decorators || []) {
        const importResolution = importResolverMap.get(decorator);
        const targetId = importResolution
          ? this.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
          : undefined;
        
        const finalTarget =
          targetId ||
          this.resolveLocalSymbolId(filePath, decorator) ||
          this.findGlobalSymbolId(decorator, filePath);
          
        if (finalTarget) {
          this.graph.addEdge(
            createGraphEdge(
              stableId("edge", "DECORATES", finalTarget, symbolId),
              "DECORATES",
              finalTarget,
              symbolId,
              true,
              [symbol.location],
              {
                decoratorName: decorator,
              },
            ),
          );
        }
      }
    }

    if (symbol.type === "doc" && symbol.relatedTo) {
      const targetId =
        this.resolveLocalSymbolId(filePath, symbol.relatedTo) ||
        this.findGlobalSymbolId(
          symbol.relatedTo.split(".").pop() || symbol.relatedTo,
          filePath,
        ) ||
        this.fileIdMap.get(filePath);

      if (targetId) {
        this.graph.addEdge(
          createGraphEdge(
            stableId("edge", "DOCUMENTS", symbolId, targetId),
            "DOCUMENTS",
            symbolId,
            targetId,
            true,
            [symbol.location],
          ),
        );
      }
    }

    if (symbol.type === "route" && symbol.relatedTo) {
      const importResolution = importResolverMap.get(symbol.relatedTo);
      const targetId = importResolution
        ? this.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
        : undefined;
      
      const finalTarget =
        targetId ||
        this.resolveLocalSymbolId(filePath, symbol.relatedTo) ||
        this.findGlobalSymbolId(
          symbol.relatedTo.split(".").pop() || symbol.relatedTo,
          filePath,
        );

      if (finalTarget) {
        this.graph.addEdge(
          createGraphEdge(
            stableId("edge", "USES", symbolId, finalTarget),
            "USES",
            symbolId,
            finalTarget,
            true,
            [symbol.location],
          ),
        );
      }
    }

    for (const call of symbol.calls || []) {
      const owner = symbol.type === "class" ? symbol.name : symbol.owner;
      this.addCallEdge(symbolId, { file: filePath, owner, types: symbol.types, callerId: symbolId }, call, isTestFile);
    }
  }

  private addCallEdge(
    fromSymbolId: string,
    site: CallSite,
    call: ParsedCall,
    isTestFile: boolean,
  ): void {
    const localTarget = this.resolveCall(call, site);
    if (!localTarget && call.name === "super") return; // a base class outside the project

    if (localTarget) {
      this.graph.addEdge(
        createGraphEdge(
          stableId(
            "edge",
            isTestFile ? "TESTS" : "CALLS",
            fromSymbolId,
            localTarget,
            call.location.startLine,
          ),
          isTestFile ? "TESTS" : "CALLS",
          fromSymbolId,
          localTarget,
          true,
          [call.location],
          {
            ...(call.fullName !== call.name && { fullName: call.fullName }),
            ...(this.importMaps.get(site.file)?.has(call.name) && { resolvedViaImport: true }),
          },
        ),
      );
      return;
    }

    // Create unresolved call
    const unresolvedId = stableId("module", "unresolved-call", call.fullName);
    if (!this.graph.getNode(unresolvedId)) {
      this.graph.addNode(
        createGraphNode(
          unresolvedId,
          "module",
          call.fullName,
          call.location,
          `unresolved:${call.fullName}`,
          "unresolved",
          {
            inferred: false,
          },
        ),
      );
    }

    this.graph.addEdge(
      createGraphEdge(
        stableId(
          "edge",
          "CALLS_UNRESOLVED",
          fromSymbolId,
          unresolvedId,
          call.location.startLine,
        ),
        "CALLS_UNRESOLVED",
        fromSymbolId,
        unresolvedId,
        false,
        [call.location],
        {
          unresolvedName: call.name,
        },
      ),
    );
  }

  /**
   * Finds the definition a call refers to, or undefined when it is genuinely ambiguous.
   * A missing edge is honest; an edge to the wrong function misleads whoever reads the graph.
   */
  private resolveCall(call: { name: string; fullName: string }, site: CallSite, depth = 0): string | undefined {
    const { file: filePath, owner, types } = site;
    const family = languageFamily(filePath);
    let candidates = this.named(call.name, family);
    // C and C++: a header only declares the function, so prefer the file that defines it.
    const definitions = family === ".c" ? candidates.filter((c) => !/\.h(h|pp|xx)?$/i.test(c.file)) : [];
    if (definitions.length > 0) candidates = definitions;
    const importMap = this.importMaps.get(filePath);
    const pick = (options: SymbolCandidate[]) => this.closest(options, filePath);

    /** The method on a type, or the closest one it inherits. */
    const ofType = (type: TypeRef): string | undefined => {
      const seen = new Set<string>();
      let level = [type];
      while (level.length > 0) {
        for (const { name, file } of level) {
          seen.add(name);
          const methods = candidates.filter((c) => c.owner === name);
          const inFile = file ? methods.filter((c) => c.file === file) : [];
          const found = pick(inFile.length > 0 ? inFile : methods);
          if (found) return found;
        }
        level = level.flatMap((ref) => this.basesOf(ref)).filter((base) => !seen.has(base.name));
      }
      return undefined;
    };

    if (call.fullName === "super") {
      const base = owner ? this.basesOf({ name: owner, file: filePath })[0] : undefined;
      const classes = base ? this.named(base.name, family).filter((c) => c.type === "class") : [];
      return pick(base?.file ? classes.filter((c) => c.file === base.file) : classes);
    }
    if (call.fullName === `this.${call.name}`) return owner ? ofType({ name: owner, file: filePath }) : undefined;

    const qualifiers = call.fullName.split(".").slice(0, -1);
    const receiver = qualifiers[qualifiers.length - 1];
    if (receiver === "super") {
      for (const base of owner ? this.basesOf({ name: owner, file: filePath }) : []) {
        const found = ofType(base);
        if (found) return found;
      }
      return undefined;
    }

    if (receiver) {
      // When the code says what the receiver is, believe it, even if that means "not ours".
      const type = this.typeOfChain(qualifiers, site, depth);
      if (type) return ofType(type);
      if (type === null) return undefined;
    } else if (types && Object.prototype.hasOwnProperty.call(types, call.name)) {
      return undefined; // a parameter or local variable that happens to share a function's name
    }
    if (this.externalNames.get(filePath)?.has(qualifiers[0] ?? call.name)) return undefined;

    if (receiver) {
      // `import * as util` says exactly which file `util.x()` is in.
      const moduleFile = this.moduleAliases.get(filePath)?.get(receiver);
      const aliased = moduleFile && qualifiers.length === 1 && pick(candidates.filter((c) => !c.owner && c.file === moduleFile));
      if (aliased) return aliased;

      const receiverImport = importMap?.get(receiver);
      const found = ofType(receiverImport ? { name: receiverImport.exportName, file: receiverImport.resolvedFilePath } : { name: receiver });
      if (found) return found;
      if (family === "js" && qualifiers.length === 1 && !receiverImport && JS_GLOBALS.has(receiver)) return undefined;

      const functions = candidates.filter((c) => !c.owner);
      let inModule = moduleFile && pick(functions.filter((c) => c.file === moduleFile));
      // `a.b.run()` prefers a/b.py over any other b.py. Go packages are directories, not files.
      for (let from = 0; !inModule && from < qualifiers.length; from++) {
        const tail = `/${qualifiers.slice(from).join("/")}`;
        inModule = pick(functions.filter((c) => {
          const dirPath = path.dirname(c.file).replace(/\\/g, "/");
          return dirPath.endsWith(tail) || (family !== ".go" && `${dirPath}/${path.parse(c.file).name}`.endsWith(tail));
        }));
      }
      if (inModule) return inModule;
      if (COMMON_METHODS.has(call.name)) return undefined;
      // `this.graph.findPath()` inside findPath() delegates to another class, not to itself.
      const methods = candidates.filter((c) => c.owner && c.id !== site.callerId);
      return pick(methods) ?? this.sharedBaseMethod(methods);
    }

    const direct = importMap?.get(call.name);
    const directId = direct && this.symbolIdMap.get(`${direct.resolvedFilePath}::${direct.exportName}`);
    if (directId) return directId;
    // Java, C#, Ruby and friends call their own methods without `this`, and so do functions in a TypeScript namespace.
    const implicitThis = owner && ![".py", ".go", ".rs", ".php"].includes(family)
      ? family === "js" ? pick(candidates.filter((c) => c.owner === owner && c.type === "function")) : ofType({ name: owner, file: filePath })
      : undefined;
    return implicitThis ?? pick(candidates.filter((c) => !c.owner || c.type === "class"));
  }

  private named(name: string, family: string): SymbolCandidate[] {
    return (this.symbolsByName.get(name) ?? []).filter((c) => languageFamily(c.file) === family);
  }

  /** The closest scope with a match decides; overloads of one method count as one match. */
  private closest(options: SymbolCandidate[], filePath: string): string | undefined {
    const imported = this.importedFiles.get(filePath);
    const dir = path.dirname(filePath);
    const scopes = [
      (c: SymbolCandidate) => c.file === filePath,
      (c: SymbolCandidate) => Boolean(imported?.has(c.file)),
      (c: SymbolCandidate) => path.dirname(c.file) === dir,
      (c: SymbolCandidate) => !this.parsedFiles.get(c.file)?.isTestFile,
    ];
    for (const scope of scopes) {
      const hits = options.filter(scope);
      if (hits.length === 0) continue;
      return new Set(hits.map((c) => `${c.file}::${c.owner ?? ""}`)).size === 1 ? hits[0].id : undefined;
    }
    return undefined;
  }

  /** When every candidate overrides one base method, that method is what an untyped call refers to. */
  private sharedBaseMethod(methods: SymbolCandidate[]): string | undefined {
    if (methods.length < 2) return undefined;
    const inherits = (method: SymbolCandidate, base: SymbolCandidate): boolean => {
      const seen = new Set<string>();
      const queue = [{ name: method.owner!, file: method.file } as TypeRef];
      while (queue.length > 0) {
        const type = queue.pop()!;
        if (type.name === base.owner && (!type.file || type.file === base.file)) return true;
        if (seen.has(type.name)) continue;
        seen.add(type.name);
        queue.push(...this.basesOf(type));
      }
      return false;
    };
    return methods.find((base) => methods.every((method) => inherits(method, base)))?.id;
  }

  private basesOf(type: TypeRef): TypeRef[] {
    return (type.file && this.baseTypes.get(`${type.file}::${type.name}`)) || this.baseTypes.get(type.name) || [];
  }

  /**
   * The type of `a.b.c`, following fields. Undefined when the code does not say; null when
   * it does and the type is not defined in this project.
   */
  private typeOfChain(chain: string[], site: CallSite, depth: number): TypeRef | null | undefined {
    if (depth > 8) return undefined;
    const [first, ...fields] = chain;
    const has = (hints: TypeHints | undefined): hints is TypeHints => Boolean(hints) && Object.prototype.hasOwnProperty.call(hints, first);
    let type: TypeRef | null | undefined;
    if (first === "this") {
      type = site.owner ? { name: site.owner, file: site.file } : undefined;
    } else if (has(site.types)) {
      type = this.evaluate(site.types[first], site, depth + 1);
    } else {
      const declaredIn = this.moduleVariableFile(first, site.file);
      if (declaredIn) type = this.evaluate(this.parsedFiles.get(declaredIn.file)!.types![declaredIn.name], { file: declaredIn.file }, depth + 1);
    }
    for (const field of fields) {
      if (!type) return type;
      type = this.fieldType(type, field, depth + 1);
    }
    return type;
  }

  private moduleVariableFile(name: string, filePath: string): { file: string; name: string } | undefined {
    const files = this.moduleVariables.get(name) ?? [];
    if (files.includes(filePath)) return { file: filePath, name };
    if (languageFamily(filePath) === ".go") {
      const inPackage = files.find((file) => path.dirname(file) === path.dirname(filePath));
      return inPackage ? { file: inPackage, name } : undefined;
    }
    const source = this.importMaps.get(filePath)?.get(name);
    if (!source) return undefined;
    const declared = this.moduleVariables.get(source.exportName) ?? [];
    // An index file may only pass the variable on, so accept the one file that declares it.
    const file = declared.includes(source.resolvedFilePath) ? source.resolvedFilePath : declared.length === 1 ? declared[0] : undefined;
    return file ? { file, name: source.exportName } : undefined;
  }

  /** Resolves a type expression written by parser/type-hints.ts. */
  private evaluate(expression: string, site: CallSite, depth: number): TypeRef | null | undefined {
    if (depth > 8 || expression === "?") return undefined;
    const [head, ...fields] = expression.split("~");
    if (head === "") return null;
    let type: TypeRef | null | undefined;
    if (head.startsWith("@")) {
      type = this.typeOfChain(head.slice(1).split("."), site, depth + 1);
    } else if (head.startsWith("()")) {
      const [fullName, index] = head.slice(2).split("#");
      const parts = fullName.split(".");
      const external = this.externalNames.get(site.file)?.has(parts[0]) || (parts.length > 1 && languageFamily(site.file) === "js" && JS_GLOBALS.has(parts[0]));
      if (external) return null;
      const target = this.resolveCall({ name: parts[parts.length - 1], fullName }, site, depth + 1);
      const callee = target ? this.named(parts[parts.length - 1], languageFamily(site.file)).find((c) => c.id === target) : undefined;
      if (!callee) return undefined;
      if (callee.type === "class") type = { name: callee.symbol.name, file: callee.file };
      else {
        const returned = returnedType(callee.symbol.returnType, Number(index ?? 0));
        type = ["Self", "this", "self"].includes(returned) && callee.owner
          ? { name: callee.owner, file: callee.file }
          : this.evaluate(returned, { file: callee.file }, depth + 1);
      }
    } else {
      type = this.namedType(head, site.file, depth + 1);
    }
    for (const field of fields) {
      if (!type) return type;
      type = this.fieldType(type, field, depth + 1);
    }
    return type;
  }

  /** The project type a written name refers to, or null when it comes from elsewhere. */
  private namedType(written: string, filePath: string, depth: number): TypeRef | null | undefined {
    const parts = written.split(".");
    const name = parts[parts.length - 1];
    if (this.externalNames.get(filePath)?.has(parts[0])) return null;
    const family = languageFamily(filePath);
    const source = this.importMaps.get(filePath)?.get(parts[0]);
    const declared = this.named(parts.length === 1 && source ? source.exportName : name, family)
      .filter((c) => ["class", "interface", "type", "enum"].includes(c.type));
    if (declared.length === 0) return null;
    const imported = this.importedFiles.get(filePath);
    const found = declared.find((c) => c.file === (source?.resolvedFilePath ?? filePath))
      ?? (parts.length > 1 && family === ".go" ? declared.find((c) => path.basename(path.dirname(c.file)) === parts[0]) : undefined)
      ?? declared.find((c) => imported?.has(c.file))
      ?? declared.find((c) => path.dirname(c.file) === path.dirname(filePath))
      ?? (declared.length === 1 ? declared[0] : undefined);
    if (!found) return undefined;
    const alias = found.symbol.fields?.["="];
    return alias !== undefined ? this.evaluate(alias, { file: found.file }, depth + 1) : { name: found.symbol.name, file: found.file };
  }

  private fieldType(type: TypeRef, field: string, depth: number, seen = new Set<string>()): TypeRef | null | undefined {
    if (seen.has(type.name)) return undefined;
    seen.add(type.name);
    const declared = (this.symbolsByName.get(type.name) ?? []).find((c) => ["class", "interface", "type"].includes(c.type) && (!type.file || c.file === type.file));
    const fields = declared?.symbol.fields;
    if (declared && fields && Object.prototype.hasOwnProperty.call(fields, field)) {
      return this.evaluate(fields[field], { file: declared.file, owner: type.name }, depth + 1);
    }
    for (const base of this.basesOf(type)) {
      const inherited = this.fieldType(base, field, depth + 1, seen);
      if (inherited !== undefined) return inherited;
    }
    return undefined;
  }

  /** `from package import a, b` may name several module files; give each its own import. */
  private splitPackageImports(imports: ParsedImport[], filePath: string): ParsedImport[] {
    if (languageFamily(filePath) !== ".py") return imports;
    return imports.flatMap((item) => {
      if (item.bindings.length < 2 || item.bindings[0].kind !== "named") return [item];
      const whole = this.importResolver.resolve(item.module, filePath);
      const separate = item.bindings.filter((binding) =>
        this.importResolver.resolve(item.module, filePath, [binding.importedName]) !== whole);
      const rest = item.bindings.filter((binding) => !separate.includes(binding));
      return [
        ...separate.map((binding) => ({ ...item, bindings: [binding] })),
        ...(rest.length > 0 ? [{ ...item, bindings: rest }] : []),
      ];
    });
  }

  private resolveLocalSymbolId(
    filePath: string,
    name: string,
    owner?: string,
  ): string | undefined {
    if (owner) {
      const owned = this.symbolIdMap.get(`${filePath}::${owner}::${name}`);
      if (owned) {
        return owned;
      }
    }

    return this.symbolIdMap.get(`${filePath}::${name}`);
  }

  private findGlobalSymbolId(name: string, fromFile: string): string | undefined {
    return this.symbolsByName.get(name)?.find((c) => languageFamily(c.file) === languageFamily(fromFile))?.id;
  }

  private resolveImportTarget(
    parsedImport: ParsedImport,
    fromFile: string,
  ): ResolvedImportTarget {
    const resolvedPath = languageFamily(fromFile) === "js"
      ? this.resolveModulePath(parsedImport.module, fromFile)
      : this.importResolver.resolve(parsedImport.module, fromFile, parsedImport.bindings.map((binding) => binding.importedName));
    if (resolvedPath && this.fileIdMap.has(resolvedPath)) {
      return {
        type: "file",
        path: resolvedPath,
        id: this.fileIdMap.get(resolvedPath)!,
      };
    }

    if (resolvedPath && fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
      const fileId = stableId("file", resolvedPath);
      if (!this.graph.getNode(fileId)) {
        this.graph.addNode(
          createGraphNode(
            fileId,
            "file",
            path.relative(this.projectRoot, resolvedPath),
            {
              file: resolvedPath,
              startLine: 1,
              endLine: 1,
              startCol: 1,
              endCol: 1,
            },
            resolvedPath,
            "Referenced file",
          ),
        );
      }

      this.fileIdMap.set(resolvedPath, fileId);
      return {
        type: "file",
        path: resolvedPath,
        id: fileId,
      };
    }

    const moduleId = stableId("module", parsedImport.module);
    if (!this.graph.getNode(moduleId)) {
      this.graph.addNode(
        createGraphNode(
          moduleId,
          "module",
          parsedImport.module,
          parsedImport.location,
          parsedImport.module,
          this.isExternalModule(parsedImport.module)
            ? "External module"
            : "unresolved",
          {
            external: this.isExternalModule(parsedImport.module),
            inferred: false,
          },
        ),
      );
    }

    return {
      type: "module",
      path: parsedImport.module,
      id: moduleId,
    };
  }

  private resolveImportBindingTarget(
    target: ResolvedImportTarget,
    binding: ParsedImportBinding,
  ): string | undefined {
    if (target.type !== "file") {
      return undefined;
    }

    const parsedTargetFile = this.parsedFiles.get(target.path);
    if (!parsedTargetFile) {
      return undefined;
    }

    const matchedExport = parsedTargetFile.exports.find((item) => {
      if (binding.kind === "default") {
        return item.exportedName === "default";
      }

      if (binding.kind === "namespace") {
        return false;
      }

      return (
        item.exportedName === binding.importedName ||
        item.name === binding.importedName
      );
    });

    if (!matchedExport) {
      return undefined;
    }

    if (matchedExport.name === "*" || matchedExport.kind === "reexport") {
      return target.id;
    }

    return (
      this.resolveLocalSymbolId(target.path, matchedExport.name) ||
      this.findGlobalSymbolId(matchedExport.name, target.path)
    );
  }

  private resolveModulePath(
    moduleName: string,
    fromFile: string,
  ): string | undefined {
    if (!moduleName) {
      return undefined;
    }

    if (!moduleName.startsWith(".")) {
      for (const alias of this.pathAliases) {
        if (
          moduleName === alias.prefix ||
          (moduleName.startsWith(alias.prefix) &&
            moduleName.endsWith(alias.suffix))
        ) {
          const matched = moduleName.slice(
            alias.prefix.length,
            moduleName.length - alias.suffix.length,
          );
          for (const target of alias.targets) {
            const targetPath = target.replace("*", matched);
            const resolved = this.resolveFileCandidates(
              path.resolve(this.projectRoot, targetPath),
            );
            if (resolved) {
              return resolved;
            }
          }
        }
      }

      const directAlias = path.resolve(this.projectRoot, moduleName);
      const aliasResolved = this.resolveFileCandidates(directAlias);
      if (aliasResolved) {
        return aliasResolved;
      }

      const srcAlias = path.resolve(this.projectRoot, "src", moduleName);
      return this.resolveFileCandidates(srcAlias);
    }

    const base = path.resolve(path.dirname(fromFile), moduleName);
    return this.resolveFileCandidates(base);
  }

  private resolveFileCandidates(basePath: string): string | undefined {
    const parsed = path.parse(basePath);
    const withoutRuntimeExtension = [".js", ".jsx", ".mjs", ".cjs"].includes(
      parsed.ext,
    )
      ? path.join(parsed.dir, parsed.name)
      : basePath;

    const candidates = [
      basePath,
      withoutRuntimeExtension,
      `${withoutRuntimeExtension}.ts`,
      `${withoutRuntimeExtension}.tsx`,
      `${withoutRuntimeExtension}.js`,
      `${withoutRuntimeExtension}.jsx`,
      `${withoutRuntimeExtension}.mjs`,
      `${withoutRuntimeExtension}.cjs`,
      path.join(withoutRuntimeExtension, "index.ts"),
      path.join(withoutRuntimeExtension, "index.tsx"),
      path.join(withoutRuntimeExtension, "index.js"),
      path.join(withoutRuntimeExtension, "index.jsx"),
      path.join(withoutRuntimeExtension, "index.mjs"),
      path.join(withoutRuntimeExtension, "index.cjs"),
    ];

    return candidates.find((candidate) => fs.existsSync(candidate));
  }

  private async parseFilesSequential(
    files: string[],
    parsed: Map<string, ParsedFile>,
    showProgress: boolean = true,
    onProgress?: (progress: BuildProgress) => void,
  ): Promise<void> {
    let spinner: any = null;
    let processed = 0;
    const total = files.length;
    const startTime = Date.now();
    const slowFiles: string[] = [];
    
    if (showProgress) {
      const ora = (await import('ora')).default;
      spinner = ora({
        text: `Parsing files: 0/${total} (0%) - Starting...`,
        spinner: 'dots'
      }).start();
    }
    
    for (const file of files) {
      const fileStartTime = Date.now();
      try {
        // Show which file we're parsing
        if (spinner) {
          const shortPath = file.length > 50 ? '...' + file.slice(-47) : file;
          spinner.text = `Parsing: ${shortPath}`;
        }
        
        parsed.set(file, Parser.parseFile(file));
        
        const fileTime = Date.now() - fileStartTime;
        if (fileTime > 5000) { // Track files that take more than 5 seconds
          slowFiles.push(`${file} (${Math.round(fileTime / 1000)}s)`);
        }
        
        processed++;
        if (spinner) {
          const percentage = Math.round((processed / total) * 100);
          const elapsed = Date.now() - startTime;
          const avgTimePerFile = elapsed / processed;
          const remaining = (total - processed) * avgTimePerFile;
          const remainingSeconds = Math.round(remaining / 1000);
          
          spinner.text = `Parsing files: ${processed}/${total} (${percentage}%) - ${remainingSeconds}s remaining`;
        }
        onProgress?.({
          phase: "parse",
          current: processed,
          total,
          filePath: file,
          status: "parsed",
          message: `Analyzing ${processed}/${total}: ${path.basename(file)}`,
        });
      } catch (error) {
        if (spinner) {
          spinner.warn(`Failed to parse: ${file}`);
          const ora = (await import('ora')).default;
          spinner = ora({
            text: `Continuing... ${processed + 1}/${total}`,
            spinner: 'dots'
          }).start();
        } else {
          logger.warn(`Failed to parse: ${file}`, error);
        }
        processed++;
        onProgress?.({
          phase: "parse",
          current: processed,
          total,
          filePath: file,
          status: "failed",
          message: `Skipping ${path.basename(file)} (${processed}/${total})`,
        });
      }
    }
    
    if (spinner) {
      const totalTime = Math.round((Date.now() - startTime) / 1000);
      spinner.succeed(`Parsed ${processed}/${total} files in ${totalTime}s`);
      
      if (slowFiles.length > 0) {
        logger.warn(`Slow files detected (>5s): ${slowFiles.slice(0, 5).join(', ')}${slowFiles.length > 5 ? ` and ${slowFiles.length - 5} more` : ''}`);
      }
    }
  }

  private async parseFilesParallel(
    files: string[],
    parsed: Map<string, ParsedFile>,
    onProgress?: (progress: BuildProgress) => void,
  ): Promise<void> {
    const ora = (await import('ora')).default;
    const spinner = ora({
      text: `Parsing files: 0/${files.length} (0%) - Starting parallel parsing...`,
      spinner: 'dots'
    }).start();
    
    const startTime = Date.now();
    const parallelParser = new ParallelParser();
    
    // Parse files with progress callback
    const results = await parallelParser.parseFiles(files, (current, total, filePath, status) => {
      const percentage = Math.round((current / total) * 100);
      const elapsed = Date.now() - startTime;
      const avgTimePerFile = elapsed / Math.max(current, 1);
      const remaining = (total - current) * avgTimePerFile;
      const remainingSeconds = Math.round(remaining / 1000);
      
      spinner.text = `Parsing files: ${current}/${total} (${percentage}%) - ${remainingSeconds}s remaining`;
      onProgress?.({
        phase: "parse",
        current,
        total,
        filePath,
        status,
        message: `${status === 'failed' ? 'Skipping' : 'Analyzing'} ${current}/${total}${filePath ? `: ${path.basename(filePath)}` : ''}`,
      });
    });
    
    // Process results
    for (const [filePath, result] of results) {
      parsed.set(filePath, result);
    }
    
    const totalTime = Math.round((Date.now() - startTime) / 1000);
    spinner.succeed(`Parsed ${results.size}/${files.length} files in ${totalTime}s (parallel)`);
  }

  private isExternalModule(moduleName: string): boolean {
    return !moduleName.startsWith(".") && !path.isAbsolute(moduleName);
  }

  private loadPathAliases(root: string): PathAlias[] {
    const tsconfigPath = path.join(root, "tsconfig.json");
    if (!fs.existsSync(tsconfigPath)) {
      return [];
    }

    try {
      const raw = JSON.parse(fs.readFileSync(tsconfigPath, "utf-8")) as {
        compilerOptions?: {
          baseUrl?: string;
          paths?: Record<string, string[]>;
        };
      };
      const baseUrl = raw.compilerOptions?.baseUrl || ".";
      const paths = raw.compilerOptions?.paths || {};

      return Object.entries(paths).map(([pattern, targets]) => {
        const starIndex = pattern.indexOf("*");
        const prefix = starIndex >= 0 ? pattern.slice(0, starIndex) : pattern;
        const suffix = starIndex >= 0 ? pattern.slice(starIndex + 1) : "";
        return {
          prefix,
          suffix,
          targets: targets.map((target) => path.join(baseUrl, target)),
        };
      });
    } catch (error) {
      logger.debug("Failed to load tsconfig path aliases", error);
      return [];
    }
  }

  /**
   * Add documentation files to the graph
   */
  async addDocumentation(includePatterns?: string[]): Promise<void> {
    const { DocumentationBuilder } = await import('./documentation-builder.js');
    const { MarkdownParser } = await import('../parser/markdown.js');
    
    // Default patterns for documentation files
    const patterns = includePatterns || [
      'README.md',
      'CHANGELOG.md',
      'CONTRIBUTING.md',
      'docs/**/*.md',
      'documentation/**/*.md',
      '*.md',
    ];
    
    // Find documentation files by walking the directory
    const docFiles: string[] = [];
    
    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) {
        return;
      }
      
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relativePath = path.relative(this.projectRoot, fullPath);
        
        // Skip excluded directories
        if (
          relativePath.includes('node_modules') ||
          relativePath.includes('dist') ||
          relativePath.includes('build') ||
          relativePath.includes('.git')
        ) {
          continue;
        }
        
        if (entry.isDirectory()) {
          walk(fullPath);
          continue;
        }
        
        // Check if it's a markdown file
        if (MarkdownParser.isMarkdownFile(fullPath)) {
          // Check if it matches any of the patterns
          const shouldInclude = patterns.some(pattern => {
            if (pattern === '*.md') {
              return path.dirname(fullPath) === this.projectRoot;
            }
            if (pattern.includes('**')) {
              const regex = new RegExp(
                pattern.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*')
              );
              return regex.test(relativePath);
            }
            return relativePath === pattern || relativePath.endsWith('/' + pattern);
          });
          
          if (shouldInclude) {
            docFiles.push(fullPath);
          }
        }
      }
    };
    
    walk(this.projectRoot);
    
    // Remove duplicates
    const uniqueDocFiles = Array.from(new Set(docFiles)).sort();
    
    if (uniqueDocFiles.length === 0) {
      logger.info('No documentation files found');
      return;
    }
    
    logger.info(`Found ${uniqueDocFiles.length} documentation files`);
    
    // Create documentation builder
    const docBuilder = new DocumentationBuilder(this.graph, this.projectRoot);
    
    // Add documentation with progress tracking
    const ora = (await import('ora')).default;
    const spinner = ora({
      text: `Processing documentation: 0/${uniqueDocFiles.length}`,
      spinner: 'dots',
    }).start();
    
    docBuilder.addDocumentation(uniqueDocFiles, (current, total) => {
      const percentage = Math.round((current / total) * 100);
      spinner.text = `Processing documentation: ${current}/${total} (${percentage}%)`;
    });
    
    const stats = docBuilder.getStats();
    spinner.succeed(
      `Processed ${stats.totalDocs} documentation sections, ` +
      `${stats.totalExamples} examples, ` +
      `linked to ${stats.linkedSymbols} symbols (${stats.coverage.toFixed(1)}% coverage)`
    );
  }

  /**
   * Add API schemas to the graph
   */
  async addAPISchemas(includePatterns?: string[]): Promise<void> {
    const { APIBuilder } = await import('./api-builder.js');
    const { OpenAPIParser } = await import('../parser/openapi.js');
    const { GraphQLSchemaParser } = await import('../parser/graphql-schema.js');
    
    // Default patterns for API schema files
    const patterns = includePatterns || [
      '**/openapi.yaml',
      '**/openapi.yml',
      '**/openapi.json',
      '**/swagger.yaml',
      '**/swagger.yml',
      '**/swagger.json',
      '**/api-spec.yaml',
      '**/api-spec.yml',
      '**/schema.graphql',
      '**/schema.gql',
      '**/*.graphql',
      '**/*.gql',
    ];
    
    // Find API schema files by walking the directory
    const schemaFiles: string[] = [];
    
    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) {
        return;
      }
      
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relativePath = path.relative(this.projectRoot, fullPath);
        
        // Skip excluded directories
        if (
          relativePath.includes('node_modules') ||
          relativePath.includes('dist') ||
          relativePath.includes('build') ||
          relativePath.includes('.git') ||
          relativePath.includes('test') ||
          relativePath.includes('tests')
        ) {
          continue;
        }
        
        if (entry.isDirectory()) {
          walk(fullPath);
          continue;
        }
        
        // Check if it's an API schema file
        if (OpenAPIParser.isOpenAPIFile(fullPath) || GraphQLSchemaParser.isGraphQLFile(fullPath)) {
          // Check if it matches any of the patterns
          const shouldInclude = patterns.some(pattern => {
            // Simple filename match
            if (!pattern.includes('/') && !pattern.includes('*')) {
              return entry.name === pattern;
            }
            
            // Escape dots first, then handle wildcards
            let regexPattern = pattern.replace(/\./g, '\\.');
            
            // Pattern with **
            if (pattern.includes('**')) {
              regexPattern = regexPattern
                .replace(/\*\*/g, '.*')  // ** matches any path
                .replace(/\*/g, '[^/]*'); // * matches any filename part
            } else if (pattern.includes('*')) {
              regexPattern = regexPattern.replace(/\*/g, '[^/]*');
            }
            
            const regex = new RegExp('^' + regexPattern + '$');
            const normalizedPath = relativePath.replace(/\\/g, '/');
            return regex.test(normalizedPath);
          });
          
          if (shouldInclude) {
            schemaFiles.push(fullPath);
          }
        }
      }
    };
    
    walk(this.projectRoot);
    
    // Remove duplicates
    const uniqueSchemaFiles = Array.from(new Set(schemaFiles)).sort();
    
    if (uniqueSchemaFiles.length === 0) {
      logger.info('No API schema files found');
      return;
    }
    
    logger.info(`Found ${uniqueSchemaFiles.length} API schema files`);
    
    // Create API builder
    const apiBuilder = new APIBuilder(this.graph, this.projectRoot);
    
    // Add API schemas with progress tracking
    const ora = (await import('ora')).default;
    const spinner = ora({
      text: `Processing API schemas: 0/${uniqueSchemaFiles.length}`,
      spinner: 'dots',
    }).start();
    
    apiBuilder.addAPISchemas(uniqueSchemaFiles, (current, total) => {
      const percentage = Math.round((current / total) * 100);
      spinner.text = `Processing API schemas: ${current}/${total} (${percentage}%)`;
    });
    
    const stats = apiBuilder.getStats();
    spinner.succeed(
      `Processed ${stats.totalSchemas} API schemas, ` +
      `${stats.totalEndpoints} REST endpoints, ` +
      `${stats.totalOperations} GraphQL operations, ` +
      `${stats.totalTypes} types, ` +
      `linked ${stats.linkedHandlers} handlers (${stats.coverage.toFixed(1)}% coverage)`
    );
  }
}
