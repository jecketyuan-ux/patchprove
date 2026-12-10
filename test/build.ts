import { execFileSync } from "node:child_process";
import path from "node:path";
import type { TestProject } from "vitest/node";

export default function setup(project: TestProject) {
  // Integration tests launch the compiled CLI, MCP server, and analysis workers.
  const root = project.config.root;
  const compiler = path.join(root, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [compiler, "--project", "tsconfig.json", "--noEmitOnError"], { cwd: root, stdio: "inherit" });
}
