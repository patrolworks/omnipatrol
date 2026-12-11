/** A deploys row becomes the status the console shows; a card with no row has none. */

import { expect, test } from "bun:test";
import type { DeployRow } from "../store/deploys.ts";
import { deployOf } from "./deploy.ts";

const row = (state: DeployRow["state"], over: Partial<DeployRow> = {}): DeployRow => ({
  card_id: "P-1",
  sha: "a".repeat(40),
  request_id: "dep-1",
  state,
  confirm: false,
  requested_by: "alice",
  requested_at: 10,
  finished_at: null,
  message: null,
  ...over,
});

test("no row is none, with an empty message and no commit", async () => {
  expect(deployOf(null)).toEqual({ status: "none", message: "", sha: null, at: null });
});

test("a request still out is requested, dated by when it was asked", async () => {
  expect(deployOf(row("requested"))).toEqual({ status: "requested", message: "", sha: "a".repeat(40), at: 10 });
});

test("each answer keeps its message and is dated by when it came", async () => {
  const done = { finished_at: 20, message: "why" };
  expect(deployOf(row("ok", done))).toMatchObject({ status: "ok", message: "why", at: 20 });
  expect(deployOf(row("needs_confirm", done))).toMatchObject({ status: "confirm", message: "why", at: 20 });
  expect(deployOf(row("failed", done))).toMatchObject({ status: "failed", message: "why", at: 20 });
});
