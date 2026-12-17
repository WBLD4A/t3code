import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as JiraApi from "./JiraApi.ts";

const DEFAULT_FIELDS = [
  "summary",
  "status",
  "project",
  "reporter",
  "assignee",
  "labels",
  "created",
  "updated",
  "resolutiondate",
];

const issue = (key: string, fields: Record<string, unknown> = {}) => ({
  id: `id_${key}`,
  key,
  fields: {
    summary: `Issue ${key}`,
    status: { name: "In Progress", statusCategory: { key: "indeterminate" } },
    project: { key: "ENG" },
    created: "2026-07-01T10:00:00.000+0200",
    updated: "2026-07-02T10:00:00.000+0000",
    ...fields,
  },
});

/** One search endpoint that records each body and answers with `answer`. */
function searchOnly(answer: () => Response) {
  const bodies: Array<{ fields?: ReadonlyArray<string> }> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body = request.body;
        if (body._tag === "Uint8Array") {
          bodies.push(JSON.parse(new TextDecoder().decode(body.body)));
        }
        return HttpClientResponse.fromWeb(request, answer());
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: {
        get: () =>
          Effect.succeedSome({ token: "tok", fields: { site: "acme", email: "j@acme.test" } }),
      },
    }),
  );
  const api = Effect.service(JiraApi.JiraApi).pipe(
    Effect.provide(JiraApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { api, bodies };
}

describe("JiraApi.search", () => {
  // TP-004 variant 1: explicit Radar fields are sent as given and their values decode.
  it.effect("sends the requested fields and decodes priority, type and comments", () =>
    Effect.gen(function* () {
      const comment = { comments: [{ body: "e2e evidence abc1234" }] };
      const { api, bodies } = searchOnly(() =>
        Response.json({
          issues: [
            issue("ENG-7", {
              priority: { name: "Highest" },
              issuetype: { name: "Bug" },
              comment,
            }),
          ],
        }),
      );
      const jira = yield* api;
      const fields = ["summary", "status", "priority", "issuetype", "comment"];
      const page = yield* jira.search({ jql: "key = ENG-7", limit: 5, fields });
      expect(bodies[0]?.fields).toEqual(fields);
      expect(page.issues).toHaveLength(1);
      expect(page.issues[0]?.fields.priority).toEqual({ name: "Highest" });
      expect(page.issues[0]?.fields.issuetype).toEqual({ name: "Bug" });
      expect(page.issues[0]?.fields.comment).toEqual(comment);
      expect(page.nextPageToken).toBeNull();
    }),
  );

  // TP-004 variant 2: callers that name no fields keep the default request and old payloads decode.
  it.effect("keeps the default field list when none is requested", () =>
    Effect.gen(function* () {
      const { api, bodies } = searchOnly(() => Response.json({ issues: [issue("ENG-8")] }));
      const jira = yield* api;
      const page = yield* jira.search({ jql: "project = ENG", limit: 5 });
      expect(bodies[0]?.fields).toEqual(DEFAULT_FIELDS);
      expect(page.issues[0]?.key).toBe("ENG-8");
      expect(page.issues[0]?.fields.priority).toBeUndefined();
    }),
  );

  // TP-004 variant 3: a server failure surfaces as the tracker's own typed error.
  it.effect("reports a server failure as a failed Jira search", () =>
    Effect.gen(function* () {
      const { api } = searchOnly(() =>
        Response.json({ errorMessages: ["Internal error"] }, { status: 500 }),
      );
      const jira = yield* api;
      const error = yield* jira
        .search({ jql: "project = ENG", limit: 5, fields: ["priority"] })
        .pipe(Effect.flip);
      expect(error._tag).toBe("IssueTrackerError");
      expect(error.reason).toBe("failed");
      expect(error.status).toBe(500);
    }),
  );

  // The HTTP status lets a caller tell a refused query from an outage.
  it.effect.each([
    { status: 400, reason: "failed", carried: 400 },
    { status: 404, reason: "not-found", carried: 404 },
    { status: 401, reason: "unauthenticated", carried: undefined },
    { status: 429, reason: "rate-limited", carried: undefined },
  ])("carries the HTTP status of a $status answer", ({ status, reason, carried }) =>
    Effect.gen(function* () {
      const { api } = searchOnly(() =>
        Response.json({ errorMessages: ["An issue with key 'UTF-8' does not exist"] }, { status }),
      );
      const jira = yield* api;
      const error = yield* jira.search({ jql: "key = UTF-8", limit: 5 }).pipe(Effect.flip);
      expect(error.reason).toBe(reason);
      expect(error.status).toBe(carried);
    }),
  );
});
