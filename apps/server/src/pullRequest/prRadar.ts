import {
  PrRadarMarks,
  PullRequestOperationError,
  type OrchestrationV2ThreadShell,
  type PrRadarSessionInfo,
  type PrRadarJiraInfo,
  type PrRadarMarkInput,
  type PrRadarSnapshot,
  type PrRadarWarning,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  applyJira,
  applyMarks,
  evidenceShaOf,
  markReport,
  resolveMarks,
  listedRuns,
  sortPrs,
} from "@t3tools/shared/prRadar";
import type { ProviderPrRadarSnapshot } from "@t3tools/source-control-core/server/PullRequestProvider";
import { JiraApi, type JiraIssue } from "@t3tools/issue-tracker-jira/server/JiraApi";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ServerConfig } from "../config.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import { readPrRadarAgentContext } from "./prRadarAgentContext.ts";
import type { SupportedProject } from "./PullRequestService.ts";

const HOST = "github.com";
const CACHE_MS = 30_000;
const OTHER_RUNS = 15;
const MarksFile = Schema.fromJsonString(Schema.Record(Schema.String, PrRadarMarks));
const decodeMarks = Schema.decodeUnknownEffect(MarksFile);
const encodeMarks = Schema.encodeEffect(MarksFile);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type RadarThreads = Effect.Effect<ReadonlyArray<OrchestrationV2ThreadShell>, object>;

const searchJira = Effect.fn("PullRequestService.searchRadarJira")(function* (
  jira: JiraApi["Service"],
  jql: string,
) {
  const issues: JiraIssue[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const result = yield* jira.search({
      jql: `${jql} ORDER BY updated DESC`,
      pageToken,
      limit: 100,
      fields: [
        "summary",
        "status",
        "assignee",
        "created",
        "updated",
        "priority",
        "issuetype",
        "comment",
      ],
    });
    issues.push(...result.issues);
    if (result.nextPageToken === null || result.nextPageToken === pageToken) break;
    pageToken = result.nextPageToken;
  }
  return issues;
});

function radarIssue(issue: JiraIssue): PrRadarJiraInfo {
  const fields = issue.fields;
  const evidenceSha = evidenceShaOf(fields.comment);
  return {
    key: issue.key,
    summary: fields.summary,
    status: fields.status.name,
    category: fields.status.statusCategory?.key ?? null,
    priority: fields.priority?.name ?? null,
    assignee: fields.assignee?.displayName ?? null,
    type: fields.issuetype?.name ?? null,
    ...(evidenceSha === undefined ? {} : { evidenceSha }),
  };
}

const readJira = Effect.fn("PullRequestService.readRadarJira")(function* (
  jira: JiraApi["Service"],
  keys: string[],
) {
  const site = yield* jira.origin;
  const requested = keys.filter((key) => /^[A-Z][A-Z0-9]+-[0-9]+$/.test(key));
  // A title token such as UTF-8 looks like a key; Jira refuses the whole query when one key
  // does not exist, so a refused batch is asked again one key at a time. Only a refused query
  // falls back: a rate limit, a missing tool or a sign-in problem still fails the read, and so
  // does an outage, which refuses every key.
  const refused = (error: { readonly reason: string }) =>
    error.reason === "failed" || error.reason === "not-found";
  const linkedRead =
    requested.length === 0
      ? Effect.succeed([])
      : searchJira(jira, `key in (${requested.join(",")})`).pipe(
          Effect.catchIf(refused, (batchError) =>
            Effect.forEach(
              requested,
              (key) =>
                searchJira(jira, `key = ${key}`).pipe(
                  Effect.map(Option.some),
                  Effect.catchIf(refused, () => Effect.succeed(Option.none())),
                ),
              { concurrency: 4 },
            ).pipe(
              Effect.flatMap((pages) =>
                pages.some(Option.isSome)
                  ? Effect.succeed(pages.flatMap((page) => Option.getOrElse(page, () => [])))
                  : Effect.fail(batchError),
              ),
            ),
          ),
        );
  const [linked, active] = yield* Effect.all(
    [linkedRead, searchJira(jira, "assignee = currentUser() AND statusCategory = 'In Progress'")],
    { concurrency: 2 },
  );
  const inProgress = active.map(radarIssue);
  const byKey = Object.fromEntries(
    [...linked.map(radarIssue), ...inProgress].map((issue) => [issue.key, issue]),
  );
  return { site, byKey, inProgress };
});

export const makePrRadar = Effect.fn("PullRequestService.makePrRadar")(function* (
  readGitHub: (cwd: string) => Effect.Effect<ProviderPrRadarSnapshot, object>,
  readProjects: Effect.Effect<ReadonlyArray<SupportedProject>, object>,
  readCredential: (cwd: string) => Effect.Effect<string | null> = () => Effect.succeed(null),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const config = yield* Effect.serviceOption(ServerConfig);
  const jira = yield* Effect.serviceOption(JiraApi);
  const lock = yield* Semaphore.make(1);
  const marksPath = Option.map(config, ({ stateDir }) =>
    path.join(stateDir, "pr-radar-marks.json"),
  );
  const runsRead = readPrRadarAgentContext().pipe(
    Effect.provideService(Path.Path, path),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(HostProcess.HomeDirectory, home),
  );
  let cached:
    | { readonly value: PrRadarSnapshot; readonly cwd: string; readonly credential: string }
    | undefined;

  type MarksRead = {
    readonly marks: typeof MarksFile.Type;
    /** `corrupt` may be rewritten by the next mark; `unreadable` may still hold valid marks. */
    readonly state: "ok" | "corrupt" | "unreadable";
  };
  const readMarks = Effect.fnUntraced(function* (): Effect.fn.Return<MarksRead> {
    if (Option.isNone(marksPath)) return { marks: {}, state: "ok" };
    const file = marksPath.value;
    const text = yield* fs.exists(file).pipe(
      Effect.flatMap((exists) => (exists ? fs.readFileString(file) : Effect.succeed("{}"))),
      Effect.option,
    );
    if (Option.isNone(text)) return { marks: {}, state: "unreadable" };
    return yield* decodeMarks(text.value).pipe(
      Effect.map((marks): MarksRead => ({ marks, state: "ok" })),
      Effect.catch(() =>
        decodeJson(text.value).pipe(
          // JSON that parses but does not match may still hold other accounts' marks: keep it.
          Effect.as<MarksRead>({ marks: {}, state: "unreadable" }),
          Effect.orElseSucceed((): MarksRead => ({ marks: {}, state: "corrupt" })),
        ),
      ),
    );
  });
  const writeMarks = Effect.fn("PullRequestService.writeRadarMarks")(function* (
    marks: typeof MarksFile.Type,
  ) {
    if (Option.isNone(marksPath)) {
      return yield* new PullRequestOperationError({
        operation: "radarMark",
        detail: "PR Radar storage is unavailable.",
      });
    }
    const contents = yield* encodeMarks(marks);
    yield* writeFileStringAtomically({ filePath: marksPath.value, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );
  });
  const markKey = (login: string) => `${HOST}/${login.toLowerCase()}`;

  const snapshot = Effect.fn("PullRequestService.radarSnapshot")(function* (
    refresh: boolean,
    threads: RadarThreads,
    allowStale: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const projects = yield* readProjects.pipe(Effect.orElseSucceed(() => []));
    const githubProjects = projects.filter((project) => project.host === HOST);
    const cwd = githubProjects[0]?.project.workspaceRoot ?? home;
    const credential = yield* readCredential(cwd);
    if (cached?.cwd !== cwd || cached.credential !== credential) cached = undefined;
    let base = cached?.value;
    if (
      refresh ||
      base === undefined ||
      base.githubStale === true ||
      now - base.fetchedAt >= CACHE_MS
    ) {
      const github = yield* Effect.result(readGitHub(cwd));
      if (Result.isFailure(github)) {
        if (base === undefined || !allowStale) {
          return yield* new PullRequestOperationError({
            operation: allowStale ? "radarSnapshot" : "radarMark",
            detail: "Could not read open pull requests from GitHub.",
          });
        }
        base = { ...base, githubStale: true };
      } else {
        const errors: string[] = [];
        const { login, prs } = github.success;
        const keys = [...new Set(prs.flatMap((row) => row.jiraKey ?? []))];
        const [jiraResult, runs] = yield* Effect.all(
          [
            Option.match(jira, {
              onNone: () => Effect.succeed(null),
              onSome: (api) => Effect.result(readJira(api, keys)),
            }),
            Effect.result(runsRead),
          ],
          { concurrency: "unbounded" },
        );
        const jiraData =
          jiraResult !== null && Result.isSuccess(jiraResult) ? jiraResult.success : null;
        const jiraState =
          jiraData !== null
            ? "ok"
            : jiraResult === null ||
                (Result.isFailure(jiraResult) && jiraResult.failure.reason === "unauthenticated")
              ? "unavailable"
              : "error";
        const warnings: PrRadarWarning[] = [];
        if (github.success.truncated === true) {
          warnings.push("github-truncated");
          errors.push("GitHub may have more open pull requests than PR Radar lists.");
        }
        if (Result.isFailure(runs)) {
          warnings.push("runs-unavailable");
          errors.push("Agent Context run records are unavailable.");
        }
        const indexedProjects = new Map(
          githubProjects.map((project) => [project.repository.toLowerCase(), project]),
        );
        const issueMap = jiraData?.byKey ?? {};
        const listed = Result.isSuccess(runs) ? runs.success : [];
        base = {
          fetchedAt: now,
          login,
          prs: sortPrs(
            prs.map((row) => applyJira(row, issueMap)),
            issueMap,
          ).map((row) => ({
            ...row,
            projectId: indexedProjects.get(row.repo.toLowerCase())?.project.id,
          })),
          jira: issueMap,
          jiraInProgress: jiraData?.inProgress ?? [],
          jiraSite: jiraData?.site ?? null,
          jiraState,
          sessions: [],
          sessionsState: "unavailable",
          runs: listedRuns(prs, listed, OTHER_RUNS),
          errors,
          warnings,
        };
      }
      if (credential !== null) cached = { value: base, cwd, credential };
    }
    const [sessions, marksRead] = yield* Effect.all([Effect.result(threads), readMarks()], {
      concurrency: "unbounded",
    });
    const marks = marksRead.marks;
    const active = Result.isSuccess(sessions)
      ? [...sessions.success]
          .filter((thread) => thread.archivedAt === null)
          .sort((a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt))
      : [];
    const projectRoots = new Map(
      projects.map(({ project }) => [project.id, project.workspaceRoot]),
    );
    const rows = active
      .flatMap<PrRadarSessionInfo>((thread) => {
        const info = {
          id: thread.id,
          title: thread.title,
          cwd: thread.worktreePath ?? projectRoots.get(thread.projectId) ?? "",
          isRunning: thread.activeRunId !== null,
          lastActivityAt: DateTime.formatIso(thread.updatedAt),
          link: null,
        };
        const links = threadPullRequestsOf(thread);
        return links.length === 0
          ? [{ ...info, repo: null, prNumber: null }]
          : links
              .filter((link) => link.host === HOST)
              .map((link) => ({
                ...info,
                repo: link.repository,
                prNumber: link.number,
              }));
      })
      .slice(0, 500);
    return {
      data: {
        ...base,
        sessions: rows,
        sessionsState: Result.isSuccess(sessions) ? ("ok" as const) : ("error" as const),
        prs: applyMarks(base.prs, marks[markKey(base.login)] ?? {}).rows,
        ...(marksRead.state === "ok"
          ? {}
          : {
              errors: [...base.errors, "PR Radar marks could not be read."],
              warnings: [...(base.warnings ?? []), "marks-unreadable" as const],
            }),
      },
      marks,
      marksState: marksRead.state,
    };
  });

  return {
    radarSnapshot: (input: { readonly refresh?: boolean | undefined }, threads: RadarThreads) =>
      lock.withPermit(
        snapshot(input.refresh === true, threads, true).pipe(Effect.map(({ data }) => data)),
      ),
    radarMark: (input: PrRadarMarkInput, threads: RadarThreads) =>
      lock.withPermit(
        Effect.gen(function* () {
          const { data, marks, marksState } = yield* snapshot(true, threads, false);
          // A corrupt file is rewritten; one that could not be read may hold other accounts' marks.
          if (marksState === "unreadable") {
            return yield* new PullRequestOperationError({
              operation: "radarMark",
              detail: "Could not read PR Radar marks.",
            });
          }
          const key = markKey(data.login);
          const previous = marks[key] ?? {};
          const next = { ...applyMarks(data.prs, previous).marks };
          const targets = resolveMarks(input.prs, data.prs).map((target) => {
            if ("error" in target) return target;
            const expected = input.expectedUpdates?.[target.row.id];
            return expected === undefined || expected === target.row.updatedAt
              ? target
              : {
                  ref: target.ref,
                  error: "the pull request changed; refresh Radar before marking it",
                };
          });
          for (const target of targets) {
            if ("error" in target) continue;
            if (!input.inProgress) delete next[target.row.id];
            else if (target.row.lane !== "onhold") next[target.row.id] = target.row.updatedAt;
          }
          const placed = applyMarks(data.prs, next);
          if (
            Object.keys(previous).length !== Object.keys(placed.marks).length ||
            Object.entries(placed.marks).some(([id, at]) => previous[id] !== at)
          ) {
            yield* writeMarks({ ...marks, [key]: placed.marks }).pipe(
              Effect.mapError(
                () =>
                  new PullRequestOperationError({
                    operation: "radarMark",
                    detail: "Could not save PR Radar marks.",
                  }),
              ),
            );
          }
          return {
            snapshot: { ...data, prs: placed.rows },
            report: markReport(targets, placed.rows, input.inProgress),
          };
        }),
      ),
  };
});
