import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { runGradleTests } from "../src/gradle-classpath.js";

it("preserves the real project on an unsuccessful Gradle invocation", async () => {
  const project = mkdtempSync(path.join(tmpdir(), "patchprove-gradle-测试 space-"));
  try {
    writeFileSync(path.join(project, "sentinel"), "original");
    writeFileSync(path.join(project, "probe.cjs"), `
      const fs = require('node:fs'), path = require('node:path');
      const alias = process.env.PATCHPROVE_GRADLE_CLASSPATH_ALIAS;
      const init = process.argv[process.argv.indexOf('--init-script') + 1];
      console.log(JSON.stringify({
        cwd: fs.realpathSync.native(process.cwd()), alias,
        source: alias && fs.readFileSync(path.join(alias, 'sentinel'), 'utf8'),
        init: alias && fs.existsSync(init) && init
      }));
      process.exitCode = 3;
    `);
    const result = await runGradleTests(process.execPath, ["probe.cjs"], { cwd: project });
    expect(result.exitCode).toBe(3);
    const observed = JSON.parse(result.stdout);
    expect(observed.cwd).toBe(realpathSync.native(project));
    expect(readFileSync(path.join(project, "sentinel"), "utf8")).toBe("original");
    if (process.platform === "win32" && /^[\x20-\x7e]+$/.test(tmpdir())) {
      expect(observed.source).toBe("original");
      expect(typeof observed.init).toBe("string");
      expect(existsSync(observed.alias)).toBe(false);
      expect(existsSync(observed.init)).toBe(false);
      expect(result.args).toEqual(["probe.cjs", "--no-configuration-cache", "--init-script", "<windows-gradle-worker-classpath>"]);
    } else {
      expect(observed.alias).toBeUndefined();
      expect(result.args).toEqual(["probe.cjs"]);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
