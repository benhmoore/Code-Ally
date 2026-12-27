// @ts-check
// Run the bundled compiler off the UI thread. Never load project executables,
// emit artifacts, or put temporary files in a watched source tree.
import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import ts from 'typescript';

/** @typedef {import('./types.js').CheckIssue} CheckIssue */

/** @type {{filePath: string, content: string, previousContent?: string, useProjectConfig: boolean, dependentsBudgetMs: number}} */
const { filePath, content, previousContent, useProjectConfig, dependentsBudgetMs } = workerData;
const start = performance.now();
const directory = path.dirname(filePath);
const config = useProjectConfig && ts.findConfigFile(directory, ts.sys.fileExists);
const cwd = config ? path.dirname(config) : directory;
const diagnosticText = /** @param {ts.Diagnostic} d */ d =>
  'TS' + d.code + ': ' + ts.flattenDiagnosticMessageText(d.messageText, ' ');

const project = config ? ts.getParsedCommandLineOfConfigFile(config, {}, {
  ...ts.sys,
  getCurrentDirectory: () => cwd,
  onUnRecoverableConfigFileDiagnostic(d) { throw new Error(diagnosticText(d)); },
}) : undefined;
// An in-memory new file may be the first input in the project.
const configError = project?.errors.find(d => d.code !== 18003);
if (configError) throw new Error(diagnosticText(configError));
/** @type {ts.CompilerOptions} */
const options = {
  ...(project?.options ?? {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    jsx: ts.JsxEmit.Preserve, skipLibCheck: true,
  }),
  noEmit: true, noCheck: false,
};

// The version of the edited file that programs are currently built from. Every
// other file is parsed once and shared, which makes the later programs cheap.
let version = content;
// A baseline-only invocation starts in the old snapshot. During importer
// checks switch all edited sources together, never just the current target.
/** @type {Map<string,string>} */
const originals = workerData.originals ?? new Map();
let baseline = previousContent === undefined;
const { host, isTarget } = createHost();

function createHost() {
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => cwd;
  const { readFile, fileExists, getSourceFile, getCanonicalFileName } = host;
  const canonical = getCanonicalFileName(filePath);
  const isTarget = /** @param {string} name */ name => getCanonicalFileName(path.resolve(cwd, name)) === canonical;
  /** @type {Map<string, ts.SourceFile | undefined>} */
  const parsed = new Map();
  const overlay = new Map([...originals].map(([name, text]) => [getCanonicalFileName(name), text]));
  const key = /** @param {string} name */ name => getCanonicalFileName(path.resolve(cwd, name));
  host.readFile = name => isTarget(name) ? version : (baseline ? overlay.get(key(name)) : undefined) ?? readFile(name);
  host.fileExists = name => isTarget(name) || fileExists(name);
  host.getSourceFile = (name, languageVersion, onError) => {
    if (isTarget(name) || overlay.has(key(name))) return getSourceFile(name, languageVersion, onError);
    if (!parsed.has(name)) parsed.set(name, getSourceFile(name, languageVersion, onError));
    return parsed.get(name);
  };
  return { host, isTarget };
}

/** @param {string} text @param {ts.Program} [oldProgram] @param {ts.CompilerOptions} [overrides] */
function createProgram(text, oldProgram, overrides) {
  version = text;
  baseline = previousContent === undefined || text === previousContent;
  return ts.createProgram({
    rootNames: [filePath, ...(project?.fileNames ?? []).filter(name => !isTarget(name))],
    projectReferences: project?.projectReferences,
    options: { ...options, ...overrides }, host, oldProgram,
  });
}

/** @param {ts.Program} program @param {ts.SourceFile} source @returns {CheckIssue[]} */
function errorsIn(program, source) {
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
    .filter(d => d.category === ts.DiagnosticCategory.Error)
    .map(d => {
      const position = source.getLineAndCharacterOfPosition(d.start ?? 0);
      return { line: position.line + 1, column: position.character + 1,
        code: 'TS' + d.code, message: diagnosticText(d), severity: 'error' };
    });
}

/**
 * The module's public surface as its declaration file, or undefined when it
 * cannot be generated. Nothing is written: the output stays in memory.
 * @param {string} text @param {ts.Program} oldProgram
 */
function publicSurface(text, oldProgram) {
  const program = createProgram(text, oldProgram, {
    noEmit: false, noEmitOnError: false, declaration: true, emitDeclarationOnly: true,
    declarationMap: false, composite: false, incremental: false, tsBuildInfoFile: undefined,
  });
  /** @type {string | undefined} */
  let surface;
  const { diagnostics } = program.emit(program.getSourceFile(filePath), (_name, output) => { surface = output; }, undefined, true);
  return diagnostics.length ? undefined : surface;
}

/**
 * Project files importing `target`, directly or through files that re-export it.
 * @param {ts.Program} program @param {ts.SourceFile} target
 */
function importersOf(program, target) {
  const checker = program.getTypeChecker();
  /** @type {Map<ts.SourceFile, {from: ts.SourceFile, reExports: boolean}[]>} */
  const importers = new Map();
  for (const from of program.getSourceFiles()) {
    if (from.isDeclarationFile || program.isSourceFileFromExternalLibrary(from)) continue;
    /** @param {ts.Node} specifier @param {boolean} reExports */
    const record = (specifier, reExports) => {
      const imported = checker.getSymbolAtLocation(specifier)?.declarations?.find(ts.isSourceFile);
      if (imported) importers.set(imported, [...(importers.get(imported) ?? []), { from, reExports }]);
    };
    /** @param {ts.Node} node */
    const visit = node => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
        return record(node.moduleSpecifier, ts.isExportDeclaration(node));
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0])
        record(node.arguments[0], false);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
        record(node.argument.literal, false);
      ts.forEachChild(node, visit);
    };
    visit(from);
  }
  /** @type {Set<ts.SourceFile>} */
  const found = new Set();
  const queue = [target];
  for (let next = queue.pop(); next; next = queue.pop())
    for (const { from, reExports } of importers.get(next) ?? []) {
      if (from === target || found.has(from)) continue;
      found.add(from);
      if (reExports) queue.push(from);
    }
  return [...found];
}

/**
 * Errors this edit caused in importers. Errors they already had do not count.
 * @param {ts.Program} program @param {string} previous
 * @returns {{dependentErrors: CheckIssue[], covers: string}}
 */
function checkDependents(program, previous) {
  const surface = publicSurface(content, program);
  if (!originals.size && surface !== undefined && surface === publicSurface(previous, program))
    return { dependentErrors: [], covers: 'types in this file; its exported API did not change' };

  // Imports resolve against the old version, which still has what was removed.
  const before = createProgram(previous, program);
  const target = before.getSourceFile(filePath);
  const importers = target ? importersOf(before, target) : [];
  /** @type {CheckIssue[]} */
  const dependentErrors = [];
  let checked = 0;
  for (const importer of importers) {
    if (performance.now() - start > dependentsBudgetMs) break;
    checked++;
    const current = program.getSourceFile(importer.fileName);
    const errors = current ? errorsIn(program, current) : [];
    if (!current || !errors.length) continue;
    const existing = errorsIn(before, importer).map(error => error.message);
    for (const error of errors) {
      const known = existing.indexOf(error.message);
      if (known >= 0) existing.splice(known, 1);
      else dependentErrors.push({ ...error, file: path.resolve(cwd, current.fileName) });
    }
  }
  const scope = path.basename(config || '');
  const covers = importers.length
    ? 'types in this file and in ' + checked + ' of ' + importers.length + ' files importing it within ' + scope
    : 'types in this file; nothing within ' + scope + ' imports it';
  return { dependentErrors, covers };
}

function check() {
  const program = createProgram(content);
  const source = program.getSourceFile(filePath);
  if (!source || source.text !== content) throw new Error('Could not check the requested source snapshot.');
  const problem = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
    .find(d => d.category === ts.DiagnosticCategory.Error);
  if (problem) throw new Error(diagnosticText(problem));
  const errors = errorsIn(program, source);
  const own = { errors, dependentErrors: [], covers: 'types in this file only' };
  if (previousContent === undefined || previousContent === content || !config) return own;
  // A file that does not parse breaks every importer; its own errors say why.
  if (program.getSyntacticDiagnostics(source).length) return own;
  try {
    return { errors, ...checkDependents(program, previousContent) };
  } catch {
    // The file's own result stands even if the wider comparison cannot run.
    return own;
  }
}
parentPort?.postMessage(check());
