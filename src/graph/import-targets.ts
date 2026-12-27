import fs from "fs";
import path from "path";
import { ParsedImport, ParsedImportBinding } from "../types/models.js";
import { logger, stableId } from "../utils/index.js";
import { ImportResolver, languageFamily } from "./import-resolver.js";
import { GraphModel, createGraphNode } from "./model.js";
import { SymbolIndex } from "./symbol-index.js";

interface ResolvedImportTarget {
  type: "file" | "module";
  path: string;
  id: string;
}

interface PathAlias {
  prefix: string;
  suffix: string;
  targets: string[];
}

/** Finds the file, outside module or symbol that an import statement refers to. */
export class ImportTargets {
  private importResolver: ImportResolver;
  private pathAliases: PathAlias[];

  /** Create this after every file is in the index: it looks paths up among them. */
  constructor(private graph: GraphModel, private index: SymbolIndex, private projectRoot: string) {
    this.importResolver = new ImportResolver(projectRoot, index.parsedFiles.keys());
    this.pathAliases = loadPathAliases(projectRoot);
  }

  /** `from package import a, b` may name several module files; give each its own import. */
  splitPackageImports(imports: ParsedImport[], filePath: string): ParsedImport[] {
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

  resolveImportTarget(
    parsedImport: ParsedImport,
    fromFile: string,
  ): ResolvedImportTarget {
    const resolvedPath = languageFamily(fromFile) === "js"
      ? this.resolveModulePath(parsedImport.module, fromFile)
      : this.importResolver.resolve(parsedImport.module, fromFile, parsedImport.bindings.map((binding) => binding.importedName));
    if (resolvedPath && this.index.fileIdMap.has(resolvedPath)) {
      return {
        type: "file",
        path: resolvedPath,
        id: this.index.fileIdMap.get(resolvedPath)!,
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

      this.index.fileIdMap.set(resolvedPath, fileId);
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
          isExternalModule(parsedImport.module)
            ? "External module"
            : "unresolved",
          {
            external: isExternalModule(parsedImport.module),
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

  resolveImportBindingTarget(
    target: ResolvedImportTarget,
    binding: ParsedImportBinding,
  ): string | undefined {
    if (target.type !== "file") {
      return undefined;
    }

    const parsedTargetFile = this.index.parsedFiles.get(target.path);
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
      this.index.resolveLocalSymbolId(target.path, matchedExport.name) ||
      this.index.findGlobalSymbolId(matchedExport.name, target.path)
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
            const resolved = resolveFileCandidates(
              path.resolve(this.projectRoot, targetPath),
            );
            if (resolved) {
              return resolved;
            }
          }
        }
      }

      const directAlias = path.resolve(this.projectRoot, moduleName);
      const aliasResolved = resolveFileCandidates(directAlias);
      if (aliasResolved) {
        return aliasResolved;
      }

      const srcAlias = path.resolve(this.projectRoot, "src", moduleName);
      return resolveFileCandidates(srcAlias);
    }

    const base = path.resolve(path.dirname(fromFile), moduleName);
    return resolveFileCandidates(base);
  }
}

function resolveFileCandidates(basePath: string): string | undefined {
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

export function isExternalModule(moduleName: string): boolean {
  return !moduleName.startsWith(".") && !path.isAbsolute(moduleName);
}

function loadPathAliases(root: string): PathAlias[] {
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
