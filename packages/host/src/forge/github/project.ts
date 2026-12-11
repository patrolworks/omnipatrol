/** The GitHub Project that mirrors the board. It shows where each card is and takes a move as a request. */

import type { Issues, Mirror, MirrorColumn, MirrorItem } from "../ports.ts";
import { API, COLUMNS, ForgeDenied, ForgeError } from "./errors.ts";
import { asList, asRecord, graphql } from "./graphql.ts";
import { type FetchLike, jsonValue, nextLink, send } from "./http.ts";

const ITEMS = `query($id: ID!, $after: String) { node(id: $id) { ... on ProjectV2 { items(first: 100, after: $after) {
 pageInfo { hasNextPage endCursor } nodes { id type
 fieldValues(first: 50) { nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2SingleSelectField { id } } } } }
 content { __typename ... on Issue { number title body state updatedAt repository { nameWithOwner } labels(first: 100) { nodes { name } } } } } } } } }`;
const PROJECT = `query($owner: String!, $number: Int!, $field: String!) { repositoryOwner(login: $owner) {
 __typename login ... on User { projectV2(number: $number) { id field(name: $field) { ... on ProjectV2SingleSelectField { id options { id name } } } } }
 ... on Organization { projectV2(number: $number) { id field(name: $field) { ... on ProjectV2SingleSelectField { id options { id name } } } } } } }`;
const STATUS = `query($id: ID!, $name: String!) { node(id: $id) { ... on ProjectV2Item { fieldValueByName(name: $name) {
 ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt } } } } }`;
const SET_STATUS = `mutation SetStatus($project: ID!, $item: ID!, $field: ID!, $option: String!) {
 updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }`;
const ADD = `mutation AddItem($project: ID!, $content: ID!) {
 addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`;

type ProjectRef = {
  project_id: string;
  field_id: string;
  options: Record<string, string>;
  items_path: string;
};

export type ProjectOptions = {
  owner: string;
  number: number;
  stageField: string;
  repositories: readonly string[];
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
};

export class GitHubProject implements Mirror {
  private ref: ProjectRef | null = null;
  private readonly unread = new Set<string>();
  private readonly log: (message: string) => void;
  private readonly repos: ReadonlySet<string>;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly projectToken: string,
    /** For the issue behind an item the project token cannot read, and the id of one to add. */
    private readonly issues: Issues & { nodeId(repo: string, number: number): Promise<string> },
    private readonly options: ProjectOptions,
  ) {
    this.repos = new Set(options.repositories);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? (() => {});
  }

  private async resolve(): Promise<ProjectRef> {
    if (this.ref) return this.ref;
    const { owner, number, stageField } = this.options;
    const data = await this.query(PROJECT, { owner, number, field: stageField });
    const found = asRecord(data.repositoryOwner);
    const project = asRecord(found.projectV2);
    const field = asRecord(project.field);
    if (!project.id || !field.id)
      throw new ForgeError(`project ${owner}/${number} or its field ${JSON.stringify(stageField)} was not found`);
    const options = Object.fromEntries(
      asList(field.options).map((option) => [String(asRecord(option).name), String(asRecord(option).id)]),
    );
    const missing = COLUMNS.filter((column) => !(column in options));
    if (missing.length > 0)
      throw new ForgeError(`field ${JSON.stringify(stageField)} is missing options: ${missing.join(", ")}`);
    const kind = found.__typename === "Organization" ? "orgs" : "users";
    this.ref = {
      project_id: String(project.id),
      field_id: String(field.id),
      options: Object.fromEntries(COLUMNS.map((column) => [column, options[column] ?? ""])),
      items_path: `/${kind}/${String(found.login)}/projectsV2/${number}/items`,
    };
    return this.ref;
  }

  async listItems(): Promise<MirrorItem[]> {
    const ref = await this.resolve();
    const out: MirrorItem[] = [];
    let after: string | null = null;
    let links: Record<string, [string, number]> | null = null;
    for (;;) {
      const data = await this.query(ITEMS, { id: ref.project_id, after });
      const page = asRecord(asRecord(data.node).items);
      for (const node of asList(page.nodes).map(asRecord)) {
        const content = asRecord(node.content);
        if (Object.keys(content).length === 0 && node.type !== "DRAFT_ISSUE" && node.type !== "PULL_REQUEST") {
          links = links ?? (await this.itemLinks(ref));
          const hidden = await this.hiddenItem(node, ref, links);
          if (hidden) out.push(hidden);
          continue;
        }
        const repo = String(asRecord(content.repository).nameWithOwner ?? "");
        if (content.__typename !== "Issue" || !this.repos.has(repo)) continue;
        out.push({
          item_id: String(node.id),
          repo,
          issue_number: Number(content.number),
          column: statusOf(node, ref),
          open: content.state === "OPEN",
        });
      }
      const info = asRecord(page.pageInfo);
      if (!info.hasNextPage) return out;
      after = String(info.endCursor ?? "");
    }
  }

  async addItem(repo: string, number: number): Promise<string> {
    const ref = await this.resolve();
    const content = await this.issues.nodeId(repo, number);
    const data = await this.query(ADD, { project: ref.project_id, content }).catch((exc: unknown) => {
      // A token with only the `project` scope does not see the issues of a private repository.
      if (!(exc instanceof ForgeDenied) || !exc.message.includes("Could not resolve to a node")) throw exc;
      throw new ForgeDenied(
        `the project token cannot see ${repo}#${number}: add it to project ${this.options.number} by hand, or turn on the project's Auto-add workflow`,
      );
    });
    const id = String(asRecord(asRecord(data.addProjectV2ItemById).item).id ?? "");
    if (!id) throw new ForgeError(`${repo}#${number} could not be added to the project`);
    return id;
  }

  async column(itemId: string): Promise<MirrorColumn> {
    const data = await this.query(STATUS, { id: itemId, name: this.options.stageField });
    const value = asRecord(asRecord(data.node).fieldValueByName);
    return { column: String(value.name ?? ""), revision: String(value.updatedAt ?? "") };
  }

  async setColumn(itemId: string, target: string): Promise<void> {
    const ref = await this.resolve();
    await this.query(SET_STATUS, {
      project: ref.project_id,
      item: itemId,
      field: ref.field_id,
      option: ref.options[target],
    });
  }

  private query(query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
    return graphql(this.fetchImpl, query, this.projectToken, variables);
  }

  private async itemLinks(ref: ProjectRef): Promise<Record<string, [string, number]>> {
    const out: Record<string, [string, number]> = {};
    let after: string | null = null;
    for (;;) {
      const params: Record<string, string> = { per_page: "100" };
      if (after) params.after = after;
      const response = await send(this.fetchImpl, "GET", ref.items_path, this.projectToken, { params });
      for (const row of asList(await jsonValue(response))) {
        const content = asRecord(row.content);
        const repo = String(content.repository_url ?? "").replace(`${API}/repos/`, "");
        if (row.content_type === "Issue" && repo && content.number != null)
          out[String(row.node_id)] = [repo, Number(content.number)];
      }
      after = nextLink(response.headers.get("link"));
      if (!after) return out;
    }
  }

  private async hiddenItem(
    node: Record<string, unknown>,
    ref: ProjectRef,
    links: Record<string, [string, number]>,
  ): Promise<MirrorItem | null> {
    const link = links[String(node.id)];
    if (!link) {
      // Said once. It stays listed, so that no card is taken for removed from the board.
      const id = String(node.id);
      if (!this.unread.has(id)) this.log(`the project token cannot tell which issue the card ${id} is: left alone`);
      this.unread.add(id);
      return { item_id: id, repo: "", issue_number: 0, column: null, open: false };
    }
    const [repo, number] = link;
    if (!this.repos.has(repo)) return null;
    const issue = await this.issues.get(repo, number);
    if (!issue) throw new ForgeError(`${repo}#${number} is not an issue of this repository any more`);
    return { item_id: String(node.id), repo, issue_number: number, column: statusOf(node, ref), open: issue.open };
  }
}

function statusOf(node: Record<string, unknown>, ref: ProjectRef): string | null {
  if ("fieldValues" in node) {
    for (const value of asList(asRecord(node.fieldValues).nodes)) {
      if (asRecord(value.field).id === ref.field_id) return String(value.name);
    }
    return null;
  }
  const value = asRecord(node.fieldValueByName);
  return value.name == null ? null : String(value.name);
}
