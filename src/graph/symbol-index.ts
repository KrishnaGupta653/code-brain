import { ParsedFile, ParsedSymbol } from "../types/models.js";
import { languageFamily } from "./import-resolver.js";

export interface SymbolCandidate {
  id: string;
  file: string;
  owner?: string;
  type: string;
  symbol: ParsedSymbol;
}

export type ImportMap = Map<string, { resolvedFilePath: string; exportName: string }>;

export interface TypeRef {
  name: string;
  file?: string;
}

/** What the files of one build define and import, shared by the steps that link them together. */
export class SymbolIndex {
  parsedFiles: Map<string, ParsedFile> = new Map();
  fileIdMap: Map<string, string> = new Map();
  symbolIdMap: Map<string, string> = new Map();
  symbolsByName: Map<string, SymbolCandidate[]> = new Map();
  importedFiles: Map<string, Set<string>> = new Map();
  /** Per file: names bound to a whole module, e.g. `import * as x` or Python's `import a.b as x` */
  moduleAliases: Map<string, Map<string, string>> = new Map();
  /** Base classes by `file::Class`, and by plain class name for when the file is unknown */
  baseTypes: Map<string, TypeRef[]> = new Map();
  /** Per file: names that come from outside the project, e.g. `os` or `fmt` */
  externalNames: Map<string, Set<string>> = new Map();
  importMaps: Map<string, ImportMap> = new Map();
  /** Files that declare a module-level variable, by its name */
  moduleVariables: Map<string, string[]> = new Map();

  resolveLocalSymbolId(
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

  findGlobalSymbolId(name: string, fromFile: string): string | undefined {
    return this.symbolsByName.get(name)?.find((c) => languageFamily(c.file) === languageFamily(fromFile))?.id;
  }
}
