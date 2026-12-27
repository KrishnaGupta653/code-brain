import path from "path";
import { returnedType, TypeHints } from "../parser/type-hints.js";
import { languageFamily } from "./import-resolver.js";
import { SymbolCandidate, SymbolIndex, TypeRef } from "./symbol-index.js";

/** Where a call is written, which decides what the names in it mean. */
export interface CallSite {
  file: string;
  owner?: string;
  types?: TypeHints;
  callerId?: string;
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

/** Works out which definition a call refers to, using imports, scopes and the types written in the code. */
export class CallResolver {
  constructor(private index: SymbolIndex) {}

  /**
   * Finds the definition a call refers to, or undefined when it is genuinely ambiguous.
   * A missing edge is honest; an edge to the wrong function misleads whoever reads the graph.
   */
  resolveCall(call: { name: string; fullName: string }, site: CallSite, depth = 0): string | undefined {
    const { file: filePath, owner, types } = site;
    const family = languageFamily(filePath);
    let candidates = this.named(call.name, family);
    // C and C++: a header only declares the function, so prefer the file that defines it.
    const definitions = family === ".c" ? candidates.filter((c) => !/\.h(h|pp|xx)?$/i.test(c.file)) : [];
    if (definitions.length > 0) candidates = definitions;
    const importMap = this.index.importMaps.get(filePath);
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
    if (this.index.externalNames.get(filePath)?.has(qualifiers[0] ?? call.name)) return undefined;

    if (receiver) {
      // `import * as util` says exactly which file `util.x()` is in.
      const moduleFile = this.index.moduleAliases.get(filePath)?.get(receiver);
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
    const directId = direct && this.index.symbolIdMap.get(`${direct.resolvedFilePath}::${direct.exportName}`);
    if (directId) return directId;
    // Java, C#, Ruby and friends call their own methods without `this`, and so do functions in a TypeScript namespace.
    const implicitThis = owner && ![".py", ".go", ".rs", ".php"].includes(family)
      ? family === "js" ? pick(candidates.filter((c) => c.owner === owner && c.type === "function")) : ofType({ name: owner, file: filePath })
      : undefined;
    return implicitThis ?? pick(candidates.filter((c) => !c.owner || c.type === "class"));
  }

  private named(name: string, family: string): SymbolCandidate[] {
    return (this.index.symbolsByName.get(name) ?? []).filter((c) => languageFamily(c.file) === family);
  }

  /** The closest scope with a match decides; overloads of one method count as one match. */
  private closest(options: SymbolCandidate[], filePath: string): string | undefined {
    const imported = this.index.importedFiles.get(filePath);
    const dir = path.dirname(filePath);
    const scopes = [
      (c: SymbolCandidate) => c.file === filePath,
      (c: SymbolCandidate) => Boolean(imported?.has(c.file)),
      (c: SymbolCandidate) => path.dirname(c.file) === dir,
      (c: SymbolCandidate) => !this.index.parsedFiles.get(c.file)?.isTestFile,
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
    return (type.file && this.index.baseTypes.get(`${type.file}::${type.name}`)) || this.index.baseTypes.get(type.name) || [];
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
      if (declaredIn) type = this.evaluate(this.index.parsedFiles.get(declaredIn.file)!.types![declaredIn.name], { file: declaredIn.file }, depth + 1);
    }
    for (const field of fields) {
      if (!type) return type;
      type = this.fieldType(type, field, depth + 1);
    }
    return type;
  }

  private moduleVariableFile(name: string, filePath: string): { file: string; name: string } | undefined {
    const files = this.index.moduleVariables.get(name) ?? [];
    if (files.includes(filePath)) return { file: filePath, name };
    if (languageFamily(filePath) === ".go") {
      const inPackage = files.find((file) => path.dirname(file) === path.dirname(filePath));
      return inPackage ? { file: inPackage, name } : undefined;
    }
    const source = this.index.importMaps.get(filePath)?.get(name);
    if (!source) return undefined;
    const declared = this.index.moduleVariables.get(source.exportName) ?? [];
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
      const external = this.index.externalNames.get(site.file)?.has(parts[0]) || (parts.length > 1 && languageFamily(site.file) === "js" && JS_GLOBALS.has(parts[0]));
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
    if (this.index.externalNames.get(filePath)?.has(parts[0])) return null;
    const family = languageFamily(filePath);
    const source = this.index.importMaps.get(filePath)?.get(parts[0]);
    const declared = this.named(parts.length === 1 && source ? source.exportName : name, family)
      .filter((c) => ["class", "interface", "type", "enum"].includes(c.type));
    if (declared.length === 0) return null;
    const imported = this.index.importedFiles.get(filePath);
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
    const declared = (this.index.symbolsByName.get(type.name) ?? []).find((c) => ["class", "interface", "type"].includes(c.type) && (!type.file || c.file === type.file));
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
}
