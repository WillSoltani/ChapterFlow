/**
 * Regression coverage for the catalog-count drift guard (d) and numeric
 * arbitrary font-size occurrence guard (e) in
 * scripts/ci/scan-style-drift.mjs.
 *
 * The guard previously only scanned .tsx files and only matched book counts,
 * so hardcoded catalog claims in .ts copy constants or .md docs — and ANY
 * category/topic/genre count claim — slipped past it (finding H10, cluster
 * "scan-style-drift-scope"). These tests pin the broadened behavior: .ts/.md
 * are scanned, category counts are matched, and the single-digit book floor is
 * caught. Guard (e) coverage proves a staged, unbaselined numeric arbitrary
 * font size fails closed.
 *
 * The scanner is a standalone .mjs with no exports (it `process.exit`s), so we
 * exercise it as a subprocess: `--selftest` for the regex/false-positive matrix,
 * and `--staged` against throwaway fixtures for the end-to-end file-type + scope
 * gate. The staged fixtures live in a throwaway git repository under
 * os.tmpdir() (the scanner resolves its root from `git rev-parse` of its cwd),
 * NEVER in this repository's app/lib/components/docs tree: a sibling test
 * (tests/legal-copy.contract.test.ts) walks that tree while this file runs in
 * another process, and fixtures created and deleted there raced it into ENOENT
 * (V2-17). Isolation is the fix; there is no retry.
 *
 * NOTE: the fixture literals below are assembled from fragments at runtime so
 * this very test file does not itself contain a matchable catalog-count literal
 * (it lives under lib/, which guard (d) now scans). Same self-exclusion trick
 * the scanner's own --selftest uses for its class-token samples.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"])
  .toString()
  .trim();
const SCANNER = join(ROOT, "scripts/ci/scan-style-drift.mjs");

/** Environment for a child process with every GIT_* override removed, so a git
 *  hook or worktree parent can never redirect a sandbox repo at the real one. */
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return env;
}

/** A throwaway git repo outside this checkout that holds only scanner inputs. */
type Sandbox = {
  dir: string;
  /** Write a fixture at `rel` (creating directories) and stage it. */
  stage(rel: string, contents: string): void;
  cleanup(): void;
};

function makeSandbox(): Sandbox {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cf-style-drift-")));
  assert.ok(
    relative(ROOT, dir).startsWith(".."),
    `sandbox must be outside the repository: ${dir}`,
  );
  execFileSync("git", ["init", "--quiet"], { cwd: dir, env: cleanGitEnv() });
  return {
    dir,
    stage(rel, contents) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, contents);
      execFileSync("git", ["add", "--", rel], { cwd: dir, env: cleanGitEnv() });
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Every `__drift_*` fixture left under the REAL repo's scanned trees. */
function driftFixturesInRealTree(): string[] {
  const found: string[] = [];
  const walk = (abs: string): void => {
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      const child = join(abs, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.startsWith("__drift_")) found.push(child.split(sep).join("/"));
    }
  };
  for (const top of ["app", "lib", "components", "docs"]) walk(join(ROOT, top));
  return found;
}

/**
 * Run the scanner in `mode`; return { code, stdout } (never throws on exit 1).
 * `cwd` is where `git rev-parse --show-toplevel` resolves the scan root: the
 * real repo for read-only modes, a Sandbox for anything that stages fixtures.
 */
function runScanner(
  mode: string,
  cwd: string = ROOT,
): { code: number; stdout: string } {
  try {
    const stdout = execFileSync("node", [SCANNER, mode], {
      cwd,
      env: cleanGitEnv(),
      encoding: "utf8",
    });
    return { code: 0, stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

test("--selftest passes (broadened catalog regex + false-positive matrix)", () => {
  const { code, stdout } = runScanner("--selftest");
  assert.equal(code, 0, `selftest should pass; output:\n${stdout}`);
});

test("guard (d) catches hardcoded catalog claims in .ts and .md (not just .tsx)", () => {
  // Fixtures in scanned scopes (lib/ and docs/), inside a throwaway repo.
  const tsFixtureRel = "lib/__drift_fixture.ts";
  const mdFixtureRel = "docs/__drift_fixture.md";

  // A TS copy-constant claiming a category count, and a Markdown doc claiming a
  // (single-digit) book count — exactly the two gaps the old .tsx-only,
  // books-only guard let through. Built from fragments so this source file
  // contains no matchable literal of its own.
  const frag = (...p: string[]) => p.join(""); // breaks the literal for the scanner
  const categoryClaim = frag("Explore 21 ", "categories across the library");
  const bookClaim = frag("Unlock 7 ", "more books with Pro.");

  const sandbox = makeSandbox();
  try {
    sandbox.stage(tsFixtureRel, `export const COPY = ${JSON.stringify(categoryClaim)};\n`);
    sandbox.stage(mdFixtureRel, `${bookClaim}\n`);
    const { code, stdout } = runScanner("--staged", sandbox.dir);
    assert.equal(
      code,
      1,
      `expected the guard to FAIL on the .ts/.md fixtures; output:\n${stdout}`,
    );
    assert.match(
      stdout,
      /Literal catalog-size count/,
      "should report the catalog-count guard",
    );
    assert.ok(
      stdout.includes(tsFixtureRel),
      `should flag the .ts category-count fixture; output:\n${stdout}`,
    );
    assert.ok(
      stdout.includes(mdFixtureRel),
      `should flag the .md book-count fixture; output:\n${stdout}`,
    );
  } finally {
    sandbox.cleanup();
  }
  assert.deepEqual(driftFixturesInRealTree(), [], "no fixture ever lands in the real tree");
});

test("guard (e) rejects an unbaselined numeric arbitrary font size in staged TSX", () => {
  const fixtureRel = "components/__drift_font_fixture.tsx";

  // Assemble the forbidden utility from fragments so this tracked test file is
  // not itself a guard (e) finding or a Tailwind source-scanner input.
  const frag = (...p: string[]) => p.join("");
  const forbiddenClass = frag("text-[", "19", "px]");

  const sandbox = makeSandbox();
  try {
    sandbox.stage(
      fixtureRel,
      `export function DriftFixture() { return <span className=${JSON.stringify(forbiddenClass)}>fixture</span>; }\n`,
    );
    const { code, stdout } = runScanner("--staged", sandbox.dir);
    assert.equal(
      code,
      1,
      `expected guard (e) to FAIL on the staged TSX fixture; output:\n${stdout}`,
    );
    assert.match(
      stdout,
      /Numeric arbitrary font-size utility/,
      "should report the arbitrary font-size guard",
    );
    assert.ok(
      stdout.includes(fixtureRel),
      `should flag the staged TSX font-size fixture; output:\n${stdout}`,
    );
  } finally {
    sandbox.cleanup();
  }
  assert.deepEqual(driftFixturesInRealTree(), [], "no fixture ever lands in the real tree");
});

test("the sandbox is a separate git repository outside this checkout", () => {
  const sandbox = makeSandbox();
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: sandbox.dir,
      env: cleanGitEnv(),
      encoding: "utf8",
    }).trim();
    assert.equal(realpathSync(top), sandbox.dir);
    assert.notEqual(sandbox.dir, ROOT);
    assert.equal(existsSync(join(sandbox.dir, "package.json")), false, "holds only staged scanner inputs");
  } finally {
    sandbox.cleanup();
  }
  assert.equal(existsSync(sandbox.dir), false, "the sandbox is removed");
});
