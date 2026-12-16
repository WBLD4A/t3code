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
  idsOf,
  isTruncated,
  isWorkingStatus,
  jiraKeyOf,
  listedRuns,
  lonelyIssues,
  markReport,
  prIdOf,
  resolveMarks,
  sessionsOf,
  sortPrs,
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
    const conflicting = { mergeable: "CONFLICTING" as const };
    expect(actionPrompt(classify(rawPr(conflicting), ME, "author"))?.label).toBe("Resolve");
    // Only the author resolves conflicts; an assignee's conflicting PR does not ask for it.
    expect(
      actionPrompt(classify(rawPr({ ...conflicting, author: "bob" }), ME, "assignee"))?.label,
    ).not.toBe("Resolve");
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
    const issue = (key: string, summary: string, status: string, priority: string) => ({
      key,
      summary,
      status,
      category: null,
      priority,
      assignee: null,
      type: null,
    });
    const jira = {
      "ABC-1": issue("ABC-1", "a", "On Hold", "Low"),
      "ABC-2": issue("ABC-2", "b", "In Progress", "Highest"),
    };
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
    expect(
      evidenceShaOf({
        comments: [{ body: wiki("9999999999"), created: "2026-11-01T10:00:00Z" }],
      }),
    ).toBe("9999999999");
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
    const session = (id: string, title: string, prNumber: number | null, repo: string | null) => ({
      id,
      title,
      cwd: "",
      prNumber,
      repo,
      isRunning: false,
      lastActivityAt: "",
      link: null,
    });
    const sessions = [
      session("a", "other", 9, "Acme/App"),
      session("b", "ABC-9 chain", null, null),
      session("c", "old", 9, "Other/App"),
    ];
    expect(sessionsOf(row, sessions).map((s) => s.id)).toEqual(["a", "b"]);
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
    expect(isTruncated(ids)).toBe(false);
    const page = (from: number, count: number) => ({
      nodes: Array.from({ length: count }, (_, index) => ({ id: `PR_${from + index}` })),
    });
    expect(isTruncated({ ...ids, authored: page(0, 50) })).toBe(true);
    expect(
      isTruncated({
        ...ids,
        authored: page(0, 49),
        requested: page(49, 49),
        reviewed: page(98, 3),
      }),
    ).toBe(true);
    const rows = collectPrs(withDetails(ids, [theirs, null]));
    expect(rows.map((row) => row.number)).toEqual([2]);
    expect(collectPrs(withDetails(ids, [mine, theirs]))).toEqual(
      collectPrs(search({ authored: [mine], requested: [theirs], reviewed: [mine] })),
    );
  });
});

describe("the runs a snapshot keeps", () => {
  const run = (runId: string, over: { repo?: string; pr?: number | null } = {}) => ({
    runId,
    repo: over.repo ?? "acme/other",
    pr: over.pr ?? null,
    jiraKey: null,
    branch: null,
    workflow: "task-delivery-controller",
    status: "running",
    startedAt: "2026-12-01T00:00:00Z",
    client: null,
    sessionId: null,
  });

  test("keeps every run of a listed PR and only the first few others", () => {
    const row = classify(rawPr({ number: 7 }), ME, "author");
    const others = Array.from({ length: 4 }, (_, index) => run(`other-${index}`));
    const own1 = run("own-1", { repo: "acme/app", pr: 7 });
    const own2 = run("own-2", { repo: "ACME/app", pr: 7 });
    const kept = listedRuns([row], [...others, own1, own2], 2);
    expect(kept.map((entry) => entry.runId)).toEqual(["own-1", "own-2", "other-0", "other-1"]);
    expect(listedRuns([], others, 0)).toEqual([]);
  });
});
