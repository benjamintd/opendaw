/** What was deployed (PRD 0017 §3.7). `scripts/deploy-site.mjs` passes it as the `BUILD_INFO` variable. */

export interface DawDownload {
  /** Rust target triple. */
  target: string;
  /** Path on this site. */
  path: string;
  sha256: string;
  bytes: number;
}

export interface BuildInfo {
  build_id: string;
  /** Hash of the plugin catalog, as `daw inspect plugins` prints it. Null on a local server. */
  catalog_hash: string | null;
  downloads: DawDownload[];
}

const LOCAL: BuildInfo = { build_id: "dev", catalog_hash: null, downloads: [] };

export function buildInfo(env: Env): BuildInfo {
  const json = env.BUILD_INFO as string;
  return json ? (JSON.parse(json) as BuildInfo) : LOCAL;
}

/** The part that goes into sync answers. */
export function buildVersion(env: Env): Pick<BuildInfo, "build_id" | "catalog_hash"> {
  const { build_id, catalog_hash } = buildInfo(env);
  return { build_id, catalog_hash };
}
