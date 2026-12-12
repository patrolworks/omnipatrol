/** What the reconciler asks the publisher to commit. The publisher is the only git writer. */

export type PatchPolicy = {
  scope: readonly string[];
  allow_protected?: readonly string[];
  max_files?: number;
};

export type CandidateRequest = {
  card_id: string;
  execution_id: string;
  repo: string;
  branch: string;
  base: string;
  title: string;
  patch: Uint8Array;
  policy: PatchPolicy;
};

export type CandidatePush = { branch: string; commit_sha: string; tree_sha: string };

export type PublishRequest = {
  repo: string;
  issue: number;
  branch?: string;
  title: string;
  commit_sha: string;
  tree_sha: string;
  expected_remote: string | null;
  body?: string;
};

export type PublishedCandidate = { commit_sha: string; tree_sha: string; pr_number: number; url?: string };

export class PatchRejected extends Error {
  readonly code: string;
  readonly paths: string[];
  constructor(code: string, paths: readonly string[] = []) {
    super(paths.length > 0 ? `${code}: ${paths.slice(0, 20).join(", ")}` : code);
    this.name = "PatchRejected";
    this.code = code;
    this.paths = [...paths];
  }
}

export class PublishConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishConflict";
  }
}

export interface Publisher {
  syncAll?(
    repos: readonly string[],
    onError?: (repo: string, message: string) => void,
    signal?: AbortSignal,
    onSynced?: (repo: string) => void,
  ): Promise<void>;
  refreshContextMirror?(repo: string, sha: string, signal: AbortSignal): Promise<void>;
  bundle?(repo: string, sha: string): Promise<Uint8Array>;
  /** The repository's own instructions at the commit, or null when it has none. */
  instructions?(repo: string, sha: string): Promise<Uint8Array | null>;
  pushCandidate(req: CandidateRequest): Promise<CandidatePush>;
  publish(req: PublishRequest): Promise<PublishedCandidate>;
  deleteBranch(repo: string, branch: string): Promise<void>;
}
