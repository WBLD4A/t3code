import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { readPrRadarAgentContext } from "./prRadarAgentContext.ts";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function run(input: {
  readonly runId: string;
  readonly daysAgo: number;
  readonly pullRequest?: number;
  readonly jiraKey?: string;
  readonly repositoryStatus?: string;
}) {
  return JSON.stringify({
    runId: input.runId,
    startedAt: isoAt(NOW - input.daysAgo * DAY),
    workflow: "task-delivery-controller",
    repositoryStatus: input.repositoryStatus ?? "in-progress",
    result: "running",
    target: {
      repository: "Acme/App",
      pullRequest: input.pullRequest ?? null,
      jiraKey: input.jiraKey ?? null,
      branch: null,
    },
    session: { client: "claude", id: `session-${input.runId}` },
  });
}

// TP-005 variants: the newest unfinished run per target, the 30-day window, a finished
// target, a malformed record, and a missing checkout.
it.layer(NodeServices.layer)("readPrRadarAgentContext", (it) => {
  it.effect("keeps the newest unfinished run per target within 30 days", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-radar-runs-" });
      const runs = path.join(root, "logs", "Development", "Acme__App", "runs");
      yield* fs.makeDirectory(runs, { recursive: true });
      const files: Record<string, string> = {
        "a-old.json": run({ runId: "older", daysAgo: 3, pullRequest: 7 }),
        "b-new.json": run({ runId: "newer", daysAgo: 1, pullRequest: 7 }),
        "c-expired.json": run({ runId: "expired", daysAgo: 31, pullRequest: 8 }),
        "d-done-old.json": run({ runId: "started", daysAgo: 4, jiraKey: "OPN-1" }),
        "e-done.json": run({
          runId: "finished",
          daysAgo: 2,
          jiraKey: "OPN-1",
          repositoryStatus: "repository-complete",
        }),
        "f-broken.json": "{ not json",
        "g-jira.json": run({ runId: "jira", daysAgo: 0, jiraKey: "OPN-2" }),
      };
      for (const [name, contents] of Object.entries(files)) {
        yield* fs.writeFileString(path.join(runs, name), contents);
      }
      yield* fs.writeFileString(path.join(root, "logs", "Development", "notes.json"), "{}");
      yield* TestClock.setTime(NOW);

      const rows = yield* readPrRadarAgentContext().pipe(
        Effect.provideService(HostProcess.HomeDirectory, path.join(root, "unused-home")),
        Effect.provideService(HostProcess.Environment, { AGENT_CONTEXT_LOGS: root }),
      );

      expect(rows.map((row) => row.runId)).toEqual(["jira", "newer"]);
      expect(rows[1]).toEqual({
        runId: "newer",
        repo: "Acme/App",
        pr: 7,
        jiraKey: null,
        branch: null,
        workflow: "task-delivery-controller",
        status: "running",
        startedAt: isoAt(NOW - DAY),
        client: "claude",
        sessionId: "session-newer",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("falls back to the legacy checkout and reads no runs when neither exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-radar-home-" });
      const read = readPrRadarAgentContext().pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
      yield* TestClock.setTime(NOW);

      // Agent Context is optional: no checkout is no runs, not an error.
      expect(yield* read).toEqual([]);

      const legacy = path.join(home, "agent-context", "logs", "Development", "x", "runs");
      yield* fs.makeDirectory(legacy, { recursive: true });
      yield* fs.writeFileString(
        path.join(legacy, "run.json"),
        run({ runId: "legacy", daysAgo: 0, pullRequest: 9 }),
      );
      expect((yield* read).map((row) => row.runId)).toEqual(["legacy"]);
    }).pipe(Effect.scoped),
  );
});
