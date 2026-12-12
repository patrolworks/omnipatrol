/** In-memory publisher. The sha is the execution id, so a retry pushes the same commit. */

import {
  type CandidatePush,
  type CandidateRequest,
  PatchRejected,
  PublishConflict,
  type PublishedCandidate,
  type PublishRequest,
} from "@omnipatrol/host";
import { sha256Hex } from "@omnipatrol/kernel";
import type { FakeForge } from "./github.ts";

export class FakePublisher {
  readonly refreshed: [string, string][] = [];
  readonly pushes: CandidateRequest[] = [];
  readonly publishes: PublishRequest[] = [];
  readonly deleted: string[] = [];
  active = 0;
  max_active = 0;
  private fails: [string, Error][] = [];

  constructor(private readonly forge: FakeForge) {}

  /** What the repository holds as its own instructions, per repository. A test sets it; none by default. */
  readonly instructionFiles = new Map<string, Uint8Array>();
  instructionReads = 0;

  async instructions(repo: string, _sha: string): Promise<Uint8Array | null> {
    this.instructionReads += 1;
    return this.instructionFiles.get(repo) ?? null;
  }

  async bundle(_repo: string, _sha: string): Promise<Uint8Array> {
    return new Uint8Array();
  }

  failNext(op: string, exc: Error): void {
    this.fails.push([op, exc]);
  }

  async refreshContextMirror(repo: string, sha: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.maybe("refresh");
    this.refreshed.push([repo, sha]);
  }

  async pushCandidate(req: CandidateRequest): Promise<CandidatePush> {
    this.maybe("push");
    this.active += 1;
    this.max_active = Math.max(this.max_active, this.active);
    await sleep(0.01);
    this.active -= 1;
    this.pushes.push(req);
    if (new TextDecoder().decode(req.patch).trim().length === 0) throw new PatchRejected("empty");
    const sha = sha256Hex(new TextEncoder().encode(req.execution_id)).slice(0, 40);
    this.forge.branches.set(`${req.repo}\0${req.branch}`, sha);
    const tree = sha256Hex(concat(new TextEncoder().encode("tree"), req.patch)).slice(0, 40);
    return { branch: req.branch, commit_sha: sha, tree_sha: tree };
  }

  async publish(req: PublishRequest): Promise<PublishedCandidate> {
    this.maybe("publish");
    this.publishes.push(req);
    const branch = `patrol/issue-${req.issue}`;
    const remote = this.forge.branches.get(`${req.repo}\0${branch}`) ?? null;
    if (remote != null && remote !== req.expected_remote && remote !== req.commit_sha)
      throw new PublishConflict("moved");
    this.forge.branches.set(`${req.repo}\0${branch}`, req.commit_sha);
    const pr = await this.forge.ensureDraftPr(req.repo, branch, "main", req.title, req.body ?? "");
    this.forge.setPr(pr.number, { head_sha: req.commit_sha });
    return { commit_sha: req.commit_sha, tree_sha: req.tree_sha, pr_number: pr.number };
  }

  async deleteBranch(repo: string, branch: string): Promise<void> {
    this.maybe("delete");
    this.deleted.push(branch);
    this.forge.branches.delete(`${repo}\0${branch}`);
  }

  private maybe(op: string): void {
    const index = this.fails.findIndex(([name]) => name === op);
    if (index < 0) return;
    const row = this.fails[index];
    this.fails.splice(index, 1);
    if (row) throw row[1];
  }
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length);
  out.set(left);
  out.set(right, left.length);
  return out;
}

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}
