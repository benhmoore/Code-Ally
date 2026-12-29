// @ts-check
// Run the bundled compiler in a child process. Never load project executables,
// emit artifacts, or put temporary files in a watched source tree.
import { performance } from 'node:perf_hooks';
import { statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import ts from 'typescript';

/** @typedef {import('./types.js').CheckIssue} CheckIssue */
/** @typedef {{errors: CheckIssue[], dependentErrors: CheckIssue[], covers: string}} Report */
/** @typedef {{filePath: string, content: string, previousContent?: string, originals?: Map<string, string>, useProjectConfig: boolean, dependentsBudgetMs: number}} Request */
/** @typedef {{stamp: string, specifiers: string[], ambient: boolean, mayReExport: boolean}} Scan */

// Each importer loads whatever it imports, so a module used everywhere must
// not pull in the whole project. The report says how many were checked.
const MAX_IMPORTERS = 100;

// Kept between requests, because the files of one patch are checked in turn.
let cacheKey = '';
/** @type {Map<string, {stamp: string, source: ts.SourceFile | undefined}>} */
let parsed = new Map();
/** @type {Map<string, Scan>} */
let scans = new Map();

const diagnosticText = /** @param {ts.Diagnostic} d */ d =>
  'TS' + d.code + ': ' + ts.flattenDiagnosticMessageText(d.messageText, ' ');

const isDeclarationFile = /** @param {string} name */ name => /\.d\.(?:[^./]+\.)?[cm]?ts$/.test(name);

/** Identifies a version of a file on disk. @param {string} name */
function stampOf(name) {
  const stats = statSync(name, { throwIfNoEntry: false });
  return stats ? stats.mtimeMs + ':' + stats.size : 'missing';
}

/** What a project file imports and declares, without parsing it. @param {string} name @returns {Scan} */
function scan(name) {
  const stamp = stampOf(name);
  const known = scans.get(name);
  if (known?.stamp === stamp) return known;
  const text = ts.sys.readFile(name) ?? '';
  const result = {
    stamp,
    specifiers: ts.preProcessFile(text, true, true).importedFiles.map(file => file.fileName),
    // Declarations in these files apply without being imported.
    ambient: isDeclarationFile(name) || /^\s*declare\s+(global|module)\b/m.test(text)
      || !/^\s*(import\b(?!\s*\()|export\b)/m.test(text),
    mayReExport: /\bexport\s*(type\s*)?[*{]/.test(text),
  };
  scans.set(name, result);
  return result;
}

/** Whether `name` has an export declaration that names one of `specifiers`. @param {string} name @param {string[]} specifiers */
function reExports(name, specifiers) {
  return ts.createSourceFile(name, ts.sys.readFile(name) ?? '', ts.ScriptTarget.Latest).statements.some(statement =>
    ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
    && specifiers.includes(statement.moduleSpecifier.text));
}

/** @param {Request} request @param {(own: Report) => void} reportOwn @returns {Report} */
function check(request, reportOwn) {
  const { filePath, content, previousContent, useProjectConfig, dependentsBudgetMs } = request;
  const start = performance.now();
  const directory = path.dirname(filePath);
  const config = useProjectConfig && ts.findConfigFile(directory, ts.sys.fileExists);
  const cwd = config ? path.dirname(config) : directory;
  const project = config ? ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys,
    getCurrentDirectory: () => cwd,
    onUnRecoverableConfigFileDiagnostic(d) { throw new Error(diagnosticText(d)); },
  }) : undefined;
  // An in-memory new file may be the first input in the project.
  const configError = project?.errors.find(d => d.code !== 18003);
  if (configError) throw new Error(diagnosticText(configError));
  const configured = project?.options ?? {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    jsx: ts.JsxEmit.Preserve, skipLibCheck: true,
  };
  /** @type {ts.CompilerOptions} */
  const options = {
    ...configured,
    noEmit: true, noCheck: false,
    // A composite project must list every file, but only some are loaded here.
    declaration: configured.declaration ?? configured.composite,
    composite: false, incremental: false, tsBuildInfoFile: undefined,
  };
  const key = JSON.stringify([cwd, options]);
  if (key !== cacheKey) {
    cacheKey = key;
    parsed = new Map();
    scans = new Map();
  }

  // The version of the edited file that programs are currently built from. Every
  // other file is parsed once and shared, which makes the second program cheap.
  let version = content;
  // A baseline-only invocation starts in the old snapshot. During importer
  // checks switch all edited sources together, never just the current target.
  /** @type {Map<string,string>} */
  const originals = request.originals ?? new Map();
  let baseline = previousContent === undefined;
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => cwd;
  const { readFile, fileExists, getSourceFile, getCanonicalFileName } = host;
  const canonical = /** @param {string} name */ name => getCanonicalFileName(path.resolve(cwd, name));
  const target = canonical(filePath);
  const isTarget = /** @param {string} name */ name => canonical(name) === target;
  const overlay = new Map([...originals].map(([name, text]) => [canonical(name), text]));
  /** Files already compared with the disk during this request. @type {Set<string>} */
  const current = new Set();
  host.readFile = name => isTarget(name) ? version : (baseline ? overlay.get(canonical(name)) : undefined) ?? readFile(name);
  host.fileExists = name => isTarget(name) || fileExists(name);
  host.getSourceFile = (name, language, onError) => {
    if (isTarget(name) || overlay.has(canonical(name))) return getSourceFile(name, language, onError);
    const id = name + '\0' + (typeof language === 'object' ? language.impliedNodeFormat ?? '' : '');
    let entry = parsed.get(id);
    if (!entry || !current.has(id)) {
      const stamp = stampOf(name);
      if (entry?.stamp !== stamp) {
        entry = { stamp, source: getSourceFile(name, language, onError) };
        parsed.set(id, entry);
      }
      current.add(id);
    }
    return entry?.source;
  };

  /** @param {string} text @param {string[]} rootNames @param {ts.Program} [oldProgram] */
  function createProgram(text, rootNames, oldProgram) {
    version = text;
    baseline = previousContent === undefined || text === previousContent;
    return ts.createProgram({ rootNames, projectReferences: project?.projectReferences, options, host, oldProgram });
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

  const others = (project?.fileNames ?? []).filter(name => !isTarget(name) && !name.endsWith('.json'));

  /** Project files importing the target, directly or through files that re-export it. Nearest first. */
  function findImporters() {
    const resolutions = ts.createModuleResolutionCache(cwd, getCanonicalFileName, options);
    /** @type {Map<string, Map<string, string[]>>} */
    const importers = new Map();
    for (const name of others) {
      const { specifiers } = scan(name);
      if (!specifiers.length || isDeclarationFile(name)) continue;
      const mode = ts.getImpliedNodeFormatForFile(name, resolutions.getPackageJsonInfoCache(), host, options);
      for (const specifier of specifiers) {
        const resolved = ts.resolveModuleName(specifier, name, options, host, resolutions, undefined, mode).resolvedModule?.resolvedFileName;
        if (!resolved || resolved.includes('/node_modules/')) continue;
        const id = canonical(resolved);
        const from = importers.get(id) ?? new Map();
        importers.set(id, from.set(name, [...(from.get(name) ?? []), specifier]));
      }
    }
    /** @type {Set<string>} */
    const found = new Set();
    const queue = [target];
    for (const next of queue) // Grows while it is read.
      for (const [name, specifiers] of importers.get(next) ?? []) {
        if (found.has(name)) continue;
        found.add(name);
        if (scan(name).mayReExport && reExports(name, specifiers)) queue.push(canonical(name));
      }
    return [...found];
  }

  const comparing = previousContent !== undefined && previousContent !== content && !!config;
  const importers = comparing ? findImporters() : [];
  const roots = [...new Set([filePath, ...others.filter(name => scan(name).ambient), ...importers.slice(0, MAX_IMPORTERS)])];

  const program = createProgram(content, roots);
  // Whatever this program did not need would only accumulate.
  parsed = new Map([...parsed].filter(([id]) => current.has(id)));
  const source = program.getSourceFile(filePath);
  if (!source || source.text !== content) throw new Error('Could not check the requested source snapshot.');
  const problem = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
    .find(d => d.category === ts.DiagnosticCategory.Error);
  if (problem) throw new Error(diagnosticText(problem));
  const own = { errors: errorsIn(program, source), dependentErrors: [], covers: 'types in this file only' };
  // A file that does not parse breaks every importer; its own errors say why.
  if (!comparing || program.getSyntacticDiagnostics(source).length) return own;
  const scope = path.basename(config);
  if (!importers.length) return { ...own, covers: 'types in this file; nothing within ' + scope + ' imports it' };
  reportOwn(own);

  // Imports resolve against the old version, which still has what was removed.
  const before = createProgram(previousContent, roots, program);
  const surface = originals.size ? undefined : publicSurface(program, filePath);
  if (surface !== undefined && surface === publicSurface(before, filePath))
    return { ...own, covers: 'types in this file; its exported API did not change' };

  // Errors the importers already had do not count against this edit.
  /** @type {CheckIssue[]} */
  const dependentErrors = [];
  let checked = 0;
  for (const name of importers.slice(0, MAX_IMPORTERS)) {
    if (performance.now() - start > dependentsBudgetMs) break;
    checked++;
    const importer = program.getSourceFile(name);
    const errors = importer ? errorsIn(program, importer) : [];
    if (!errors.length) continue;
    const old = before.getSourceFile(name);
    const existing = old ? errorsIn(before, old).map(error => error.message) : [];
    for (const error of errors) {
      const known = existing.indexOf(error.message);
      if (known >= 0) existing.splice(known, 1);
      else dependentErrors.push({ ...error, file: path.resolve(cwd, name) });
    }
  }
  return { ...own, dependentErrors,
    covers: 'types in this file and in ' + checked + ' of ' + importers.length + ' files importing it within ' + scope };
}

/**
 * The module's public surface as its declaration file, or undefined when it
 * cannot be generated. Nothing is written: the output stays in memory.
 * @param {ts.Program} program @param {string} filePath
 */
function publicSurface(program, filePath) {
  /** @type {string | undefined} */
  let surface;
  // The last argument, which TypeScript's own watch mode uses to compare
  // versions of a file, produces declarations although noEmit is set.
  const emit = /** @type {(...args: unknown[]) => ts.EmitResult} */ (program.emit);
  const { diagnostics } = emit(program.getSourceFile(filePath),
    /** @param {string} _name @param {string} output */ (_name, output) => { surface = output; }, undefined, true, undefined, true);
  return diagnostics.length ? undefined : surface;
}

// The file's own result goes first, so it survives if the importers prove too much.
process.on('message', message => {
  const send = /** @param {object} answer */ answer => process.send?.(answer);
  /** @type {Report | undefined} */
  let own;
  try {
    send({ report: check(/** @type {Request} */ (message), report => { own = report; send({ report, partial: true }); }) });
  } catch (error) {
    send(own ? { report: own } : { failure: error instanceof Error ? error.message : String(error) });
  }
});
