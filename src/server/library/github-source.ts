import { createHash } from "node:crypto";
import { z } from "zod";
import { sourceFailure, sourceParts, type RepositorySource } from "./repository-source";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const ref = z.object({ object: z.object({ type: z.literal("commit"), sha }) });
const tree = z.object({ truncated: z.boolean(), tree: z.array(z.object({
  path: z.string(), mode: z.string(), type: z.string(), sha,
  size: z.number().int().nonnegative().optional(),
})) });
const defaultBranch = z.object({ default_branch: z.string().min(1) });

async function download(url: string, limit: number): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000), headers: {
      "User-Agent": "Pixel-Studio",
    } });
  } catch {
    throw sourceFailure("Cannot reach GitHub. Check the connection and repository URL.", "Não foi possível acessar o GitHub. Verifique a conexão e a URL.");
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 403 || response.status === 429) {
      throw sourceFailure("GitHub refused the request. Retry later or select a local checkout.", "O GitHub recusou a requisição. Tente mais tarde ou selecione uma cópia local.");
    }
    throw sourceFailure("GitHub could not find that public repository, branch or file.", "O GitHub não encontrou esse repositório público, branch ou arquivo.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw sourceFailure("GitHub response exceeded the import size limit.", "A resposta do GitHub excedeu o limite de importação.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, length);
}

async function api<T>(url: string, schema: z.ZodType<T>): Promise<T> {
  const bytes = await download(url, 8 * 1024 * 1024);
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw sourceFailure("GitHub returned invalid JSON.", "O GitHub retornou JSON inválido.");
  }
  const result = schema.safeParse(data);
  if (!result.success) throw sourceFailure("GitHub returned an unexpected response.", "O GitHub retornou uma resposta inesperada.");
  return result.data;
}

const snapshots = new Map<string, { expires: number; repository: Promise<RepositorySource> }>();

export async function githubRepository(location: string, directory: string, branch: string, refresh: boolean): Promise<RepositorySource> {
  const match = /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100})\/?$/i.exec(location);
  const name = match?.[2]?.replace(/\.git$/i, "");
  if (!match || !name || name === "." || name === "..") {
    throw sourceFailure("Enter a public https://github.com/owner/repository URL.", "Informe uma URL pública https://github.com/proprietário/repositório.");
  }
  const slug = `${match[1]}/${name}`.toLowerCase();
  const folder = sourceParts(directory).join("/");
  const key = JSON.stringify([slug, folder, branch]);
  const existing = snapshots.get(key);
  if (!refresh && existing && existing.expires > Date.now()) return existing.repository;
  const repository = loadSnapshot(slug, folder, branch);
  if (snapshots.size >= 16) snapshots.delete(snapshots.keys().next().value!);
  snapshots.set(key, { expires: Date.now() + 5 * 60_000, repository });
  try {
    return await repository;
  } catch (error) {
    if (snapshots.get(key)?.repository === repository) snapshots.delete(key);
    throw error;
  }
}

async function loadSnapshot(slug: string, directory: string, requestedBranch: string): Promise<RepositorySource> {
  const base = `https://api.github.com/repos/${slug}`;
  const branch = requestedBranch || (await api(base, defaultBranch)).default_branch;
  const branchPath = sourceParts(branch).map(encodeURIComponent).join("/");
  const commit = (await api(`${base}/git/ref/heads/${branchPath}`, ref)).object.sha;
  const listing = await api(`${base}/git/trees/${commit}?recursive=1`, tree);
  if (listing.truncated) throw sourceFailure("GitHub truncated the tree. Use a local checkout for this repository.", "O GitHub truncou a árvore. Use uma cópia local deste repositório.");
  const prefix = directory ? `${directory}/` : "";
  const files = new Map(listing.tree.filter((entry) =>
    entry.type === "blob" && ["100644", "100755"].includes(entry.mode) && entry.path.startsWith(prefix) &&
    /\.(png|json)$/i.test(entry.path),
  ).map((entry) => [sourceParts(entry.path).join("/"), entry]));
  return {
    identity: `https://github.com/${slug}`, branch, commit, files: [...files.keys()].sort(),
    async read(file, limit) {
      const entry = files.get(file);
      if (!entry || entry.size === undefined || entry.size > limit) {
        throw sourceFailure("The GitHub file is missing or exceeds the size limit.", "O arquivo do GitHub está ausente ou excede o limite de tamanho.");
      }
      const uri = sourceParts(file).map(encodeURIComponent).join("/");
      const bytes = await download(`https://raw.githubusercontent.com/${slug}/${commit}/${uri}`, limit);
      const objectId = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (bytes.length !== entry.size || objectId !== entry.sha) {
        throw sourceFailure("GitHub bytes differ from the pinned Git object. For Git LFS assets use a local directory with LFS materialised.", "Os bytes do GitHub diferem do objeto Git. Para assets Git LFS, use um diretório local com os arquivos LFS baixados.");
      }
      return bytes;
    },
  };
}
