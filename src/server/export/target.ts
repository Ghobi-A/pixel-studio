import type { Manifest, ManifestEntry } from "@/contracts";
import type { LocalizedText } from "@/i18n/locales";
import type { PackageFile } from "./package";

export interface RepositoryOrigin {
  /** Source metadata anchor (e.g. [123.5, 216]) and frame size of the imported sheet. */
  anchor: [number, number] | null;
  frame: [number, number] | null;
}

export interface TargetInput {
  manifest: Manifest;
  sourceFiles: readonly PackageFile[];
  selected: ReadonlySet<string>;
  /** Clips generated from a repository-imported base, with the base's native (possibly fractional) anchor when known. */
  repositoryDerivedClips?: ReadonlyMap<string, RepositoryOrigin>;
  projectName: string;
  workDir: string;
  python: string;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface ExportTarget {
  problem(entry: ManifestEntry): LocalizedText | null;
  build(input: TargetInput): PackageFile[] | Promise<PackageFile[]>;
}
