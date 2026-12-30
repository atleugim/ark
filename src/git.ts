import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isErrno } from "./sync.ts";

// A `.git` entry at the sync dir root (directory, or file for worktrees) marks it as git-backed.
// Checking the filesystem avoids spawning git for plain folders and ignores unrelated parent repos.
export async function isGitBacked(dir: string): Promise<boolean> {
  try {
    await fs.stat(path.join(dir, ".git"));
    return true;
  } catch (err) {
    if (isErrno(err, "ENOENT")) return false;
    throw err;
  }
}

// Git for Windows defaults to core.autocrlf=true, which would check files out as CRLF and restore would copy them that way.
// "input" still commits CRLF as LF but never converts on checkout. safecrlf=true would reject that one-way conversion.
// Passed per call, so no git config is written; other platforms keep the user's settings.
const lineEndings = process.platform === "win32" ? ["-c", "core.autocrlf=input", "-c", "core.safecrlf=false"] : [];

// Literal pathspecs keep synced file names from being read as pathspec magic; no optional
// locks keeps read-only calls (status) from refreshing .git/index.
function git(dir: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", [...lineEndings, "--literal-pathspecs", "--no-optional-locks", "-C", dir, ...args], { env: env && { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message, { cause: err }));
      else resolve(stdout);
    });
    if (input !== undefined) {
      // If git exits before reading everything, the callback above reports why; the broken pipe adds nothing.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

// Run without a shell and without -C: the target folder does not exist yet. "--" keeps a URL from being read as an option.
export function gitClone(url: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", [...lineEndings, "clone", "--", url, dir], (err, _stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve();
    });
  });
}

// Writes the files of a commit to a temp dir without touching the repo's HEAD, index or working tree.
// A throwaway index plus checkout-index (not `git archive`) so .gitattributes export-ignore/export-subst cannot drop or alter files.
export async function exportCommit(dir: string, rev: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  // --end-of-options keeps a rev like "-x" from being read as an option; the full SHA is used from here on.
  const sha = (await git(dir, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]).catch((err: unknown) => {
    throw new Error(`Unknown commit "${rev}" in "${dir}"`, { cause: err });
  })).trim();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ark-commit-"));
  const cleanup = () => fs.rm(tmp, { recursive: true, force: true });
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    await git(dir, ["read-tree", sha], env);
    const out = path.join(tmp, "tree");
    await fs.mkdir(out);
    await git(dir, ["checkout-index", "-a", `--prefix=${out}${path.sep}`], env);
    return { dir: out, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

const BACKUP_SUBJECT = /^sync\(([^()]+)\): (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

type Backup = { hash: string; date: string; tool: string };

// Backup commits on HEAD, newest first. Local history only: it never fetches or pulls.
// Subjects are matched strictly so a hand-written "sync(claude): fix typo" is not listed.
export async function listBackups(dir: string, tool?: string): Promise<Backup[]> {
  // `--verify -q` exits 1 both for an unborn HEAD and for a corrupt ref, so tell them apart by whether the branch ref file exists.
  const hasHead = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, async (err: Error) => {
    if ((err.cause as { code?: unknown } | undefined)?.code !== 1) throw err;
    const ref = (await git(dir, ["symbolic-ref", "-q", "HEAD"])).trim();
    const refFile = path.resolve(dir, (await git(dir, ["rev-parse", "--git-path", ref])).trim());
    if (await fs.stat(refFile).then(() => true, (e: unknown) => { if (isErrno(e, "ENOENT")) return false; throw e; })) throw err;
    return false;
  });
  if (!hasHead) return [];
  const rows: Backup[] = [];
  for (const line of (await git(dir, ["log", "--format=%h%x09%s", "HEAD", "--"])).split("\n")) {
    const tab = line.indexOf("\t");
    const match = BACKUP_SUBJECT.exec(line.slice(tab + 1));
    if (tab > 0 && match && (tool === undefined || match[1] === tool)) rows.push({ hash: line.slice(0, tab), date: match[2], tool: match[1] });
  }
  return rows;
}

export async function gitPull(dir: string): Promise<void> {
  await git(dir, ["pull", "--ff-only"]);
}

// Windows limits a whole command line to 32767 characters, and `git status` cannot read its paths from stdin.
const MAX_PATHS_LENGTH = 16_000;

function batchPaths(paths: string[]): string[][] {
  const batches: string[][] = [];
  let length = Infinity;
  for (const file of paths) {
    // Each path also takes a separating space and maybe a pair of quotes.
    length += file.length + 3;
    if (length > MAX_PATHS_LENGTH) {
      batches.push([]);
      length = file.length + 3;
    }
    batches[batches.length - 1].push(file);
  }
  return batches;
}

// `paths` are the allowlisted files only, so stray or secret files in the sync folder are never committed.
// Status leaves out gitignored files, which `git add` would otherwise reject.
async function changedPaths(dir: string, paths: string[]): Promise<string[]> {
  const changed: string[] = [];
  for (const batch of batchPaths(paths)) {
    const entries = (await git(dir, ["status", "--porcelain", "-z", "--", ...batch])).split("\0").filter(Boolean);
    for (let i = 0; i < entries.length; i++) {
      changed.push(entries[i].slice(3));
      if (/[RC]/.test(entries[i].slice(0, 2))) i++; // rename/copy entries are followed by the original path
    }
  }
  return changed;
}

export async function hasChanges(dir: string, paths: string[]): Promise<boolean> {
  return (await changedPaths(dir, paths)).length > 0;
}

export async function commitAndPush(dir: string, tool: string, paths: string[]): Promise<string> {
  const changed = await changedPaths(dir, paths);
  const committed = changed.length > 0;
  if (committed) {
    const fromStdin = ["--pathspec-from-file=-", "--pathspec-file-nul"];
    const input = changed.join("\0");
    await git(dir, ["add", "-A", ...fromStdin], undefined, input);
    await git(dir, ["commit", "-m", `sync(${tool}): ${new Date().toISOString()}`, ...fromStdin], undefined, input);
  }
  const remotes = (await git(dir, ["remote"])).split("\n");
  if (!remotes.includes("origin")) {
    return committed ? "No remote named origin is configured; committed locally, nothing was pushed." : "";
  }
  // Always push: an earlier push may have failed after its commit succeeded.
  const hasHead = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, () => false);
  if (!hasHead) return "";
  const hasUpstream = await git(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).then(() => true, () => false);
  await git(dir, hasUpstream ? ["push"] : ["push", "--set-upstream", "origin", "HEAD"]);
  return committed ? "Committed and pushed to origin." : "Pushed to origin.";
}
