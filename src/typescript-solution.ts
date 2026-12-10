import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { assertInputActive, inputLimits, InputBudgetError, parseBoundedJsonc } from "./input-budget.js";
import { readProjectFile } from "./plugins/context.js";

export interface TypeScriptProjectCheck {
  project: string;
  configs: string[];
  changed: string[];
  version?: string;
}

/** TypeScript does not inherit references through extends. Preserve each distinct declared config. */
export function typescriptSolutionProjects(cwd: string, project = ".", repositoryRoot?: string, checkStandalone = false): { configs: string[]; unavailable?: string } {
  const root = repositoryRoot ?? path.resolve(cwd, path.relative(project, "."));
  const context = { cwd: root, existing: new Set<string>() };
  const configs = new Set<string>();
  const active = new Set<string>();
  const pending = [{ relative: "tsconfig.json", entering: true }];
  let solution = false;
  let edges = 0;
  const limits = inputLimits();
  while (pending.length) {
    assertInputActive();
    const { relative, entering } = pending.pop()!;
    if (!entering) {
      active.delete(relative);
      continue;
    }
    if (active.has(relative)) return { configs: [...configs], unavailable: `Circular TypeScript project reference: ${relative}` };
    if (configs.has(relative)) continue;
    configs.add(relative);
    if (configs.size > limits.maxFiles) throw new InputBudgetError("TypeScript project references exceed maxFiles budget");
    const config = path.resolve(cwd, relative);
    const repoPath = path.relative(root, config);
    const text = readProjectFile(context, repoPath);
    if (text === null) {
      if (relative === "tsconfig.json" && !solution && !existsSync(config)) return { configs: [] };
      return { configs: [...configs], unavailable: `Referenced TypeScript config is missing or outside the repository: ${relative}` };
    }
    let references: unknown;
    try {
      const parsed = parseBoundedJsonc(text, repoPath);
      if (parsed && typeof parsed === "object" && "references" in parsed) references = parsed.references;
    } catch (error) {
      if (error instanceof InputBudgetError) throw error;
      // The compiler supplies the native config diagnostic during execution.
    }
    if (!Array.isArray(references) || !references.length) continue;
    solution = true;
    active.add(relative);
    pending.push({ relative, entering: false });
    const targets = new Set<string>();
    for (const reference of references) {
      if (++edges > limits.maxGraphEdges) throw new InputBudgetError("TypeScript project references exceed maxGraphEdges budget");
      if (typeof reference?.path !== "string") continue; // The compiler diagnoses the malformed field.
      const target = ts.resolveProjectReferencePath({ path: path.resolve(path.dirname(config), reference.path) });
      targets.add(path.relative(cwd, target).split(path.sep).join("/"));
    }
    for (const target of [...targets].reverse()) pending.push({ relative: target, entering: true });
  }
  return { configs: solution || checkStandalone ? [...configs] : [] };
}
