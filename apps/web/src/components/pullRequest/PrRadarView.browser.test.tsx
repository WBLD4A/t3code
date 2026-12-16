import {
  EnvironmentId,
  ProjectId,
  type PrRadarRow,
  type PrRadarSessionInfo,
  type PrRadarSnapshot,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  snapshot: null as unknown,
  command: vi.fn(),
  queryRefresh: vi.fn(),
  perform: vi.fn(),
  startHandoff: vi.fn(),
  runnerInputs: [] as Array<{ reference: unknown; onSuccess?: () => void }>,
}));
vi.mock(import("~/state/pullRequests"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    usePrRadarSnapshots: (() => ({
      values: [[EnvironmentId.make("env"), state.snapshot]],
      isPending: false,
      error: null,
      refresh: state.queryRefresh,
    })) as never,
    pullRequestEnvironment: {
      radarRefresh: {},
      radarMark: { permissionAtom: () => allowed },
      runAction: { permissionAtom: () => allowed },
    } as never,
  };
});
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => state.command) as never,
}));
vi.mock(import("./usePullRequestActions"), () => ({
  usePullRequestActionRunner: ((input: { reference: unknown; onSuccess?: () => void }) => {
    state.runnerInputs.push(input);
    return {
      actionPending: false,
      perform: async (action: string) => {
        state.perform(action, input.reference);
        input.onSuccess?.();
      },
    };
  }) as never,
  usePullRequestHandoffs: ((input: { detail: unknown }) => ({
    handoff: null,
    startHandoff: (kind: string, options: unknown) =>
      state.startHandoff(kind, options, input.detail),
  })) as never,
}));

import { PrRadarView } from "./PrRadarView";

const ENV = EnvironmentId.make("env");
const PROJECT = ProjectId.make("project-1");

const baseRow: PrRadarRow = {
  id: "acme/app#21",
  repo: "acme/app",
  number: 21,
  title: "Add the gadget",
  url: "https://github.com/acme/app/pull/21",
  author: "viewer",
  role: "author",
  isDraft: true,
  lane: "action",
  heldLane: null,
  reason: "Needs review",
  ci: "success",
  hasConflicts: false,
  openThreads: 0,
  reviewers: [],
  approvals: [],
  changesRequestedBy: [],
  labels: [],
  branch: "feat/gadget",
  headSha: "1234567",
  base: "main",
  additions: 3,
  deletions: 1,
  createdAt: "2026-12-10T00:00:00Z",
  updatedAt: "2026-12-11T00:00:00Z",
  jiraKey: null,
};
const routable: PrRadarRow = { ...baseRow, projectId: PROJECT };
const orphan: PrRadarRow = {
  ...baseRow,
  id: "other/lib#5",
  repo: "other/lib",
  number: 5,
  title: "Fix the lib",
  url: "https://github.com/other/lib/pull/5",
  lane: "waiting",
};

function session(id: string, lastActivityAt: string): PrRadarSessionInfo {
  return {
    id,
    title: `Thread ${id}`,
    cwd: "/work/app",
    isRunning: false,
    lastActivityAt,
    link: null,
    repo: "acme/app",
    prNumber: 21,
  };
}

function snapshot(overrides: Partial<PrRadarSnapshot> = {}): PrRadarSnapshot {
  return {
    fetchedAt: Date.parse("2026-12-15T00:00:00Z"),
    login: "viewer",
    prs: [routable, orphan],
    jira: {},
    jiraInProgress: [],
    jiraSite: null,
    jiraState: "unavailable",
    // The server lists sessions newest first.
    sessions: [
      session("newer-thread", "2026-12-14T00:00:00Z"),
      session("older-thread", "2026-12-12T00:00:00Z"),
    ],
    sessionsState: "ok",
    runs: [],
    errors: [],
    ...overrides,
  };
}

const projects = [
  { environmentId: ENV, id: PROJECT, workspaceRoot: "/work/app" },
] as unknown as readonly EnvironmentProject[];

function setup(value: PrRadarSnapshot) {
  state.snapshot = value;
  state.command.mockReset();
  state.command.mockResolvedValue({ _tag: "Success", value: undefined });
  state.queryRefresh.mockReset();
  state.perform.mockReset();
  state.startHandoff.mockReset();
  state.runnerInputs.length = 0;
}

const ui = (
  <PrRadarView
    environmentIds={[ENV]}
    projects={projects}
    environmentLabels={new Map([[ENV, "Local"]])}
    projectId={undefined}
    search=""
  />
);

// TP-008 variants 1 to 3 and 6: native actions on a routable PR, and keyboard access.
it("starts, continues and changes a routable PR, and reaches each action by keyboard", async () => {
  setup(snapshot());
  await using screen = await render(ui);
  const action = screen.getByRole("region", { name: "Needs action" });
  const card = action.getByRole("listitem");

  await expect
    .element(card.getByRole("link", { name: "Continue thread" }))
    .toHaveAttribute("href", "/env/newer-thread");

  await userEvent.click(card.getByRole("button", { name: "Next step" }));
  expect(state.startHandoff).toHaveBeenCalledTimes(1);
  expect(state.startHandoff.mock.calls[0]).toEqual([
    "radar",
    { prompt: `Where does ${routable.url} stand? Suggest the next step.` },
    { projectId: PROJECT, url: routable.url, workspaceRoot: "/work/app" },
  ]);

  await userEvent.click(card.getByRole("button", { name: "Ready for review" }));
  expect(state.perform).toHaveBeenCalledTimes(1);
  expect(state.perform.mock.calls[0]).toEqual([
    "ready",
    { projectId: PROJECT, host: "github.com", repository: "acme/app", number: 21 },
  ]);
  await vi.waitFor(() => expect(state.queryRefresh).toHaveBeenCalledTimes(1));
  expect(state.command).toHaveBeenCalledWith({ environmentId: ENV, input: { refresh: true } });

  await userEvent.click(card.getByRole("button", { name: "Mark in progress" }));
  expect(state.command).toHaveBeenCalledWith({
    environmentId: ENV,
    input: {
      prs: [routable.id],
      inProgress: true,
      expectedUpdates: { [routable.id]: routable.updatedAt },
    },
  });

  // Keyboard order through the card: title link, Continue, then each enabled button by name.
  const title = card.getByRole("link", { name: /Add the gadget/ });
  (title.element() as HTMLElement).focus();
  const reached: string[] = [];
  for (let step = 0; step < 4; step += 1) {
    await userEvent.tab();
    reached.push(document.activeElement?.textContent ?? "");
  }
  expect(reached).toEqual(["Continue thread", "Next step", "Mark in progress", "Ready for review"]);
});

// TP-008 variant 4: a PR without a project explains itself and attempts no checkout or host action.
it("disables checkout and host actions for a PR without a project", async () => {
  setup(snapshot());
  await using screen = await render(ui);
  const card = screen.getByRole("region", { name: "Waiting" }).getByRole("listitem");

  await expect
    .element(card.getByText("Add this repository as a project to use checkout actions."))
    .toBeVisible();
  await expect.element(card.getByRole("button", { name: "Next step" })).toBeDisabled();
  await expect.element(card.getByRole("button", { name: "Ready for review" })).toBeDisabled();
  await userEvent.click(card.getByRole("button", { name: "Next step" }), { force: true });
  await userEvent.click(card.getByRole("button", { name: "Ready for review" }), { force: true });
  expect(state.startHandoff).not.toHaveBeenCalled();
  expect(state.perform).not.toHaveBeenCalled();
});

// TP-008 variant 5: a stale GitHub snapshot disables every action that needs fresh data.
it("disables fresh-data actions on a stale GitHub snapshot", async () => {
  setup(snapshot({ githubStale: true }));
  await using screen = await render(ui);
  await expect.element(screen.getByText("Pull requests unavailable")).toBeVisible();
  const card = screen.getByRole("region", { name: "Needs action" }).getByRole("listitem");
  for (const name of ["Next step", "Mark in progress", "Ready for review"]) {
    await expect.element(card.getByRole("button", { name })).toBeDisabled();
  }
  await expect.element(card.getByRole("link", { name: "Continue thread" })).toBeVisible();
  expect(state.command).not.toHaveBeenCalled();
});

// Review follow-up: each server warning names its own cause; errors alone imply none of them.
it("names each snapshot warning instead of blaming Agent Context", async () => {
  setup(snapshot({ errors: ["Something else failed."] }));
  {
    await using screen = await render(ui);
    await expect.element(screen.getByRole("region", { name: "Needs action" })).toBeVisible();
    for (const text of [
      "Agent Context unavailable",
      "Radar marks could not be read",
      "Some pull requests may be missing",
    ]) {
      expect(screen.getByText(text).elements()).toHaveLength(0);
    }
  }

  setup(
    snapshot({
      errors: ["a", "b", "c"],
      warnings: ["github-truncated", "marks-unreadable", "runs-unavailable"],
    }),
  );
  await using screen = await render(ui);
  await expect.element(screen.getByText("Some pull requests may be missing")).toBeVisible();
  await expect.element(screen.getByText("Radar marks could not be read")).toBeVisible();
  await expect.element(screen.getByText("Agent Context unavailable")).toBeVisible();
});
