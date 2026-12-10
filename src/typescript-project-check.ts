// A gate subprocess uses the project's compiler, reads referenced sources in a clean
// checkout, and never calls emit or writes TypeScript incremental build metadata.
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type tsApi from "typescript";
import type { TypeScriptProjectCheck } from "./typescript-solution.js";

const compiler = process.argv[2];
if (!compiler) throw new Error("Expected a TypeScript compiler path");
const ts = createRequire(realpathSync.native(compiler))("typescript") as typeof tsApi;
const check: TypeScriptProjectCheck = JSON.parse(readFileSync(0, "utf8"));
if (check.version && check.version !== `Version ${ts.version.match(/^\d+\.\d+(?:\.\d+)?/)?.[0]}`) throw new Error(`Detected ${check.version}, resolved TypeScript ${ts.version}`);
const pathKey = (file: string) => ts.sys.useCaseSensitiveFileNames ? path.resolve(file) : path.resolve(file).toLowerCase();
const missing = new Map(check.changed.map(file => [pathKey(path.posix.relative(check.project, file)), file]));
const format = { getCurrentDirectory: ts.sys.getCurrentDirectory, getCanonicalFileName: (file: string) => file, getNewLine: () => ts.sys.newLine };
function report(diagnostics: readonly tsApi.Diagnostic[]) {
  if (diagnostics.length) {
    process.stderr.write(ts.formatDiagnostics(diagnostics, format));
    process.exitCode = 1;
  }
}

for (const file of check.configs) {
  const config = ts.getParsedCommandLineOfConfigFile(path.resolve(file), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => report([error]),
  });
  if (!config) continue;
  const options = { ...config.options, disableSourceOfProjectReferenceRedirect: false };
  const host = { ...ts.createCompilerHost(options), useSourceOfProjectReferenceRedirect: () => true };
  const program = ts.createProgram({
    rootNames: config.fileNames, options, projectReferences: config.projectReferences,
    configFileParsingDiagnostics: config.errors, host,
  });
  report(ts.getPreEmitDiagnostics(program));
  // A source redirected into a dependent program can supply declarations alone.
  // Older compilers without redirect metadata can still establish their own roots.
  const redirect = (program as tsApi.Program & { isSourceOfProjectReferenceRedirect?(file: string): boolean }).isSourceOfProjectReferenceRedirect;
  const roots = redirect ? undefined : new Set(program.getRootFileNames().map(pathKey));
  for (const source of program.getSourceFiles()) {
    const key = pathKey(source.fileName);
    if (!missing.has(key) || (redirect ? redirect.call(program, source.fileName) : !roots!.has(key))) continue;
    const directive = (source as tsApi.SourceFile & { checkJsDirective?: { enabled: boolean } }).checkJsDirective;
    if (config.options.noCheck || directive?.enabled === false || config.options.skipLibCheck && source.isDeclarationFile ||
        config.options.skipDefaultLibCheck && source.hasNoDefaultLib) continue;
    missing.delete(key);
  }
}
process.stdout.write(JSON.stringify([...missing.values()]));
