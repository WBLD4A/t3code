import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";

/** Who must act next on an open pull request, in display order. */
export const PrRadarLane = Schema.Literals([
  "blocked",
  "action",
  "inprogress",
  "ready",
  "waiting",
  "draft",
  "onhold",
]);
export type PrRadarLane = typeof PrRadarLane.Type;

/** How the GitHub account relates to the pull request. */
export const PrRadarRole = Schema.Literals(["author", "reviewer", "assignee"]);
export type PrRadarRole = typeof PrRadarRole.Type;

/** The head commit's combined check state. */
export const PrRadarCi = Schema.Literals(["success", "failure", "pending", "none"]);
export type PrRadarCi = typeof PrRadarCi.Type;

/** The state of one optional Radar source. */
export const PrRadarSourceState = Schema.Literals(["ok", "unavailable", "error"]);
export type PrRadarSourceState = typeof PrRadarSourceState.Type;

/** Jira metadata shown on a Radar card. */
export const PrRadarJiraInfo = Schema.Struct({
  key: Schema.String,
  summary: Schema.String,
  status: Schema.String,
  category: Schema.NullOr(Schema.String),
  priority: Schema.NullOr(Schema.String),
  assignee: Schema.NullOr(Schema.String),
  type: Schema.NullOr(Schema.String),
  evidenceSha: Schema.optional(Schema.String),
});
export type PrRadarJiraInfo = typeof PrRadarJiraInfo.Type;

/** A native T3 thread linked to a pull request. */
export const PrRadarSessionInfo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  cwd: Schema.String,
  repo: Schema.NullOr(Schema.String),
  prNumber: Schema.NullOr(Schema.Number),
  isRunning: Schema.Boolean,
  lastActivityAt: Schema.String,
  link: Schema.NullOr(Schema.String),
});
export type PrRadarSessionInfo = typeof PrRadarSessionInfo.Type;

/** The latest unfinished Agent Context run of one target. */
export const PrRadarRunInfo = Schema.Struct({
  runId: Schema.String,
  repo: Schema.NullOr(Schema.String),
  pr: Schema.NullOr(Schema.Number),
  jiraKey: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  workflow: Schema.String,
  status: Schema.String,
  startedAt: Schema.String,
  client: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
});
export type PrRadarRunInfo = typeof PrRadarRunInfo.Type;

/** One open pull request after Radar classification. */
export const PrRadarRow = Schema.Struct({
  id: Schema.String,
  repo: Schema.String,
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  author: Schema.String,
  role: PrRadarRole,
  isDraft: Schema.Boolean,
  lane: PrRadarLane,
  heldLane: Schema.NullOr(PrRadarLane),
  reason: Schema.String,
  ci: PrRadarCi,
  hasConflicts: Schema.Boolean,
  openThreads: Schema.Number,
  reviewers: Schema.Array(Schema.String),
  approvals: Schema.Array(Schema.String),
  changesRequestedBy: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  branch: Schema.String,
  headSha: Schema.String,
  base: Schema.String,
  additions: Schema.Number,
  deletions: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  jiraKey: Schema.NullOr(Schema.String),
  projectId: Schema.optional(ProjectId),
});
export type PrRadarRow = typeof PrRadarRow.Type;

/** A source problem that leaves the snapshot usable; `errors` says the same in words. */
export const PrRadarWarning = Schema.Literals([
  "github-truncated",
  "marks-unreadable",
  "runs-unavailable",
]);
export type PrRadarWarning = typeof PrRadarWarning.Type;

/** A complete Radar read shared by web clients and agent tools. */
export const PrRadarSnapshot = Schema.Struct({
  fetchedAt: Schema.Finite,
  githubStale: Schema.optional(Schema.Boolean),
  login: Schema.String,
  prs: Schema.Array(PrRadarRow),
  jira: Schema.Record(Schema.String, PrRadarJiraInfo),
  jiraInProgress: Schema.Array(PrRadarJiraInfo),
  jiraSite: Schema.NullOr(Schema.String),
  jiraState: PrRadarSourceState,
  sessions: Schema.Array(PrRadarSessionInfo),
  sessionsState: PrRadarSourceState,
  runs: Schema.Array(PrRadarRunInfo),
  errors: Schema.Array(Schema.String),
  warnings: Schema.optional(Schema.Array(PrRadarWarning)),
});
export type PrRadarSnapshot = typeof PrRadarSnapshot.Type;

/** Marks are keyed by `owner/repository#number` and store the PR update timestamp. */
export const PrRadarMarks = Schema.Record(Schema.String, Schema.String);
export type PrRadarMarks = typeof PrRadarMarks.Type;

/** Input for a Radar snapshot read. */
export const PrRadarSnapshotInput = Schema.Struct({
  refresh: Schema.optional(Schema.Boolean),
});
export type PrRadarSnapshotInput = typeof PrRadarSnapshotInput.Type;

/** Input for setting or clearing in-progress marks. */
export const PrRadarMarkInput = Schema.Struct({
  prs: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(100),
  ),
  inProgress: Schema.Boolean,
  expectedUpdates: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type PrRadarMarkInput = typeof PrRadarMarkInput.Type;

/** The updated snapshot and a per-reference report. */
export const PrRadarMarkResult = Schema.Struct({
  snapshot: PrRadarSnapshot,
  report: Schema.String,
});
export type PrRadarMarkResult = typeof PrRadarMarkResult.Type;
