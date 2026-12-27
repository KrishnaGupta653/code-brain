import fs from "fs";
import os from "os";
import path from "path";
import { GraphModel, createGraphEdge, createGraphNode } from "./model.js";
import { SemanticAnalyzer } from "./semantics.js";
import { RelationshipAnalyzer } from "./relationships.js";
import { GraphAnalytics } from "./analytics.js";
import { addAPISchemas, addDocumentation } from "./docs-and-schemas.js";
import { BuildProgress, parseFilesParallel, parseFilesSequential } from "./file-parsing.js";
import { enrichWithGitMetadata } from "./git-metadata.js";
import { RelationshipBuilder } from "./relationship-builder.js";
import { SymbolIndex } from "./symbol-index.js";
import { ProvenanceTracker } from "../provenance/tracker.js";
import { ParsedFile } from "../types/models.js";
import { hashFile, logger, scanSourceFiles, stableId } from "../utils/index.js";

export type { BuildProgress };

function countLines(filePath: string): number {
  try {
    return fs.readFileSync(filePath, "utf-8").trimEnd().split("\n").length;
  } catch {
    return 0;
  }
}

export class GraphBuilder {
  private graph: GraphModel = new GraphModel();
  private index = new SymbolIndex();
  private fileHashMap: Map<string, { hash: string; language: string; size: number }> = new Map();
  private projectId = "";
  private projectRoot = "";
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
    this.index = new SymbolIndex();
    this.fileHashMap.clear();
    this.projectRoot = root;
    this.projectId = stableId("project", root);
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
      await parseFilesParallel(toParse, parsed, onProgress);
    } else {
      await parseFilesSequential(toParse, parsed, true, onProgress);
    }

    // Workers finish in any order; adding files in a fixed one keeps the graph reproducible.
    this.parseCache?.clear();
    for (const file of files) {
      const result = parsed.get(file);
      if (!result) continue;
      this.parseCache?.set(file, result);
      this.index.parsedFiles.set(file, result);
      this.addFileAndSymbols(file, result);
      this.fileHashMap.set(file, { hash: result.hash, language: result.language, size: fs.statSync(file).size });
    }

    onProgress?.({ phase: "relationships", message: "Building import relationships..." });
    await new RelationshipBuilder(this.graph, this.index, root).buildRelationshipEdges();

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
    await enrichWithGitMetadata(this.graph, this.projectRoot);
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
    this.index.fileIdMap.set(filePath, fileId);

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
      this.index.symbolIdMap.set(
        `${filePath}::${symbol.owner || ""}::${symbol.name}`,
        symbolId,
      );
      if (["function", "method", "class", "interface", "type", "enum", "constant", "variable"].includes(symbol.type)) {
        const sameName = this.index.symbolsByName.get(symbol.name) ?? [];
        sameName.push({ id: symbolId, file: filePath, owner: symbol.owner, type: symbol.type, symbol });
        this.index.symbolsByName.set(symbol.name, sameName);
      }
      // A bare name means the top-level symbol; a method must not replace it.
      const bareKey = `${filePath}::${symbol.name}`;
      if (!symbol.owner || !this.index.symbolIdMap.has(bareKey)) {
        this.index.symbolIdMap.set(bareKey, symbolId);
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
          this.index.symbolIdMap.get(`${filePath}::${symbol.owner}`) ||
          this.index.symbolIdMap.get(`${filePath}::::${symbol.owner}`);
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

  /**
   * Add documentation files to the graph
   */
  async addDocumentation(includePatterns?: string[]): Promise<void> {
    await addDocumentation(this.graph, this.projectRoot, includePatterns);
  }

  /**
   * Add API schemas to the graph
   */
  async addAPISchemas(includePatterns?: string[]): Promise<void> {
    await addAPISchemas(this.graph, this.projectRoot, includePatterns);
  }
}
