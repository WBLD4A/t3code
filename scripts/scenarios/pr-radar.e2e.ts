import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { expect } from "e2e";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { ScenarioError } from "./shell.ts";
import { prepareHome, SCENARIO_MACHINE_ENV, start } from "./start-app.ts";
import { runPromise, test, WEB } from "./t3.ts";

const HOME = `${T3_HOME}-pr-radar`;
const upstream = String.raw`
const fetchActual = globalThis.fetch;
const viewer = { id: 314, login: "scenario-user" };
const empty = { nodes: [] };
const row = {
  id: "pr-19", number: 19, url: "https://github.com/scenario/demo/pull/19",
  title: "Repair the release workflow", isDraft: false,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
  headRefName: "fix-release", headRefOid: "a".repeat(40), baseRefName: "main",
  additions: 4, deletions: 2, repository: { nameWithOwner: "scenario/demo" },
  author: viewer, reviewDecision: null, mergeable: "CONFLICTING",
  labels: empty, reviewRequests: empty, latestOpinionatedReviews: empty,
  latestReviews: empty, reviewThreads: empty, commits: empty,
};
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.hostname !== "api.github.com") return fetchActual(input, init);
  if (url.pathname === "/user") return Response.json(viewer);
  if (url.pathname !== "/graphql") return new Response(null, { status: 404 });
  const { variables } = await request.json();
  if (variables?.ids) return Response.json({
    data: { rateLimit: { remaining: 1000, resetAt: "2026-12-30T00:00:00Z" }, nodes: [row] },
  });
  return Response.json({
    data: { viewer, authored: { nodes: [{ id: row.id }] }, requested: empty, reviewed: empty, assigned: empty },
  });
};
`;

function startRadarServer(webOrigin: string) {
  const ready = Promise.withResolvers<{ origin: string; token: string }>();
  const server = Effect.runFork(
    Effect.gen(function* () {
      yield* prepareHome(HOME);
      const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
      const origin = `http://127.0.0.1:${port}`;
      const token = yield* Deferred.make<string>();
      const node = yield* HostProcess.ExecutablePath;
      const child = yield* start({
        cwd: APP_DIR,
        command: node,
        args: [
          `--import=data:text/javascript;base64,${Buffer.from(upstream).toString("base64")}`,
          "apps/server/src/bin.ts",
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--base-dir",
          HOME,
          "--dev-url",
          webOrigin,
        ],
        env: {
          ...SCENARIO_MACHINE_ENV,
          HOME,
          GH_TOKEN: "scenario-only-token",
          AGENT_CONTEXT_LOGS: HOME,
          T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
        },
        onLine: (line) => {
          const value = /^Token:\s*(\S+)/.exec(line)?.[1];
          return value === undefined
            ? Effect.void
            : Deferred.succeed(token, value).pipe(Effect.asVoid);
        },
      });
      const exited = child.exitCode.pipe(
        Effect.flatMap(
          (code) => new ScenarioError({ message: `Radar fixture server exited (${code}).` }),
        ),
      );
      ready.resolve({ origin, token: yield* Effect.raceFirst(Deferred.await(token), exited) });
      return yield* exited;
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NetService.layer])),
  );
  void Effect.runPromise(Fiber.join(server)).catch(ready.reject);
  return { ready: ready.promise, stop: () => Effect.runPromise(Fiber.interrupt(server)) };
}

test(
  "PR Radar opens account-wide and restores a lane after unmarking",
  WEB,
  async ({ t3, app, screen }) => {
    const server = startRadarServer(app.baseUrl ?? "");
    try {
      const { origin, token } = await server.ready;
      const { environmentId } = await runPromise(
        HttpClient.get(`${origin}/.well-known/t3/environment`).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: Schema.String })),
          ),
          Effect.provide(FetchHttpClient.layer),
        ),
      );
      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(origin);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor();

      await app.open(
        `/pull-requests?environmentId=${encodeURIComponent(environmentId)}&sort=radar`,
      );
      await screen.getByRole("link", /Repair the release workflow/).waitFor();
      await expect(screen.getByText("Jira unavailable", { exact: true })).toBeVisible();
      // List-only menus do nothing in Radar mode, so they are hidden there.
      await expect(screen.getByRole("button", "Saved pull request views")).not.toBeVisible();
      await expect(
        screen.getByText("Add this repository as a project to use checkout actions."),
      ).toBeVisible();
      await screen.getByRole("button", "Mark in progress", { exact: true }).tap();
      await screen.getByRole("button", "Remove mark", { exact: true }).waitFor();
      await app.screenshot("pr-radar-in-progress");
      await screen.getByRole("button", "Remove mark", { exact: true }).tap();
      await screen.getByRole("button", "Mark in progress", { exact: true }).waitFor();
      await app.open(`/pull-requests?environmentId=${encodeURIComponent(environmentId)}`);
      await expect(screen.getByRole("heading", "PR Radar", { exact: true })).not.toBeVisible();
      await expect(screen.getByRole("button", "Saved pull request views")).toBeVisible();

      // Switching back to Radar restores the same row with its mark removed and no error.
      await app.open(
        `/pull-requests?environmentId=${encodeURIComponent(environmentId)}&sort=radar`,
      );
      await screen.getByRole("link", /Repair the release workflow/).waitFor();
      await expect(screen.getByRole("button", "Mark in progress", { exact: true })).toBeVisible();
      await expect(screen.getByRole("alert")).not.toBeVisible();
    } finally {
      await server.stop();
    }
  },
);
