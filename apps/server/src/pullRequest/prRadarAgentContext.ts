import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PrRadarRunInfo } from "@t3tools/contracts";
import * as Path from "effect/Path";

const RUN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RUN_FILES = 2_000;
const RunRecord = Schema.Struct({
  runId: Schema.String,
  startedAt: Schema.String,
  workflow: Schema.String,
  repositoryStatus: Schema.String,
  result: Schema.String,
  target: Schema.Struct({
    repository: Schema.optional(Schema.NullOr(Schema.String)),
    pullRequest: Schema.optional(Schema.NullOr(Schema.Number)),
    jiraKey: Schema.optional(Schema.NullOr(Schema.String)),
    branch: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  session: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        client: Schema.optional(Schema.NullOr(Schema.String)),
        id: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const decodeRunRecord = Schema.decodeUnknownOption(Schema.fromJsonString(RunRecord));

/** Raised when the environment's Agent Context checkout cannot be read. */
export class PrRadarAgentContextError extends Schema.TaggedError<PrRadarAgentContextError>()(
  "PrRadarAgentContextError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The Agent Context run records could not be read.";
  }
}

/** Read the latest unfinished run per target from the server's Agent Context checkout. */
export const readPrRadarAgentContext = Effect.fn("PullRequestService.readPrRadarAgentContext")(
  function* (): Effect.fn.Return<
    ReadonlyArray<PrRadarRunInfo>,
    PrRadarAgentContextError,
    FileSystem.FileSystem | Path.Path
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* HostProcess.HomeDirectory;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const evidenceRoot = path.join(
      environment["AGENT_CONTEXT_LOGS"] ?? path.join(home, "agent-context-logs"),
      "logs",
      "Development",
    );
    const legacyRoot = path.join(home, "agent-context", "logs", "Development");
    const logsRoot = (yield* fileSystem
      .exists(evidenceRoot)
      .pipe(Effect.orElseSucceed(() => false)))
      ? evidenceRoot
      : legacyRoot;
    // Agent Context is optional: no checkout means no runs, not an error.
    if (!(yield* fileSystem.exists(logsRoot).pipe(Effect.orElseSucceed(() => false)))) return [];
    const entries = yield* fileSystem
      .readDirectory(logsRoot, { recursive: true })
      .pipe(Effect.mapError((cause) => new PrRadarAgentContextError({ cause })));
    const files = entries
      .filter((entry) => /(?:^|[\\/])runs[\\/][^\\/]+\.json$/i.test(entry))
      .sort((a, b) => path.basename(b).localeCompare(path.basename(a)))
      .slice(0, MAX_RUN_FILES);
    const now = yield* Clock.currentTimeMillis;
    const latest = new Map<string, { readonly at: number; readonly row: PrRadarRunInfo | null }>();
    for (const file of files) {
      const text = yield* fileSystem.readFileString(path.join(logsRoot, file)).pipe(Effect.option);
      if (text._tag === "None") continue;
      const record = decodeRunRecord(text.value);
      if (record._tag === "None") {
        continue;
      }
      const startedAt = Date.parse(record.value.startedAt);
      if (!Number.isFinite(startedAt) || now - startedAt > RUN_WINDOW_MS) continue;
      const target = record.value.target;
      const repo = target.repository?.toLowerCase() ?? "";
      const identifier =
        target.pullRequest ?? target.jiraKey ?? target.branch ?? record.value.runId;
      const key = `${repo}|${identifier}`;
      if ((latest.get(key)?.at ?? -1) >= startedAt) continue;
      latest.set(key, {
        at: startedAt,
        row:
          record.value.repositoryStatus === "repository-complete"
            ? null
            : {
                runId: record.value.runId,
                repo: target.repository ?? null,
                pr: target.pullRequest ?? null,
                jiraKey: target.jiraKey ?? null,
                branch: target.branch ?? null,
                workflow: record.value.workflow,
                status: record.value.result,
                startedAt: record.value.startedAt,
                client: record.value.session?.client ?? null,
                sessionId: record.value.session?.id ?? null,
              },
      });
    }
    return [...latest.values()].sort((a, b) => b.at - a.at).flatMap(({ row }) => row ?? []);
  },
);
