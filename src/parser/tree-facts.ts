/**
 * Facts every tree-sitter language can provide the same way: calls, the type that owns
 * a method, inheritance, and imports. Language parsers extract their own symbols and
 * then pass them through `addTreeFacts`.
 */
import Parser from 'tree-sitter';
import { treeHints } from './type-hints.js';
import { ParsedCall, ParsedFile, ParsedImport, ParsedImportBinding, ParsedSymbol, SourceSpan } from '../types/models.js';

type Node = Parser.SyntaxNode;

/** tree-sitter rejects strings over 32 KB unless it is given a large enough buffer. */
export function parseSource(parser: Parser, content: string): Parser.Tree {
  return parser.parse(content, undefined, { bufferSize: Math.max(32 * 1024, content.length * 2 + 1) });
}

const CALL_TYPES = [
  'call', // Python, Ruby, Elixir
  'call_expression', // Go, Rust, C, C++, Kotlin, Scala, Swift
  'method_invocation', // Java
  'invocation_expression', // C#
  'object_creation_expression', // Java, C#, PHP
  'instance_expression', // Scala `new X`
  'new_expression', // C++
  'function_call_expression', 'member_call_expression', 'nullsafe_member_call_expression', 'scoped_call_expression', // PHP
  'apply', // Haskell
];

// Parsed as calls, but they are declarations or keywords.
const NOT_CALLS = new Set([
  'def', 'defp', 'defmodule', 'defmacro', 'defstruct', 'defimpl', 'defprotocol', 'alias', 'import', 'use', 'require', 'if', 'unless', 'case', 'cond', 'with', 'for',
  'super', // Python's super() only finds the parent; the method called on it is the real call
  'require_relative', 'include', 'extend', 'attr_accessor', 'attr_reader', 'attr_writer', 'private', 'public', 'protected',
]);

const SELF = /^(\$?this|self|Self|cls|static|@self)$/;

export function addTreeFacts(file: ParsedFile, root: Node): ParsedFile {
  const symbols = file.symbols;
  addOwners(file, root);
  addInheritance(file, root);

  const calls = extractCalls(root, file.path);
  if (file.language === 'go') useThisForGoReceivers(file, calls);
  if (file.language === 'ruby') calls.push(...rubyBareCalls(root, file));
  const callers = symbols.filter((symbol) => ['function', 'method', 'class'].includes(symbol.type));
  const topLevel: ParsedCall[] = [];
  for (const [call, symbol] of matchEnclosing(calls, callers)) {
    // A recursive-descent grammar can report the declaration itself; skip exact self spans.
    (symbol ? (symbol.calls ??= []) : topLevel).push(call);
  }
  file.calls = topLevel;
  addTypeHints(file, root);

  file.imports = extractImports(file.language, root, file.path) ?? file.imports;
  return file;
}

/** Ruby calls its own methods without parentheses, which parses as a plain identifier. */
function rubyBareCalls(root: Node, file: ParsedFile): ParsedCall[] {
  const methods = new Set(file.symbols.filter((symbol) => symbol.type === 'method').map((symbol) => symbol.name));
  const assigned = new Set(root.descendantsOfType('assignment').map((node) => node.childForFieldName('left')?.text));
  return root.descendantsOfType('identifier')
    .filter((node) => methods.has(node.text) && !assigned.has(node.text) && !['method', 'singleton_method', 'call', 'method_parameters'].includes(node.parent?.type ?? ''))
    .map((node) => ({ name: node.text, fullName: `this.${node.text}`, location: span(node, file.path) }));
}

/** Go names its receiver freely: in `func (s *Server) Serve()`, `s.close()` is a call on itself. */
function useThisForGoReceivers(file: ParsedFile, calls: ParsedCall[]): void {
  const methods = file.symbols.filter((symbol) => symbol.type === 'method');
  for (const [call, method] of matchEnclosing(calls, methods)) {
    const receiver = method?.location.text?.match(/^func\s*\(\s*(\w+)\s/)?.[1];
    if (receiver && call.fullName === `${receiver}.${call.name}`) call.fullName = `this.${call.name}`;
  }
}

/** Pairs each item with the innermost symbol around it. Linear after sorting. */
function matchEnclosing<T extends { location: SourceSpan }>(
  items: T[],
  symbols: ParsedSymbol[],
): Array<[T, ParsedSymbol | undefined]> {
  const before = (a: SourceSpan, b: SourceSpan) => a.startLine - b.startLine || a.startCol - b.startCol;
  const contains = (outer: SourceSpan, inner: SourceSpan) =>
    before(outer, inner) <= 0 &&
    (outer.endLine > inner.endLine || (outer.endLine === inner.endLine && outer.endCol >= inner.endCol));
  const ordered = [...symbols].sort((a, b) =>
    before(a.location, b.location) || b.location.endLine - a.location.endLine || b.location.endCol - a.location.endCol);
  const stack: ParsedSymbol[] = [];
  let next = 0;
  return [...items].sort((a, b) => before(a.location, b.location)).map((item) => {
    while (next < ordered.length && before(ordered[next].location, item.location) <= 0) {
      const symbol = ordered[next++];
      while (stack.length && !contains(stack[stack.length - 1].location, symbol.location)) stack.pop();
      stack.push(symbol);
    }
    while (stack.length && !contains(stack[stack.length - 1].location, item.location)) stack.pop();
    for (let i = stack.length - 1; i >= 0; i--) {
      if ((stack[i] as unknown) !== item) return [item, stack[i]];
    }
    return [item, undefined];
  });
}

function addTypeHints(file: ParsedFile, root: Node): void {
  const hints = treeHints(file.language, root).map((hint) => ({ ...hint, location: span(hint.node, file.path) }));
  const functions = file.symbols.filter((symbol) => ['function', 'method'].includes(symbol.type));
  const types = file.symbols.filter((symbol) => ['class', 'interface', 'type'].includes(symbol.type));
  const add = (target: Record<string, string>, name: string, type: string) => {
    target[name] = Object.prototype.hasOwnProperty.call(target, name) && target[name] !== type ? '?' : type;
  };
  file.types = {};
  for (const [hint, symbol] of matchEnclosing(hints.filter((item) => !item.field), functions)) {
    add(symbol ? (symbol.types ??= {}) : file.types, hint.name, hint.type);
  }
  const fields = hints.filter((item) => item.field);
  const enclosing = new Map(matchEnclosing(fields, functions));
  for (const [hint, symbol] of matchEnclosing(fields, types)) {
    if (!symbol) continue;
    // `self.store = store` has whatever type the parameter was given.
    const parameter = hint.type.match(/^@(\w+)$/)?.[1];
    const type = (parameter && enclosing.get(hint)?.types?.[parameter]) || hint.type;
    if (hint.name.startsWith('<')) (symbol.embeds ??= []).push(type);
    add((symbol.fields ??= {}), hint.name.replace('<', ''), type);
  }
}

function addOwners(file: ParsedFile, root: Node): void {
  const orphans = file.symbols.filter((symbol) => ['function', 'method'].includes(symbol.type) && !symbol.owner);
  if (orphans.length === 0) return;

  if (file.language === 'go') {
    for (const symbol of orphans) {
      symbol.owner = symbol.location.text?.match(/^func\s*\(\s*(?:\w+\s+)?\*?\s*(\w+)/)?.[1];
    }
    return;
  }

  if (file.language === 'rust') {
    const impls = root.descendantsOfType(['impl_item', 'trait_item']).map((node) => ({
      name: (node.childForFieldName('type') ?? node.childForFieldName('name'))?.text.replace(/<[\s\S]*$/, '').split('::').pop() ?? '',
      type: 'class', isExported: false, location: span(node, file.path),
    }) as ParsedSymbol);
    for (const [symbol, impl] of matchEnclosing(orphans, impls)) symbol.owner = impl?.name;
    return;
  }

  const containers = file.symbols.filter((symbol) => ['class', 'interface', 'enum', 'type'].includes(symbol.type));
  const functions = file.symbols.filter((symbol) => ['function', 'method'].includes(symbol.type));
  for (const [symbol, enclosing] of matchEnclosing(orphans, [...containers, ...functions])) {
    if (enclosing && containers.includes(enclosing)) {
      symbol.owner = enclosing.name;
      symbol.type = 'method';
    } else if (file.language === 'cpp') {
      // Out-of-class definition: void Widget::draw() { ... }
      const owner = symbol.location.text?.split('{')[0].match(new RegExp(`(\\w+)::~?${escapeRegExp(symbol.name)}\\s*\\(`))?.[1];
      if (owner) {
        symbol.owner = owner;
        symbol.type = 'method';
      }
    }
  }
}

const BASE_TYPES = [
  'superclass', 'super_interfaces', 'extends_interfaces', // Java, Ruby
  'base_list', // C#
  'base_clause', 'class_interface_clause', // PHP
  'extends_clause', // Scala
  'base_class_clause', // C++
  'delegation_specifier', // Kotlin
];

function addInheritance(file: ParsedFile, root: Node): void {
  const classes = new Map(
    file.symbols.filter((symbol) => symbol.type === 'class').map((symbol) => [`${symbol.location.startLine}:${symbol.name}`, symbol]),
  );
  if (classes.size === 0) return;
  const nodes = root.descendantsOfType([
    'class_definition', 'class_declaration', 'class', 'class_specifier', 'struct_specifier', 'object_definition', 'object_declaration',
  ]);
  for (const node of nodes) {
    const name = node.childForFieldName('name') ?? node.namedChildren.find((child) => child.type === 'type_identifier');
    const symbol = name && classes.get(`${node.startPosition.row + 1}:${name.text}`);
    if (!symbol || symbol.extendsName) continue;

    const clauses = file.language === 'python'
      ? [node.childForFieldName('superclasses')]
      : node.namedChildren.filter((child) => BASE_TYPES.includes(child.type));
    const bases = clauses.flatMap((clause) => clause ? clause.text
      .replace(/\w+\s*=\s*[^,)]+/g, '') // Python keyword arguments such as metaclass=ABCMeta
      .replace(/<[^<>]*>|\[[^[\]]*\]/g, '') // type arguments
      .split(/[,\s():<&]+|\bwith\b/)
      .map((part) => part.split(/\.|::|\\/).pop()!)
      .filter((part) => /^[A-Z_]\w*$/.test(part)) : []);
    symbol.extendsName = bases[0];
    symbol.implements = bases.slice(1);
  }
}

function extractCalls(root: Node, filePath: string): ParsedCall[] {
  const calls: ParsedCall[] = [];
  for (const node of root.descendantsOfType(CALL_TYPES)) {
    if (node.type === 'apply' && node.parent?.type === 'apply' && node.parent.childForFieldName('function')?.id === node.id) continue;
    const callee = describeCallee(node);
    if (!callee || NOT_CALLS.has(callee.name)) continue;
    calls.push({ ...callee, location: { ...span(node, filePath), text: undefined } });
  }
  return calls;
}

function describeCallee(node: Node): { name: string; fullName: string } | null {
  const field = (name: string) => node.childForFieldName(name);
  let text: string | undefined;
  switch (node.type) {
    case 'method_invocation':
    case 'member_call_expression':
    case 'nullsafe_member_call_expression':
      text = [field('object')?.text, field('name')?.text].filter(Boolean).join('.');
      break;
    case 'scoped_call_expression':
      text = `${field('scope')?.text}.${field('name')?.text}`;
      break;
    case 'object_creation_expression':
    case 'instance_expression':
    case 'new_expression':
      text = (field('type') ?? node.namedChildren.find((child) => !/arguments|annotation/.test(child.type)))?.text;
      break;
    case 'call': {
      const method = field('method')?.text;
      const receiver = field('receiver')?.text;
      // Ruby's Foo.new constructs Foo
      text = method === 'new' && receiver ? receiver
        : method ? [receiver, method].filter(Boolean).join('.')
        : (field('function') ?? field('target'))?.text;
      break;
    }
    case 'apply': {
      let fn: Node | null = node;
      while (fn?.type === 'apply') fn = fn.childForFieldName('function');
      text = fn?.text;
      break;
    }
    default:
      text = (field('function') ?? node.namedChildren[0])?.text;
  }
  if (!text) return null;

  const normalized = text.trim().replace(/::<[\s\S]*?>|<[\w\s,.<>[\]?]*>$/g, '').replace(/\?\.|!\.|->|::|\\/g, '.');
  const name = normalized.match(/([A-Za-z_][\w]*[?!]?)$/)?.[1];
  if (!name) return null;
  const prefix = normalized.slice(0, -name.length).replace(/\.\s*$/, '').trim();
  if (!prefix) return { name, fullName: name };
  if (SELF.test(prefix)) return { name, fullName: `this.${name}` };
  if (/^(super|base|parent)(\(.*\))?$/.test(prefix)) return { name, fullName: `super.${name}` };
  // `self.store.save()` reads the same as `this.store.save()`.
  const receiver = prefix.replace(/[$@]/g, '').replace(/^(self|Self|cls)(?=\.)/, 'this');
  return { name, fullName: /^[$@\w.]+$/.test(prefix) ? `${receiver}.${name}` : `(…).${name}` };
}

/** Imports for languages whose own parser misses details; null keeps the parser's result. */
function extractImports(language: string, root: Node, filePath: string): ParsedImport[] | null {
  const make = (node: Node, module: string, bindings: ParsedImportBinding[] = []): ParsedImport =>
    ({ module, location: span(node, filePath), bindings });
  const named = (importedName: string, localName = importedName): ParsedImportBinding => ({ importedName, localName, kind: 'named' });
  const whole = (localName: string): ParsedImportBinding => ({ importedName: '*', localName, kind: 'namespace' });
  const last = (dotted: string) => dotted.split(/[./\\]|::/).pop()!;

  switch (language) {
    case 'python':
      return root.descendantsOfType(['import_statement', 'import_from_statement']).flatMap((node) => {
        const from = node.childForFieldName('module_name');
        const names = node.namedChildren.filter((child) => child.id !== from?.id && ['dotted_name', 'aliased_import'].includes(child.type))
          .map((child) => {
            const original = (child.childForFieldName('name') ?? child).text;
            return { original, local: child.childForFieldName('alias')?.text ?? original };
          });
        return from
          ? [make(node, from.text, names.map(({ original, local }) => named(original, local)))]
          : names.map(({ original, local }) => make(node, original, [whole(last(local))]));
      });
    case 'java':
      return root.descendantsOfType('import_declaration').map((node) => {
        const path = node.text.replace(/^import\s+|\s*;$/g, '');
        const isStatic = path.startsWith('static ');
        const segments = path.replace(/^static\s+/, '').split('.');
        const member = isStatic ? segments.pop()! : last(segments.join('.'));
        return make(node, segments.join('.'), member === '*' ? [] : [named(member)]);
      });
    case 'rust':
      return [
        ...root.descendantsOfType('use_declaration').flatMap((node) =>
          expandRustUse(node.childForFieldName('argument')?.text ?? '').map(({ path, local }) => make(node, path, [named(last(path), local)]))),
        ...root.descendantsOfType('mod_item').filter((node) => !node.childForFieldName('body'))
          .map((node) => make(node, `self::${node.childForFieldName('name')?.text}`)),
      ];
    case 'ruby':
      return root.descendantsOfType('call').flatMap((node) => {
        const method = node.childForFieldName('method')?.text;
        const path = node.childForFieldName('arguments')?.text.match(/^\(?\s*['"]([^'"#]+)['"]/)?.[1];
        if (!path || (method !== 'require' && method !== 'require_relative')) return [];
        return [make(node, method === 'require_relative' && !path.startsWith('.') ? `./${path}` : path)];
      });
    case 'php':
      return [
        ...root.descendantsOfType('namespace_use_clause').map((node) => {
          const [path, alias] = node.text.split(/\s+as\s+/i);
          return make(node, path, [named(last(path), alias ?? last(path))]);
        }),
        ...root.descendantsOfType(['require_expression', 'require_once_expression', 'include_expression', 'include_once_expression']).flatMap((node) => {
          const path = node.text.match(/['"]\/?([^'"$]+)['"]/)?.[1];
          return path ? [make(node, `./${path.replace(/^\.\//, '')}`)] : [];
        }),
      ];
    case 'kotlin':
      return root.descendantsOfType('import_header').map((node) => {
        const [path, alias] = node.text.replace(/^import\s+/, '').trim().split(/\s+as\s+/);
        return make(node, path, path.endsWith('*') ? [] : [named(last(path), alias ?? last(path))]);
      });
    case 'scala':
      return root.descendantsOfType('import_declaration').flatMap((node) => {
        const [, base, group] = node.text.replace(/^import\s+/, '').match(/^([\w.]+?)(?:\.\{([\s\S]*)\})?(?:\._|\.\*)?$/) ?? [];
        if (!base) return [];
        return group
          ? group.split(',').map((part) => part.trim().split(/\s*=>\s*|\s+as\s+/)[0]).filter(Boolean).map((name) => make(node, `${base}.${name}`, [named(name)]))
          : [make(node, base, [named(last(base))])];
      });
    default:
      return null;
  }
}

/** `a::{b, c::D as E}` → a::b, a::c::D (as E) */
function expandRustUse(text: string): Array<{ path: string; local: string }> {
  const trimmed = text.trim();
  const open = trimmed.indexOf('{');
  if (open < 0) {
    const [path, alias] = trimmed.split(/\s+as\s+/);
    const clean = path.replace(/::\*$/, '').replace(/::self$/, '');
    return clean ? [{ path: clean, local: alias ?? clean.split('::').pop()! }] : [];
  }
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of trimmed.slice(open + 1, trimmed.lastIndexOf('}'))) {
    if (char === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    depth += char === '{' ? 1 : char === '}' ? -1 : 0;
    current += char;
  }
  return [...parts, current].filter((part) => part.trim()).flatMap((part) => expandRustUse(trimmed.slice(0, open) + part.trim()));
}

function span(node: Node, filePath: string): SourceSpan {
  return {
    file: filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    startCol: node.startPosition.column + 1,
    endCol: node.endPosition.column + 1,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
