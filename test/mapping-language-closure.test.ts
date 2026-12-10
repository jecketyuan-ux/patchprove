import { describe, expect, it } from "vitest";
import { mapTestsForSource, parseCoverageText } from "../src/coverage.js";
import { buildImportGraph, mapTestsFromGraph } from "../src/graph.js";

function project(contents: Record<string, string>) {
  const ctx = { cwd: "/repo", existing: new Set(Object.keys(contents)), readFile: (file: string) => contents[file] ?? null };
  const graph = buildImportGraph(ctx.cwd, ctx.existing, undefined, ctx.readFile, ctx);
  return (source: string) => mapTestsFromGraph(source, ctx.existing, graph, undefined, ctx);
}

describe("static dependency closure across test and package boundaries", () => {
  it("resolves a combined default/namespace import identically to separate imports", () => {
    const related = project({
      "src/value.js": "export const version=1; export default version;",
      "test/combined.test.js": "import value, * as all from '../src/value.js';",
      "test/separate.test.js": "import value from '../src/value.js'; import * as all from '../src/value.js';",
    });
    expect(related("src/value.js")).toEqual(["test/combined.test.js", "test/separate.test.js"]);
  });

  it("includes each real initializer for a dotted Python module with a namespace ancestor", () => {
    const related = project({
      "src/pkg/__init__.py": "", "src/pkg/namespace/deep/__init__.py": "",
      "src/pkg/namespace/deep/leaf.py": "value = 1", "src/sibling/__init__.py": "",
      "src/__init__.py": "",
      "test_leaf.py": "import pkg.namespace.deep.leaf", "test_branch.py": "from pkg.namespace.deep import leaf",
    });
    for (const file of ["src/pkg/__init__.py", "src/pkg/namespace/deep/__init__.py", "src/pkg/namespace/deep/leaf.py"]) {
      expect(related(file)).toEqual(["test_branch.py", "test_leaf.py"]);
    }
    expect(related("src/sibling/__init__.py")).toEqual([]);
    expect(related("src/__init__.py")).toEqual([]);
  });

  it("selects Go same-package tests through transitive production imports", () => {
    const related = project({
      "go.mod": "module example.invalid/app",
      "lib/value.go": "package lib", "lib/local_test.go": "package lib",
      "mid/report.go": 'package mid\nimport "example.invalid/app/lib"',
      "consumer/serve.go": 'package consumer\nimport "example.invalid/app/mid"',
      "consumer/api_test.go": 'package consumer\nimport "testing"',
      "consumer/extra_test.go": 'package consumer\nimport "example.invalid/app/testutil"',
      "testutil/helpers.go": "package testutil", "other/unrelated_test.go": "package other",
    });
    expect(related("lib/value.go")).toEqual(["consumer/api_test.go", "consumer/extra_test.go", "lib/local_test.go"]);
    expect(related("testutil/helpers.go")).toEqual(["consumer/extra_test.go"]);
  });

  it.each([
    'bridge.workspace = true',
    'bridge = { workspace = true }',
    '[dependencies.bridge]\nworkspace = true',
    'bridge = { package = "core", path = "../core" }',
  ])("propagates inherited and explicit Rust dependencies in %s", (dependency) => {
    const related = project({
      "Cargo.toml": '[workspace]\nmembers = ["core", "ui", "tools"]\n[workspace.dependencies.bridge]\npackage = "core"\npath = "core"',
      "core/Cargo.toml": '[package]\nname = "core"', "core/src/value.rs": "",
      "ui/Cargo.toml": '[package]\nname = "ui"\n[dependencies]\n' + dependency, "ui/tests/report.rs": "",
      "tools/Cargo.toml": '[package]\nname = "tools"', "tools/tests/other.rs": "",
    });
    expect(related("core/src/value.rs")).toEqual(["ui/tests/report.rs"]);
  });

  it("resolves Java package and static imports without including unrelated packages with matching suffix", () => {
    const related = project({
      "core/src/main/java/demo/Value.java": "package demo; class Value {}",
      "core/src/main/java/org/demo/Other.java": "package org.demo; class Other {}",
      "core/src/main/java/demo/sub/Inner.java": "package demo.sub; class Inner {}",
      "ui/src/test/java/app/ConsumerTest.java": "package app; import demo.*;",
      "ui/src/test/java/app/StaticTest.java": "import static demo.Value.*;",
      "ui/src/test/java/app/MethodTest.java": "import static demo.Value.get;",
      "ui/src/test/java/app/UnusedTest.java": '// import demo.*;\nclass UnusedTest { String s="import demo.*;"; }',
    });
    expect(related("core/src/main/java/demo/Value.java")).toEqual([
      "ui/src/test/java/app/ConsumerTest.java", "ui/src/test/java/app/MethodTest.java", "ui/src/test/java/app/StaticTest.java",
    ]);
    expect(related("core/src/main/java/org/demo/Other.java")).toEqual([]);
    expect(related("core/src/main/java/demo/sub/Inner.java")).toEqual([]);
  });

  it("requires a compatible plugin for unattributed coverage hints and keeps explicit cross-language relationships", () => {
    const source = "src/value.py";
    const test = "go/value_test.go";
    const existing = new Set([source, test]);
    const xml = parseCoverageText('<class filename="src/value.py"/>', "/repo", "xml");
    const explicit = parseCoverageText(JSON.stringify({ [source]: [test] }), "/repo", "json");
    expect(mapTestsForSource(source, existing, xml).tests).toEqual([]);
    expect(mapTestsForSource(source, existing, explicit).tests).toEqual([test]);
  });
});
