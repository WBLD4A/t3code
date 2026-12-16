import { describe, expect, test } from "vite-plus/test";
import type { PrRadarSnapshot as Snapshot } from "@t3tools/contracts";
import {
  actionPrompt,
  applyJira,
  evidenceShaOf,
  isEvidenceStale,
  applyMarks,
  classify,
  collectPrs,
  conflictMessage,
  conflictModeOf,
  draftToggle,
  idsOf,
  isRateLimited,
  isWorkingStatus,
  jiraKeyOf,
  lonelyIssues,
  markReport,
  newConflicts,
  newlyUrgent,
  ownerSession,
  parseJiraPage,
  parseSessions,
  pauseNote,
  prIdOf,
  repoOfRemote,
  resolveMarks,
  sessionsOf,
  sortPrs,
  statusText,
  withDetails,
} from "./prRadar.ts";
import { ME, rawPr, search } from "./prRadar.test.fixtures.ts";

const CHANGES = {
  author: "alice",
  state: "CHANGES_REQUESTED",
  submittedAt: "2026-10-06T10:00:00Z",
};

describe("my pull requests", () => {
  test("a conflict blocks a ready PR, a failing CI does not, a draft stays a draft", () => {
    expect(classify(rawPr({ ci: "FAILURE" }), ME, "author")).toMatchObject({
      lane: "action",
      reason: "Review needed",
      ci: "failure",
    });
    expect(classify(rawPr({ mergeable: "CONFLICTING" }), ME, "author")).toMatchObject({
      lane: "blocked",
      reason: "Conflicts with main",
    });
    expect(classify(rawPr({ isDraft: true, ci: "FAILURE" }), ME, "author")).toMatchObject({
      lane: "draft",
      reason: "Draft · CI failing",
    });
    expect(classify(rawPr({ isDraft: true, labels: ["blocked"] }), ME, "author").lane).toBe(
      "blocked",
    );
  });

  test("the review labels decide the state of my ready PRs", () => {
    expect(classify(rawPr({ labels: ["request-changes"] }), ME, "author")).toMatchObject({
      lane: "action",
      reason: "Review follow-up needed",
    });
    expect(classify(rawPr({ labels: ["request change"] }), ME, "author").reason).toBe(
      "Review follow-up needed",
    );
    expect(classify(rawPr({ labels: ["approved"] }), ME, "author")).toMatchObject({
      lane: "ready",
      reason: "Ready for manual review",
    });
    expect(classify(rawPr({ requested: ["bob"], reviews: [CHANGES] }), ME, "author")).toMatchObject(
      {
        lane: "action",
        reason: "Review needed",
      },
    );
    expect(classify(rawPr({ labels: ["approved"], ci: "FAILURE" }), ME, "author").lane).toBe(
      "ready",
    );
  });

  test("each review state starts its own next step", () => {
    const url = "https://github.com/acme/app/pull/1";
    expect(actionPrompt(classify(rawPr({ labels: ["request-changes"] }), ME, "author"))).toEqual({
      label: "Follow-up",
      text: `Do the review follow-up of ${url}`,
    });
    expect(actionPrompt(classify(rawPr({ labels: ["approved"] }), ME, "author"))).toBeNull();
    expect(actionPrompt(classify(rawPr(), ME, "author"))).toEqual({
      label: "Start the review",
      text: `Review ${url}`,
    });
  });

  test("my drafts can be made ready, and my PRs ready for manual review can go back to draft", () => {
    expect(draftToggle(classify(rawPr({ isDraft: true }), ME, "author"))).toEqual({
      label: "Mark ready",
      isReady: true,
    });
    expect(
      draftToggle(classify(rawPr({ isDraft: true, ci: "FAILURE" }), ME, "author"))?.isReady,
    ).toBe(true);
    const ready = classify(rawPr({ labels: ["approved"] }), ME, "author");
    expect(draftToggle(ready)).toEqual({ label: "Back to draft", isReady: false });
    expect(draftToggle({ ...ready, lane: "inprogress", heldLane: "ready" })).toEqual({
      label: "Back to draft",
      isReady: false,
    });
    expect(draftToggle(classify(rawPr({ labels: ["request-changes"] }), ME, "author"))).toBeNull();
    expect(
      draftToggle(classify(rawPr({ isDraft: true, author: "bob" }), ME, "reviewer")),
    ).toBeNull();
  });
});

describe("work marked in progress", () => {
  test("a mark holds until the PR changes, and gives the lane back", () => {
    const row = classify(rawPr({ labels: ["request-changes"] }), ME, "author");
    const marked = applyMarks([row], { [row.id]: row.updatedAt });
    expect(marked.rows[0]).toMatchObject({ lane: "inprogress", heldLane: "action" });
    expect(marked.marks).toEqual({ [row.id]: row.updatedAt });
    expect(actionPrompt(marked.rows[0]!)?.label).toBe("Follow-up");
    expect(applyMarks(marked.rows, marked.marks).rows[0]?.lane).toBe("inprogress");
    const changed = { ...marked.rows[0]!, updatedAt: "2026-10-11T10:00:00Z" };
    expect(applyMarks([changed], marked.marks)).toEqual({
      rows: [{ ...changed, lane: "action", heldLane: null }],
      marks: {},
    });
    expect(applyMarks([], marked.marks).marks).toEqual({});
    const held = { ...row, lane: "onhold" as const };
    expect(applyMarks([held], { [row.id]: row.updatedAt }).rows[0]?.lane).toBe("onhold");
  });

  test("a PR is named by its id or any page of its URL", () => {
    expect(prIdOf("acme/app#12")).toBe("acme/app#12");
    expect(prIdOf(" acme/my.app#12 ")).toBe("acme/my.app#12");
    expect(prIdOf("https://github.com/acme/app/pull/12")).toBe("acme/app#12");
    expect(prIdOf("https://github.com/acme/app/pull/12/files?w=1")).toBe("acme/app#12");
    expect(prIdOf("github.com/acme/app/pull/12#discussion_r1")).toBe("acme/app#12");
    expect(prIdOf("https://github.com/acme/app/issues/12")).toBeNull();
    expect(prIdOf("#12")).toBeNull();
    expect(prIdOf("acme/app")).toBeNull();
  });

  test("the mark tool finds its PRs in the snapshot, once each, and says which it cannot", () => {
    const rows = [
      classify(rawPr({ number: 1 }), ME, "author"),
      classify(rawPr({ number: 2, labels: ["on hold"] }), ME, "author"),
    ];
    const targets = resolveMarks(
      ["ACME/App#1", "https://github.com/acme/app/pull/1", "acme/app#9", "nonsense", "acme/app#2"],
      rows,
    );
    expect(targets).toEqual([
      { ref: "ACME/App#1", row: rows[0] },
      { ref: "acme/app#9", error: "acme/app#9 is not among the open PRs the radar lists" },
      { ref: "nonsense", error: "not a PR reference: give owner/repo#123 or the PR URL" },
      { ref: "acme/app#2", row: rows[1] },
    ]);
    const marked = applyMarks(rows, {
      "acme/app#1": rows[0]!.updatedAt,
      "acme/app#2": rows[1]!.updatedAt,
    }).rows;
    expect(markReport(targets, marked, true).split("\n")).toEqual([
      "PR Radar: Marked in progress; a mark lasts until the PR next changes on GitHub.",
      "- acme/app#1: In progress",
      "- acme/app#9: error: acme/app#9 is not among the open PRs the radar lists",
      "- nonsense: error: not a PR reference: give owner/repo#123 or the PR URL",
      "- acme/app#2: On hold (a PR on hold cannot be marked in progress)",
    ]);
    expect(markReport(targets.slice(0, 1), rows, false)).toContain("- acme/app#1: Your turn");
  });
});

describe("pull requests I review", () => {
  test("a request is mine; my review then waits for the author until new commits land", () => {
    expect(classify(rawPr({ author: "bob", requested: [ME] }), ME, "reviewer")).toMatchObject({
      lane: "action",
      reason: "Review requested",
    });
    const mine = { author: ME, state: "CHANGES_REQUESTED", submittedAt: "2026-10-06T10:00:00Z" };
    expect(classify(rawPr({ author: "bob", reviews: [mine] }), ME, "reviewer")).toMatchObject({
      lane: "waiting",
      reason: "Waiting for bob’s follow-up",
    });
    expect(
      classify(
        rawPr({ author: "bob", reviews: [mine], lastCommitAt: "2026-10-08T10:00:00Z" }),
        ME,
        "reviewer",
      ),
    ).toMatchObject({ lane: "action", reason: "New commits since your review" });
    expect(
      classify(rawPr({ author: "bob", requested: [ME], reviews: [mine] }), ME, "reviewer").reason,
    ).toBe("Re-review requested");
  });

  test("a PR found by several searches is listed once, under its first role", () => {
    const pr = rawPr({ number: 7, author: "bob", requested: [ME] });
    const rows = collectPrs(search({ requested: [pr], reviewed: [pr], assigned: [pr] }));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe("reviewer");
  });
});

describe("Jira, sessions and ordering", () => {
  test("the Jira key comes from the title, then the branch", () => {
    expect(jiraKeyOf("fix: thing", "ABC-123-forms")).toBe("ABC-123");
    expect(jiraKeyOf("ABC-1 x", "ABC-2-y")).toBe("ABC-1");
    expect(jiraKeyOf("chore: deps", "main")).toBeNull();
  });

  test("a Jira status on hold parks any PR, a blocked one blocks mine; priority orders a lane", () => {
    const { issues } = parseJiraPage(
      JSON.stringify({
        data: {
          issues: [
            {
              key: "ABC-1",
              fields: { summary: "a", status: { name: "On Hold" }, priority: { name: "Low" } },
            },
            {
              key: "ABC-2",
              fields: {
                summary: "b",
                status: { name: "In Progress" },
                priority: { name: "Highest" },
              },
            },
          ],
        },
      }),
    );
    const jira = Object.fromEntries(issues.map((issue) => [issue.key, issue]));
    const held = applyJira(
      classify(rawPr({ title: "ABC-1 a", ci: "FAILURE" }), ME, "author"),
      jira,
    );
    expect(held).toMatchObject({ lane: "onhold", reason: "Jira “On Hold”" });
    expect(actionPrompt(held)).toBeNull();
    const theirs = applyJira(
      classify(rawPr({ title: "ABC-1 a", author: "bob", requested: [ME] }), ME, "reviewer"),
      jira,
    );
    expect(theirs.lane).toBe("onhold");
    const stuck = applyJira(
      classify(rawPr({ title: "ABC-5 a", requested: ["bob"] }), ME, "author"),
      {
        "ABC-5": {
          key: "ABC-5",
          summary: "",
          status: "Blocked",
          category: null,
          priority: null,
          assignee: null,
          type: null,
        },
      },
    );
    expect(stuck).toMatchObject({ lane: "blocked", reason: "Jira “Blocked”" });
    const low = classify(rawPr({ number: 1, title: "ABC-3 low" }), ME, "author");
    const high = classify(rawPr({ number: 2, title: "ABC-2 high" }), ME, "author");
    expect(sortPrs([low, high], jira).map((row) => row.number)).toEqual([2, 1]);
  });

  test("Jira issues are read from every answer shape of the connector", () => {
    const issue = {
      key: "ABC-4",
      fields: {
        summary: "d",
        status: { name: "Review", statusCategory: { key: "indeterminate" } },
        priority: { name: "Critical" },
      },
    };
    const expected = {
      key: "ABC-4",
      summary: "d",
      status: "Review",
      category: "indeterminate",
      priority: "Critical",
      assignee: null,
      type: null,
    };
    for (const body of [
      { issues: { nodes: [issue], pageInfo: { hasNextPage: false } } },
      { data: { issues: { nodes: [issue] } } },
      { issues: [issue] },
      { data: { issues: [issue] } },
    ]) {
      expect(parseJiraPage(JSON.stringify(body)).issues).toEqual([expected]);
    }
    expect(parseJiraPage(JSON.stringify({ issues: { nodes: [] } })).issues).toEqual([]);
    expect(parseJiraPage(JSON.stringify({})).issues).toEqual([]);
  });

  test("the latest e2e evidence comment names the tested commit, and a different head makes it stale", () => {
    const wiki = (sha: string) =>
      `h3. Playwright end-to-end results — Widget\n\n||Application|ABC-100-fix-widget @ {{${sha}}}|\n||E2E suite|suite @ {{1111111111}}|`;
    const adf = (sha: string) => ({
      type: "doc",
      content: [
        {
          type: "heading",
          content: [{ type: "text", text: "Playwright end-to-end results — Widget" }],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Application" },
            { type: "text", text: "ABC-100-fix-widget @ " },
            { type: "text", text: sha },
          ],
        },
      ],
    });
    expect(
      evidenceShaOf({ comments: [{ body: wiki("abcdef0123"), created: "2026-11-01T10:00:00Z" }] }),
    ).toBe("abcdef0123");
    expect(
      evidenceShaOf({ comments: [{ body: adf("ABCDEF0123"), created: "2026-11-01T10:00:00Z" }] }),
    ).toBe("abcdef0123");
    expect(
      evidenceShaOf({
        comments: [
          { body: wiki("2222222222"), created: "2026-11-03T10:00:00Z" },
          { body: wiki("1111111111"), created: "2026-11-01T10:00:00Z" },
          { body: "LGTM @ {{3333333333}}", created: "2026-11-04T10:00:00Z" },
        ],
      }),
    ).toBe("2222222222");
    expect(evidenceShaOf({ comments: [{ body: "no evidence here" }] })).toBeUndefined();
    expect(evidenceShaOf(undefined)).toBeUndefined();

    const info = (evidenceSha?: string) => ({
      "ABC-100": {
        key: "ABC-100",
        summary: "",
        status: "In Review",
        category: null,
        priority: null,
        assignee: null,
        type: null,
        ...(evidenceSha === undefined ? {} : { evidenceSha }),
      },
    });
    const row = classify(
      rawPr({ headRefOid: "abcdef0123456789abcdef0123456789abcdef01" }),
      ME,
      "author",
    );
    expect(row.headSha).toBe("abcdef0123456789abcdef0123456789abcdef01");
    expect(isEvidenceStale(row, info("abcdef0123"))).toBe(false);
    expect(isEvidenceStale(row, info("9999999999"))).toBe(true);
    expect(isEvidenceStale(row, info())).toBe(false);
    expect(isEvidenceStale({ ...row, jiraKey: null }, info("9999999999"))).toBe(false);
    expect(isEvidenceStale({ ...row, headSha: "" }, info("9999999999"))).toBe(false);
    const parsed = parseJiraPage(
      JSON.stringify({
        issues: [
          {
            key: "ABC-100",
            fields: {
              comment: {
                comments: [{ body: wiki("9999999999"), created: "2026-11-01T10:00:00Z" }],
              },
            },
          },
        ],
      }),
    );
    expect(parsed.issues[0]?.evidenceSha).toBe("9999999999");
  });

  test("the next Jira page comes from the cursor of the nodes or the token of the list", () => {
    const issue = { key: "ABC-4", fields: {} };
    const next = (body: unknown) => parseJiraPage(JSON.stringify(body)).next;
    expect(
      next({ issues: { nodes: [issue], pageInfo: { hasNextPage: true, endCursor: "c2" } } }),
    ).toBe("c2");
    expect(
      next({
        data: { issues: { nodes: [issue], pageInfo: { hasNextPage: true, endCursor: "c3" } } },
      }),
    ).toBe("c3");
    expect(
      next({ issues: { nodes: [issue], pageInfo: { hasNextPage: false, endCursor: "c2" } } }),
    ).toBeNull();
    expect(
      next({ issues: { nodes: [issue], pageInfo: { hasNextPage: true, endCursor: null } } }),
    ).toBeNull();
    expect(next({ issues: { nodes: [issue] } })).toBeNull();
    expect(next({ issues: [issue], nextPageToken: "t2", isLast: false })).toBe("t2");
    expect(next({ data: { issues: [issue], nextPageToken: "t3" } })).toBe("t3");
    expect(next({ issues: [issue], nextPageToken: "t2", isLast: true })).toBeNull();
    expect(next({ issues: [issue] })).toBeNull();
  });

  test("a Jira answer without a list of issues is refused", () => {
    expect(() => parseJiraPage(JSON.stringify({ issues: {} }))).toThrow(
      "the Jira answer holds no list of issues",
    );
    expect(() => parseJiraPage(JSON.stringify({ issues: "none" }))).toThrow(
      "the Jira answer holds no list of issues",
    );
  });

  test("only issues really in progress and without a PR are listed alone", () => {
    const info = (key: string, status: string) => ({
      key,
      summary: key,
      status,
      category: "indeterminate",
      priority: null,
      assignee: null,
      type: null,
    });
    expect(isWorkingStatus("In Progress")).toBe(true);
    expect(isWorkingStatus("Final Approval")).toBe(false);
    expect(isWorkingStatus("Code Review")).toBe(false);
    const snapshot: Snapshot = {
      fetchedAt: 0,
      login: ME,
      prs: [classify(rawPr({ title: "ABC-1 a" }), ME, "author")],
      jira: {},
      jiraInProgress: [
        info("ABC-1", "In Progress"),
        info("ABC-2", "In Progress"),
        info("ABC-3", "Final Approval"),
      ],
      jiraSite: null,
      jiraState: "ok",
      sessions: [],
      sessionsState: "ok",
      runs: [],
      errors: [],
    };
    expect(lonelyIssues(snapshot).map((issue) => issue.key)).toEqual(["ABC-2"]);
  });

  test("sessions link by PR number in the same repository, or by Jira key", () => {
    const row = classify(rawPr({ number: 9, title: "ABC-9 x" }), ME, "author");
    const sessions = parseSessions(
      JSON.stringify([
        { sessionId: "a", title: "other", cwd: "C:/a", prNumber: 9, lastActivityAt: "" },
        { sessionId: "b", title: "ABC-9 chain", cwd: "C:/b", lastActivityAt: "" },
        { sessionId: "c", title: "old", cwd: "C:/a", prNumber: 9, isArchived: true },
      ]),
    ).map((s) => ({ ...s, repo: s.cwd === "C:/a" ? "Acme/App" : null }));
    expect(sessionsOf(row, sessions).map((s) => s.id)).toEqual(["a", "b"]);
    expect(repoOfRemote("https://github.com/Acme/Widgets.git\n")).toBe("Acme/Widgets");
    expect(repoOfRemote("git@github.com:acme/agent-tools.git")).toBe("acme/agent-tools");
  });

  test("the status line and the toasts only speak of what changed", () => {
    const blocked = classify(rawPr({ number: 1, mergeable: "CONFLICTING" }), ME, "author");
    const waiting = classify(
      rawPr({ number: 2, author: "bob", requested: ["carol"] }),
      ME,
      "reviewer",
    );
    const snapshot = (prs: (typeof blocked)[]): Snapshot => ({
      fetchedAt: 0,
      login: ME,
      prs,
      jira: {},
      jiraInProgress: [],
      jiraSite: null,
      jiraState: "ok",
      sessions: [],
      sessionsState: "ok",
      runs: [],
      errors: [],
    });
    expect(statusText(snapshot([blocked, waiting]))).toBe("PR ✖ 1 ◷ 1");
    expect(statusText(snapshot([]))).toBeUndefined();
    expect(
      newlyUrgent(snapshot([waiting]), snapshot([blocked, waiting])).map((row) => row.number),
    ).toEqual([1]);
    expect(newlyUrgent(null, snapshot([blocked]))).toEqual([]);
    expect(actionPrompt(classify(rawPr({ ci: "FAILURE" }), ME, "author"))?.label).toBe(
      "Start the review",
    );
    expect(actionPrompt(waiting)?.label).toBe("Resume");
  });
});

describe("new conflicts", () => {
  const mine = (over: Parameters<typeof rawPr>[0]) => classify(rawPr(over), ME, "author");

  test("only my PRs that newly conflict are reported, once per conflict", () => {
    const conflicting = mine({ number: 1, mergeable: "CONFLICTING" });
    const theirs = classify(
      rawPr({ number: 2, author: "bob", mergeable: "CONFLICTING", requested: [ME] }),
      ME,
      "reviewer",
    );
    const first = newConflicts([conflicting, theirs, mine({ number: 3 })], {});
    expect(first.fresh.map((row) => row.number)).toEqual([1]);
    expect(first.alerts).toEqual({ "acme/app#1": conflicting.updatedAt });
    expect(newConflicts([conflicting], first.alerts).fresh).toEqual([]);
  });

  test("a recomputing PR stays reported; a changed, clean one leaves the list", () => {
    const alerts = { "acme/app#1": "2026-10-10T10:00:00Z" };
    expect(newConflicts([mine({ number: 1, mergeable: "UNKNOWN" })], alerts).alerts).toEqual(
      alerts,
    );
    expect(
      newConflicts([mine({ number: 1, updatedAt: "2026-10-11T10:00:00Z" })], alerts).alerts,
    ).toEqual({});
    expect(newConflicts([], alerts).alerts).toEqual({});
  });

  test("the option, the session told and the message", () => {
    expect([
      conflictModeOf("fix"),
      conflictModeOf("off"),
      conflictModeOf(undefined),
      conflictModeOf("other"),
    ]).toEqual(["fix", "off", "notify", "notify"]);
    const row = mine({ number: 9, title: "ABC-9 x" });
    const at = (id: string, when: string) => ({
      id,
      title: id,
      cwd: "C:/a",
      repo: "acme/app",
      prNumber: 9,
      isRunning: false,
      lastActivityAt: when,
      link: null,
    });
    expect(
      ownerSession(row, [at("old", "2026-10-01T00:00:00Z"), at("new", "2026-10-12T00:00:00Z")])?.id,
    ).toBe("new");
    expect(ownerSession(row, [])).toBeNull();
    expect(conflictMessage(row, "fix")).toContain(
      "Resolve them: bring main into ABC-100-fix-widget",
    );
    expect(conflictMessage(row, "notify")).toContain("do not resolve them unless I ask");
  });
});

describe("the GitHub budget", () => {
  test("the PR ids are asked first, once each, and only those found get details", () => {
    const mine = rawPr({ number: 1 });
    const theirs = rawPr({ number: 2, author: "bob", requested: [ME] });
    const ids = {
      viewer: { login: ME },
      authored: { nodes: [{ id: mine.id }] },
      requested: { nodes: [{ id: theirs.id }, {}] },
      reviewed: { nodes: [{ id: mine.id }] },
      assigned: { nodes: [] },
    };
    expect(idsOf(ids)).toEqual(["PR_1", "PR_2"]);
    expect(
      idsOf({ ...ids, authored: { nodes: [] }, requested: { nodes: [] }, reviewed: { nodes: [] } }),
    ).toEqual([]);
    const rows = collectPrs(withDetails(ids, [theirs, null]));
    expect(rows.map((row) => row.number)).toEqual([2]);
    expect(collectPrs(withDetails(ids, [mine, theirs]))).toEqual(
      collectPrs(search({ authored: [mine], requested: [theirs], reviewed: [mine] })),
    );
  });

  test("a rate limit is told apart and its note says when the radar asks again", () => {
    expect(isRateLimited("gh api graphql: gh: API rate limit exceeded for user ID 1.")).toBe(true);
    expect(isRateLimited("gh api graphql: HTTP 502")).toBe(false);
    expect(pauseNote(0, 90_000, true)).toBe(
      "GitHub: API rate limit reached; the radar asks again in 2 min",
    );
    expect(pauseNote(0, 10, false)).toBe("GitHub: API budget low; automatic refreshes wait 1 min");
  });
});
