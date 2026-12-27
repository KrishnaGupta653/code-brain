/**
 * Types that are written in the source: parameters, variables, fields and return types.
 * They are kept as short expressions and only resolved once every file is known.
 *
 *   Foo, pkg.Foo   a named type
 *   ()a.b          whatever calling a.b returns
 *   @a.b           the same type as the value a.b
 *   X~p            the type of field p on X, where X is any of the above
 *   ''             known, but not a type a project can define (numbers, arrays, unions)
 *   ?              declared here, type unknown
 */
import ts from 'typescript';
import Parser from 'tree-sitter';
import { ParsedFile, ParsedSymbol } from '../types/models.js';

export type TypeHints = Record<string, string>;

const WRAPPERS = new Set(['Option', 'Optional', 'Box', 'Rc', 'Arc', 'Promise', 'Awaited', 'Readonly', 'Partial', 'Required', 'Awaitable', 'Final', 'ClassVar', 'Annotated']);
const UNTYPED = new Set(['any', 'unknown', 'object', 'Any', 'interface', 'dynamic', 'var', 'let', 'auto', 'typing.Any']);

/** Reduces a written type to the one name that decides which methods it has. */
export function typeName(text: string | undefined): string {
  let type = (text ?? '').trim().replace(/^["']|["']$/g, '').replace(/^:\s*/, '');
  type = type.replace(/^(?:[&*\s]|mut\s|dyn\s|impl\s|const\s|readonly\s|'\w+\s)+/, '').replace(/::/g, '.').replace(/[?&*\s]+$/, '');
  if (!type) return '?';
  if (/^(\[|\(|\{|map\[|chan |func\b)|\[\]$|=>/.test(type)) return '';
  if (type.includes('|')) {
    const parts = type.split('|').map((part) => part.trim()).filter((part) => part && !['null', 'undefined', 'None'].includes(part));
    return parts.length === 1 ? typeName(parts[0]) : '';
  }
  const generic = type.match(/^([\w$.]+)\s*[<[]([\s\S]*)[>\]]$/);
  if (generic) return WRAPPERS.has(generic[1].split('.').pop()!) ? typeName(firstArgument(generic[2])) : generic[1];
  if (UNTYPED.has(type) || type === 'interface{}') return '?';
  return /^[\w$.]+$/.test(type) ? type : '';
}

/** Go functions return several values; this is the type of one of them. */
export function returnedType(text: string | undefined, index: number): string {
  const type = (text ?? '').trim();
  if (!type || type === 'unknown') return '?';
  if (!type.startsWith('(')) return index === 0 ? typeName(type) : '?';
  return typeName(splitTopLevel(type.slice(1, -1))[index]);
}

function firstArgument(text: string): string {
  return splitTopLevel(text)[0] ?? '';
}

function splitTopLevel(text: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if ('<([{'.includes(char)) depth++;
    if ('>)]}'.includes(char)) depth--;
    if (char === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim());
}

/** Two different types under one name (separate inner scopes) means neither can be trusted. */
function record(hints: TypeHints, name: string, type: string): void {
  hints[name] = Object.prototype.hasOwnProperty.call(hints, name) && hints[name] !== type ? '?' : type;
}

const isChain = (text: string) => /^[\w$]+(\.[\w$]+)*$/.test(text);

// ---------------------------------------------------------------- TypeScript

export function addTypeScriptHints(file: ParsedFile, source: ts.SourceFile): void {
  const symbols = new Map<string, ParsedSymbol>();
  for (const symbol of file.symbols) symbols.set(`${symbol.owner ?? ''}.${symbol.name}@${symbol.location.startLine}`, symbol);
  const find = (name: string, node: ts.Node, owner = '') =>
    symbols.get(`${owner}.${name}@${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);

  const typeOf = (node: ts.TypeNode | undefined) => typeName(node?.getText(source));
  const valueOf = (node: ts.Expression | undefined): string => {
    if (!node) return '?';
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return valueOf(node.expression);
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return typeOf(node.type);
    const chain = (target: ts.Expression) => target.getText(source).replace(/[?!](?=\.)|!$/g, '');
    if (ts.isNewExpression(node)) return isChain(chain(node.expression)) ? chain(node.expression) : '?';
    if (ts.isCallExpression(node)) return isChain(chain(node.expression)) ? `()${chain(node.expression)}` : '?';
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) return isChain(chain(node)) ? `@${chain(node)}` : '?';
    if (ts.isLiteralExpression(node) || ts.isTemplateExpression(node) || ts.isArrayLiteralExpression(node)) return '';
    return '?';
  };
  const members = (nodes: ts.NodeArray<ts.TypeElement>): TypeHints => {
    const hints: TypeHints = {};
    for (const node of nodes) if (ts.isPropertySignature(node) && node.type) record(hints, node.name.getText(source), typeOf(node.type));
    return hints;
  };
  const bind = (hints: TypeHints, name: ts.BindingName, type: string, literal?: TypeHints): void => {
    if (ts.isIdentifier(name)) return record(hints, name.text, type);
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const property = (element.propertyName ?? element.name).getText(source);
      const known = ts.isObjectBindingPattern(name) && !element.dotDotDotToken && /^[\w$]+$/.test(property);
      bind(hints, element.name, !known ? '?' : literal ? literal[property] ?? '?' : type && type !== '?' ? `${type}~${property}` : '?');
    }
  };
  const parameters = (hints: TypeHints, node: ts.SignatureDeclaration) => {
    for (const parameter of node.parameters) {
      const literal = parameter.type && ts.isTypeLiteralNode(parameter.type) ? members(parameter.type.members) : undefined;
      bind(hints, parameter.name, parameter.type ? typeOf(parameter.type) : valueOf(parameter.initializer), literal);
    }
  };
  /** Everything declared inside a function, including nested functions. */
  const locals = (node: ts.Node): TypeHints => {
    const hints: TypeHints = {};
    const visit = (child: ts.Node): void => {
      if (ts.isFunctionLike(child)) parameters(hints, child);
      if (ts.isFunctionDeclaration(child) && child.name && child !== node) record(hints, child.name.text, '?');
      if (ts.isVariableDeclaration(child) && child !== node) {
        // `const { run } = await import('./run')` binds real project functions, not local values.
        const lazy = child.initializer && ts.isAwaitExpression(child.initializer) && ts.isCallExpression(child.initializer.expression)
          && child.initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword;
        if (!lazy) bind(hints, child.name, child.type ? typeOf(child.type) : valueOf(child.initializer));
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return hints;
  };

  const classHints = (node: ts.ClassDeclaration): TypeHints => {
    const hints: TypeHints = {};
    for (const member of node.members) {
      const name = member.name?.getText(source);
      if (ts.isPropertyDeclaration(member) && name) record(hints, name, member.type ? typeOf(member.type) : valueOf(member.initializer));
      if (ts.isGetAccessorDeclaration(member) && name && member.type) record(hints, name, typeOf(member.type));
      if (ts.isConstructorDeclaration(member)) {
        for (const parameter of member.parameters) {
          if (ts.isParameterPropertyDeclaration(parameter, member)) record(hints, parameter.name.getText(source), typeOf(parameter.type));
        }
      }
    }
    return hints;
  };

  file.types = {};
  const visitStatements = (statements: ts.NodeArray<ts.Statement>, namespace: string): void => {
    for (const node of statements) {
      if (ts.isFunctionDeclaration(node) && node.name) {
        const symbol = find(node.name.text, node, namespace);
        if (symbol) symbol.types = locals(node);
      } else if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) {
          const symbol = ts.isIdentifier(declaration.name) ? find(declaration.name.text, declaration, namespace) : undefined;
          if (symbol?.type === 'function') symbol.types = locals(declaration);
          else if (!namespace) bind(file.types!, declaration.name, declaration.type ? typeOf(declaration.type) : valueOf(declaration.initializer));
        }
      } else if (ts.isClassDeclaration(node) && node.name) {
        const symbol = find(node.name.text, node);
        if (symbol) {
          symbol.fields = classHints(node);
          const constructor = node.members.find(ts.isConstructorDeclaration);
          symbol.types = constructor ? locals(constructor) : {};
        }
        for (const member of node.members) {
          if (!member.name || !(ts.isMethodDeclaration(member) || ts.isAccessor(member))) continue;
          const method = find(ts.isStringLiteralLike(member.name) ? member.name.text : member.name.getText(source), member, node.name.text);
          if (method) method.types = locals(member);
        }
      } else if (ts.isInterfaceDeclaration(node)) {
        const symbol = find(node.name.text, node);
        if (symbol) symbol.fields = members(node.members);
      } else if (ts.isTypeAliasDeclaration(node)) {
        const symbol = find(node.name.text, node);
        if (symbol) symbol.fields = ts.isTypeLiteralNode(node.type) ? members(node.type.members) : { '=': typeOf(node.type) };
      } else if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
        visitStatements(node.body.statements, node.name.text);
      }
    }
  };
  visitStatements(source.statements, '');
}

// --------------------------------------------------------------- tree-sitter

type Node = Parser.SyntaxNode;
interface Hint { name: string; type: string; node: Node; field?: boolean }

const HINT_NODES: Record<string, string[]> = {
  go: ['parameter_declaration', 'var_spec', 'short_var_declaration', 'field_declaration'],
  python: ['typed_parameter', 'typed_default_parameter', 'assignment', 'identifier_parameter'],
  java: ['formal_parameter', 'local_variable_declaration', 'field_declaration'],
  rust: ['parameter', 'let_declaration', 'field_declaration'],
  csharp: ['parameter', 'variable_declaration', 'property_declaration'],
};

/** Declarations found in the tree. The caller attaches each to the function or type around it. */
export function treeHints(language: string, root: Node): Hint[] {
  const nodeTypes = HINT_NODES[language];
  return nodeTypes ? root.descendantsOfType(nodeTypes).flatMap((node) => hintsFrom(language, node)) : [];
}

function hintsFrom(language: string, node: Node): Hint[] {
  const field = (name: string) => node.childForFieldName(name);
  const written = () => typeName(field('type')?.text);
  const isField = node.type === 'field_declaration' || node.type === 'property_declaration';

  if (language === 'go') {
    if (node.type === 'short_var_declaration') {
      const right = field('right')?.namedChildren ?? [];
      return (field('left')?.namedChildren ?? []).map((name, index) => ({
        node, name: name.text,
        type: right.length > 1 ? valueType(right[index]) : index === 0 ? valueType(right[0]) : /^\(\)/.test(valueType(right[0])) ? `${valueType(right[0])}#${index}` : '?',
      }));
    }
    const names = node.namedChildren.filter((child) => ['identifier', 'field_identifier'].includes(child.type) && child.id !== field('type')?.id);
    const type = field('type') ? written() : valueType(field('value')?.namedChildren[0]);
    // An embedded struct is a field named after its type.
    if (isField && names.length === 0) return [{ node, name: `<${type.split('.').pop()}`, type, field: true }];
    return names.map((name) => ({ node, name: name.text, type, field: isField }));
  }

  if (language === 'python') {
    if (node.type !== 'assignment') {
      const name = field('name') ?? node.namedChildren[0];
      return name ? [{ node, name: name.text, type: written() }] : [];
    }
    const left = field('left');
    // `self.server = None` only reserves the name; a later assignment gives the type.
    if (!field('type') && field('right')?.type === 'none') return [];
    const type = field('type') ? written() : valueType(field('right') ?? undefined);
    if (left?.type === 'identifier') return [{ node, name: left.text, type, field: node.parent?.parent?.parent?.type === 'class_definition' }];
    const attribute = left?.text.match(/^self\.(\w+)$/)?.[1];
    return attribute ? [{ node, name: attribute, type, field: true }] : [];
  }

  if (language === 'rust') {
    const name = field('pattern') ?? field('name');
    return name && /^\w+$/.test(name.text) ? [{ node, name: name.text, type: field('type') ? written() : valueType(field('value') ?? undefined), field: isField }] : [];
  }

  // Java and C#: the type may be `var`, in which case the value decides.
  const named = field('name');
  if (named) return [{ node, name: named.text, type: written(), field: isField }];
  return node.descendantsOfType('variable_declarator').filter((declarator) => declarator.parent?.id === node.id).map((declarator) => {
    const value = declarator.childForFieldName('value') ?? declarator.namedChildren[1];
    return {
      node, name: (declarator.childForFieldName('name') ?? declarator.namedChildren[0])?.text ?? '',
      type: written() === '?' ? valueType(value) : written(),
      field: isField || node.parent?.type === 'field_declaration',
    };
  });
}

function valueType(value: Node | undefined): string {
  if (!value) return '?';
  switch (value.type) {
    case 'unary_expression': case 'reference_expression': case 'await': case 'await_expression': case 'try_expression': case 'parenthesized_expression':
      return valueType(value.namedChildren[value.namedChildCount - 1]);
    case 'composite_literal': case 'object_creation_expression': case 'type_assertion_expression':
      return typeName(value.childForFieldName('type')?.text);
    case 'struct_expression':
      return typeName(value.childForFieldName('name')?.text);
    case 'call': case 'call_expression': case 'invocation_expression': {
      const callee = value.childForFieldName('function');
      const name = callee?.text.replace(/::/g, '.') ?? '';
      if (name === 'new') return typeName(value.childForFieldName('arguments')?.namedChildren[0]?.text);
      return name === 'make' ? '' : isChain(name) ? `()${selfAsThis(name)}` : '?';
    }
    case 'method_invocation': {
      const name = [value.childForFieldName('object')?.text, value.childForFieldName('name')?.text].filter(Boolean).join('.');
      return isChain(name) ? `()${name}` : '?';
    }
    case 'identifier': case 'attribute': case 'selector_expression': case 'field_expression': case 'field_access': case 'member_access_expression':
      return isChain(value.text) ? `@${selfAsThis(value.text)}` : '?';
    default:
      return /literal|string|integer|float|true|false|^list|^dict|^tuple|^set|comprehension/.test(value.type) ? '' : '?';
  }
}

const selfAsThis = (chain: string) => chain.replace(/^(self|cls|Self)(?=\.)/, 'this');
