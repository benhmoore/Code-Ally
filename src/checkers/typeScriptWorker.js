// @ts-check
// Run the bundled compiler off the UI thread. Never load project executables,
// emit artifacts, or put temporary files in a watched source tree.
import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import ts from 'typescript';

/** @type {{filePath: string, content: string, useProjectConfig: boolean}} */
const { filePath, content, useProjectConfig } = workerData;
const directory = path.dirname(filePath);
const config = useProjectConfig && ts.findConfigFile(directory, ts.sys.fileExists);
const cwd = config ? path.dirname(config) : directory;
const diagnosticText = /** @param {ts.Diagnostic} d */ d =>
  'TS' + d.code + ': ' + ts.flattenDiagnosticMessageText(d.messageText, ' ');

function check() {
  const project = config ? ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys,
    getCurrentDirectory: () => cwd,
    onUnRecoverableConfigFileDiagnostic(d) { throw new Error(diagnosticText(d)); },
  }) : undefined;
  // An in-memory new file may be the first input in the project.
  const configError = project?.errors.find(d => d.code !== 18003);
  if (configError) throw new Error(diagnosticText(configError));
  const options = {
    ...(project?.options ?? {
      target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
      jsx: ts.JsxEmit.Preserve, skipLibCheck: true,
    }),
    noEmit: true, noCheck: false,
  };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => cwd;
  const { readFile, fileExists, getCanonicalFileName } = host;
  const canonical = getCanonicalFileName(filePath);
  const isTarget = /** @param {string} name */ name => getCanonicalFileName(path.resolve(cwd, name)) === canonical;
  host.readFile = name => isTarget(name) ? content : readFile(name);
  host.fileExists = name => isTarget(name) || fileExists(name);
  const program = ts.createProgram({
    rootNames: [filePath, ...(project?.fileNames ?? []).filter(name => !isTarget(name))],
    projectReferences: project?.projectReferences,
    options, host,
  });
  const source = program.getSourceFile(filePath);
  if (!source || source.text !== content) throw new Error('Could not check the requested source snapshot.');
  const problem = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
    .find(d => d.category === ts.DiagnosticCategory.Error);
  if (problem) throw new Error(diagnosticText(problem));
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
    .filter(d => d.category === ts.DiagnosticCategory.Error)
    .map(d => {
      const position = source.getLineAndCharacterOfPosition(d.start ?? 0);
      return { line: position.line + 1, column: position.character + 1,
        code: 'TS' + d.code, message: diagnosticText(d), severity: 'error' };
    });
}
parentPort?.postMessage(check());
