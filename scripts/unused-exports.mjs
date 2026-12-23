/**
 * Find exports that nothing needs, so that code does not outlive its last use.
 *
 * An export is needed when another source file uses it. A test counts only for
 * what its own module uses as well: that is exported to be tested, while
 * anything else would live on for its test alone. A type may also be exported
 * just to go with the function that takes it. What exists for tests on purpose,
 * such as resetting state that a process keeps, says `@testonly`.
 *
 * Lists what it finds and exits with 1 if there is anything.
 */
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { config } = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile);
const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
const files = [
  ...ts.sys.readDirectory(resolve(root, 'src'), ['.ts', '.tsx'], ['**/*.d.ts']),
  resolve(root, 'vitest.setup.ts'),
];
const program = ts.createProgram(files, { ...options, noEmit: true });
const checker = program.getTypeChecker();
const isTest = file => /\/__tests__\/|\.test\.tsx?$|\/vitest\.setup\.ts$/.test(file);

/** The files that name a symbol or import a module, its own included. */
const users = new Map();
function use(symbol, file) {
  if (!symbol) return;
  if (!users.has(symbol)) users.set(symbol, new Set());
  users.get(symbol).add(file);
  // Through a module that passes it on, that one is used too.
  if (symbol.flags & ts.SymbolFlags.Alias) use(checker.getImmediateAliasedSymbol(symbol), file);
}

function symbolOf(node) {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return checker.getShorthandAssignmentValueSymbol(parent);
  // `const { name } = await import(...)`
  if (ts.isBindingElement(parent) && node === (parent.propertyName ?? parent.name)) {
    return checker.getTypeAtLocation(parent.parent).getProperty(node.text);
  }
  return checker.getSymbolAtLocation(node);
}

const isDeclaration = node => ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
  || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node);
/** Where a name is given or passed on rather than used. */
const isOwnName = node => ts.isExportSpecifier(node.parent) || (node.parent.name === node && isDeclaration(node.parent));

function visit(node, file) {
  if (ts.isIdentifier(node) ? !isOwnName(node) : ts.isStringLiteral(node)) use(symbolOf(node), file);
  ts.forEachChild(node, child => visit(child, file));
}

const sources = files.map(file => program.getSourceFile(file));
for (const source of sources) visit(source, source.fileName);

function isNeeded(symbol, source) {
  const files = [...users.get(symbol) ?? []];
  const others = files.filter(file => file !== source.fileName);
  if (others.some(file => !isTest(file))) return true;
  if (others.length > 0 && symbol.getJsDocTags().some(({ name }) => name === 'testonly')) return true;
  const isType = !(symbol.flags & (ts.SymbolFlags.Value | ts.SymbolFlags.Alias));
  return files.length > others.length && (isType || others.length > 0);
}

const unused = [];
for (const source of sources) {
  const module = !isTest(source.fileName) && checker.getSymbolAtLocation(source);
  if (!module) continue;
  const place = relative(root, source.fileName);
  if (source.statements.some(ts.isExportDeclaration) && !users.has(module)) unused.push(`${place}  (nothing imports it)`);
  for (const symbol of checker.getExportsOfModule(module)) {
    const declaration = symbol.declarations?.[0];
    // What `export *` passes on is reported where it is made.
    if (declaration?.getSourceFile() !== source || isNeeded(symbol, source)) continue;
    const { line } = source.getLineAndCharacterOfPosition(declaration.getStart());
    unused.push(`${place}:${line + 1}  ${symbol.name}${users.has(symbol) ? '' : '  (no use at all)'}`);
  }
}

if (unused.length) {
  console.error(`${unused.join('\n')}\n\n${unused.length} exports that nothing needs. Remove the code, or the word export where only its own module uses it.`);
  process.exitCode = 1;
}
