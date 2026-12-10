import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { tx } from "@/i18n/locales";
import { DomainFailure } from "../errors";

export function sourceFailure(en: string, pt: string): DomainFailure {
  return new DomainFailure("validation_failed", tx(pt, en));
}

export function sourceParts(relative: string): string[] {
  if (!relative) return [];
  const parts = relative.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" ||
    /[\\:\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw sourceFailure("Use a relative asset path without traversal or reserved names.", "Use um caminho relativo de assets sem navegação ou nomes reservados.");
  }
  return parts;
}

async function checkedPath(root: string, parts: string[]) {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) {
      throw sourceFailure("Select a directory or file without symbolic links or junctions.", "Selecione um diretório ou arquivo sem links simbólicos ou junções.");
    }
  }
  if (path.relative(current, await realpath(current)) !== "") {
    throw sourceFailure("The source path resolves outside its selected location.", "O caminho de origem resolve fora do local selecionado.");
  }
  return current;
}

export interface RepositorySource {
  identity: string;
  branch?: string;
  commit?: string;
  files: string[];
  read(file: string, limit: number): Promise<Buffer>;
}

async function localRoot(location: string) {
  if (!path.isAbsolute(location) || /^[\\/]{2}/.test(location) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(location))) {
    throw sourceFailure("Enter an absolute path on a local drive.", "Informe um caminho absoluto em um disco local.");
  }
  const normalized = path.resolve(location);
  const base = path.parse(normalized).root;
  return checkedPath(base, path.relative(base, normalized).split(path.sep).filter(Boolean));
}

export async function localDirectory(location: string, directory: string): Promise<RepositorySource> {
  const root = await localRoot(location);
  const start = sourceParts(directory);
  const files: string[] = [];
  let visited = 0;
  async function walk(parts: string[]): Promise<void> {
    if (parts.length - start.length > 32) throw sourceFailure("Select a narrower directory.", "Selecione um diretório mais específico.");
    const entries = await readdir(await checkedPath(root, parts), { withFileTypes: true });
    for (const entry of entries) {
      if (++visited > 10_000) throw sourceFailure("Select a directory with fewer files.", "Selecione um diretório com menos arquivos.");
      if (entry.name.startsWith(".")) continue;
      const relative = [...parts, entry.name].join("/");
      sourceParts(relative);
      if (entry.isDirectory()) await walk([...parts, entry.name]);
      if (entry.isFile() && /\.(png|json)$/i.test(entry.name)) files.push(relative);
    }
  }
  await walk(start);
  const listed = new Set(files);
  return {
    identity: root,
    files: files.sort(),
    async read(file, limit) {
      if (!listed.has(file)) throw sourceFailure("The file was not discovered in the selected directory.", "O arquivo não foi encontrado no diretório selecionado.");
      const target = await checkedPath(root, sourceParts(file));
      const before = await lstat(target);
      if (!before.isFile() || before.size > limit) throw sourceFailure("The source file is invalid or exceeds the size limit.", "O arquivo de origem é inválido ou excede o limite de tamanho.");
      const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > limit) {
          throw sourceFailure("The source file changed. Preview it again.", "O arquivo de origem mudou. Revise a prévia novamente.");
        }
        await checkedPath(root, sourceParts(file));
        const data = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(data, 0, data.length, 0);
        if (bytesRead !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) {
          throw sourceFailure("The source file changed. Preview it again.", "O arquivo de origem mudou. Revise a prévia novamente.");
        }
        return data.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}

const exec = promisify(execFile);

export async function localRepository(location: string, directory: string, branch: string): Promise<RepositorySource> {
  const root = await localRoot(location);
  const git = async (args: string[], maxBuffer = 4 * 1024 * 1024) => {
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
      const result = await exec("git", [
        "-c", "core.fsmonitor=false", "--no-replace-objects", "-C", root, ...args,
      ], { encoding: "buffer", timeout: 15_000, maxBuffer, windowsHide: true, env: {
        ...env, NODE_ENV: process.env.NODE_ENV, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0",
      } });
      return result.stdout;
    } catch {
      throw sourceFailure("Cannot read the Git source. Check Git installation, ownership, branch and local objects.", "Não foi possível ler a origem Git. Verifique o Git, o proprietário, o branch e os objetos locais.");
    }
  };
  const topLevel = (await git(["rev-parse", "--show-toplevel"])).toString().trimEnd();
  if (path.relative(root, topLevel) !== "") throw sourceFailure("Select the root of the Git worktree.", "Selecione a raiz da árvore de trabalho Git.");
  if (branch) await git(["check-ref-format", `refs/heads/${branch}`]);
  const ref = branch ? `refs/heads/${branch}` : (await git(["rev-parse", "--symbolic-full-name", "HEAD"])).toString().trim();
  const commit = (await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).toString().trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw sourceFailure("Git did not return a valid commit.", "O Git não retornou um commit válido.");
  const prefix = sourceParts(directory).join("/");
  const listing = await git(["--literal-pathspecs", "ls-tree", "-rzl", commit, "--", ...(prefix ? [`${prefix}/`] : [])]);
  const entries = new Map<string, { hash: string; size: number }>();
  for (const entry of listing.toString("utf8").split("\0")) {
    const match = /^(100(?:644|755)) blob ([a-f0-9]+) +([0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !/\.(png|json)$/i.test(match[4]!)) continue;
    sourceParts(match[4]!);
    entries.set(match[4]!, { hash: match[2]!, size: Number(match[3]) });
  }
  return {
    identity: root,
    branch: ref === "HEAD" ? undefined : ref.replace(/^refs\/heads\//, ""),
    commit,
    files: [...entries.keys()].sort(),
    async read(file, limit) {
      const entry = entries.get(file);
      if (!entry || entry.size > limit) throw sourceFailure("The Git file is missing or exceeds the size limit.", "O arquivo Git está ausente ou excede o limite de tamanho.");
      return git(["cat-file", "blob", entry.hash], limit);
    },
  };
}
