import { ParsedCall, ParsedSymbol } from "../types/models.js";
import { stableId } from "../utils/index.js";
import { CallResolver, CallSite } from "./call-resolver.js";
import { ImportTargets, isExternalModule } from "./import-targets.js";
import { GraphModel, createGraphEdge, createGraphNode } from "./model.js";
import { SymbolIndex, TypeRef } from "./symbol-index.js";

/** Adds the edges between files and symbols: imports, exports, inheritance, calls and the like. */
export class RelationshipBuilder {
  private imports: ImportTargets;
  private calls: CallResolver;

  constructor(private graph: GraphModel, private index: SymbolIndex, projectRoot: string) {
    this.imports = new ImportTargets(graph, index, projectRoot);
    this.calls = new CallResolver(index);
  }

  async buildRelationshipEdges(): Promise<void> {
    const ora = (await import('ora')).default;
    const spinner = ora('Building import relationships...').start();
    
    // First pass: build import resolver maps for all files
    const importResolverMaps = new Map<string, Map<string, { resolvedFilePath: string; exportName: string }>>();
    
    let processed = 0;
    const total = this.index.parsedFiles.size;
    const startTime = Date.now();
    
    for (const [filePath, parsed] of this.index.parsedFiles) {
      parsed.imports = this.imports.splitPackageImports(parsed.imports, filePath);
      const imported = new Set<string>();
      const moduleAliases = new Map<string, string>();
      this.index.importedFiles.set(filePath, imported);
      this.index.moduleAliases.set(filePath, moduleAliases);
      const external = new Set<string>();
      this.index.externalNames.set(filePath, external);
      const importAliasMap = new Map<string, { resolvedFilePath: string; exportName: string }>();
      
      for (const parsedImport of parsed.imports) {
        const target = this.imports.resolveImportTarget(parsedImport, filePath);
        if (target.type === 'file') {
          imported.add(target.path);
          for (const binding of parsedImport.bindings) {
            if (binding.kind === 'namespace') moduleAliases.set(binding.localName, target.path);
          }
        } else if (isExternalModule(parsedImport.module)) {
          const names = parsedImport.bindings.map((binding) => binding.localName);
          (names.length > 0 ? names : [parsedImport.module.split(/[./\\]|::/).pop()!]).forEach((name) => external.add(name));
        }
        
        // For each binding, try to resolve to actual export
        for (const binding of parsedImport.bindings) {
          if (target.type === 'file') {
            const parsedTargetFile = this.index.parsedFiles.get(target.path);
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
      this.index.importMaps.set(filePath, importAliasMap);
      for (const name of Object.keys(parsed.types ?? {})) {
        this.index.moduleVariables.set(name, [...(this.index.moduleVariables.get(name) ?? []), filePath]);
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
        this.index.baseTypes.set(`${filePath}::${symbol.name}`, refs);
        if (!this.index.baseTypes.has(symbol.name)) this.index.baseTypes.set(symbol.name, refs);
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
    for (const [filePath, parsed] of this.index.parsedFiles) {
      const fromFileId = this.index.fileIdMap.get(filePath);
      if (!fromFileId) {
        continue;
      }

      const importResolverMap = importResolverMaps.get(filePath) || new Map();

      for (const parsedImport of parsed.imports) {
        const target = this.imports.resolveImportTarget(parsedImport, filePath);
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
            target.type !== "module" || !isExternalModule(target.path),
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
          const resolvedSymbolId = this.imports.resolveImportBindingTarget(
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
          const target = this.imports.resolveImportTarget(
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
    
    for (const [filePath, parsed] of this.index.parsedFiles) {
      const importResolverMap = importResolverMaps.get(filePath) || new Map();
      
      const fileId = this.index.fileIdMap.get(filePath);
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
    const symbolId = this.index.resolveLocalSymbolId(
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
          ? this.index.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
          : undefined;
        
        const finalTarget =
          targetId ||
          this.index.resolveLocalSymbolId(filePath, symbol.extendsName) ||
          this.index.findGlobalSymbolId(symbol.extendsName, filePath);
          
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
          ? this.index.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
          : undefined;
        
        const finalTarget =
          targetId ||
          this.index.resolveLocalSymbolId(filePath, implemented) ||
          this.index.findGlobalSymbolId(implemented, filePath);
          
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
          ? this.index.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
          : undefined;
        
        const finalTarget =
          targetId ||
          this.index.resolveLocalSymbolId(filePath, decorator) ||
          this.index.findGlobalSymbolId(decorator, filePath);
          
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
        this.index.resolveLocalSymbolId(filePath, symbol.relatedTo) ||
        this.index.findGlobalSymbolId(
          symbol.relatedTo.split(".").pop() || symbol.relatedTo,
          filePath,
        ) ||
        this.index.fileIdMap.get(filePath);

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
        ? this.index.symbolIdMap.get(`${importResolution.resolvedFilePath}::${importResolution.exportName}`)
        : undefined;
      
      const finalTarget =
        targetId ||
        this.index.resolveLocalSymbolId(filePath, symbol.relatedTo) ||
        this.index.findGlobalSymbolId(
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
    const localTarget = this.calls.resolveCall(call, site);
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
            ...(this.index.importMaps.get(site.file)?.has(call.name) && { resolvedViaImport: true }),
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
}
