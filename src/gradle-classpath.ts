import { mkdtemp, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCommand, type CommandResult } from "./exec.js";
import type { ExecutionLimits } from "./types.js";

// Gradle writes the worker's @file using the JVM's native charset. Preserve file names,
// module names and classpath order by referring to the same files through a junction.
const workerClasspathInit = `
import java.nio.charset.Charset
import org.gradle.api.tasks.testing.Test

def originalRoot = new File(System.getenv('PATCHPROVE_GRADLE_ORIGINAL_ROOT')).toPath()
def aliasRoot = new File(System.getenv('PATCHPROVE_GRADLE_CLASSPATH_ALIAS')).toPath()
def encoding = System.getProperty('native.encoding', System.getProperty('sun.jnu.encoding'))
if (!java.nio.file.Files.isSameFile(originalRoot, aliasRoot)) {
    throw new GradleException('Patchprove could not bind the worker classpath to the project directory')
}
gradle.projectsEvaluated {
    gradle.rootProject.allprojects { project ->
        project.tasks.withType(Test).configureEach { task ->
            def original = task.classpath
            def locations = original.elements.map { entries ->
                def encoder = Charset.forName(encoding).newEncoder()
                entries.collect { entry ->
                    def file = entry.asFile
                    if (encoder.canEncode(file.path)) return file
                    def source = file.toPath().toAbsolutePath().normalize()
                    if (source.startsWith(originalRoot)) {
                        def alias = aliasRoot.resolve(originalRoot.relativize(source)).toFile()
                        if (encoder.canEncode(alias.path)) return alias
                    }
                    throw new GradleException("Gradle test worker classpath cannot represent " + file + " in " + encoding)
                }
            }
            task.classpath = project.files(locations).builtBy(original)
        }
    }
}
`;

export async function runGradleTests(
  command: string, args: string[], options: ExecutionLimits & { cwd: string },
): Promise<CommandResult & { args: string[] }> {
  if (process.platform !== "win32" || /^[\x20-\x7e]+$/.test(options.cwd)) {
    return { ...await runCommand(command, args, options), args };
  }

  // Keep the junction inside the owner-managed temp tree even if a worker is
  // terminated before its finally block. Windows may supply an ASCII 8.3 TEMP.
  const tempRoot = tmpdir();
  if (!/^[\x20-\x7e]+$/.test(tempRoot)) return { ...await runCommand(command, args, options), args };

  const transport = await mkdtemp(path.join(tempRoot, "patchprove-gradle-"));
  const alias = path.join(transport, "project");
  const initScript = path.join(transport, "classpath.init.gradle");
  try {
    await symlink(options.cwd, alias, "junction");
    await writeFile(initScript, workerClasspathInit, { mode: 0o600 });
    // A persisted Gradle configuration cannot reuse this invocation's temporary junction.
    const transportArgs = [...args, "--no-configuration-cache", "--init-script"];
    const actual = await runCommand(command, [...transportArgs, initScript], {
      ...options, env: { PATCHPROVE_GRADLE_ORIGINAL_ROOT: options.cwd, PATCHPROVE_GRADLE_CLASSPATH_ALIAS: alias },
    });
    // Match the convention used for per-run test reports in the retained command.
    const recorded = [...transportArgs, "<windows-gradle-worker-classpath>"];
    return { ...actual, command: [command, ...recorded].join(" "), args: recorded };
  } finally {
    // Never recursively remove a directory containing a link to the user's project.
    await rm(alias, { force: true });
    await rm(initScript, { force: true });
    await rmdir(transport);
  }
}
