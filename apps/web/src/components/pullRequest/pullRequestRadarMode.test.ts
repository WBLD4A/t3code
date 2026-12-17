import { EnvironmentId, ProjectId, SourceControlProviderKind } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { Route as PullRequestsRoute } from "../../routes/_chat.pull-requests";
import {
  sortPullRequestGroups,
  type EnvironmentPullRequestEntry,
  type PullRequestGroup,
} from "./pullRequestList.logic";
import {
  effectivePullRequestSort,
  pullRequestSortOptions,
  SORT_OPTIONS,
} from "./pullRequestListOptions";
import { pullRequestRadarScope } from "./usePullRequestListView";
import {
  readPullRequestListPreferences,
  writePullRequestListPreferences,
} from "./pullRequestListPreferences";

function entry(number: number, additions: number): EnvironmentPullRequestEntry {
  return {
    environmentId: EnvironmentId.make("env-1"),
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project-1"),
    projectTitle: "t3code",
    number,
    repository: "pingdotgg/t3code",
    title: `PR ${number}`,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
  } as EnvironmentPullRequestEntry;
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

function matchedSearch(url: string) {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const pullRequests = createRoute({
    getParentRoute: () => chat,
    path: "pull-requests",
    validateSearch: PullRequestsRoute.options.validateSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([pullRequests])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  return router.matchRoutes(router.latestLocation).at(-1)?.search as
    | Record<string, unknown>
    | undefined;
}

describe("the Radar list mode", () => {
  // TP-007 variant 1: the list sorter tolerates the Radar mode and loses no group or entry.
  it("sorts groups in Radar mode without dropping or duplicating an entry", () => {
    const groups: ReadonlyArray<PullRequestGroup<EnvironmentPullRequestEntry>> = [
      { key: "reviewRequested", label: "Review requested", entries: [entry(1, 9), entry(2, 3)] },
      { key: "authored", label: "Authored", entries: [entry(3, 5)] },
      { key: "others", label: "Others", entries: [] },
    ];
    const sorted = sortPullRequestGroups(groups, "radar", "");
    expect(sorted.map((group) => group.key)).toEqual(["reviewRequested", "authored", "others"]);
    expect(sorted.map((group) => group.entries.map((item) => item.number).toSorted())).toEqual([
      [1, 2],
      [3],
      [],
    ]);
  });

  // TP-007 variants 2 and 3: the Radar mode round-trips through storage; an unknown sort is refused.
  it("remembers the Radar mode and falls back to the default for an unknown sort", () => {
    const storage = memoryStorage();
    writePullRequestListPreferences({ involvement: "all", state: "open", sort: "radar" }, storage);
    expect(readPullRequestListPreferences(storage)).toEqual({
      involvement: "all",
      state: "open",
      sort: "radar",
    });

    storage.setItem(
      "t3.pullRequests.preferences",
      JSON.stringify({ involvement: "all", state: "open", sort: "bogus" }),
    );
    expect(readPullRequestListPreferences(storage)).toEqual({ involvement: "all", state: "open" });
  });

  it("accepts sort=radar in the page address", () => {
    expect(matchedSearch("/pull-requests?sort=radar")?.sort).toBe("radar");
    expect(matchedSearch("/pull-requests?sort=bogus")?.sort).toBeUndefined();
  });

  it("offers Radar only where a scoped server supports it", () => {
    const values = (radarSupported: boolean) =>
      pullRequestSortOptions(radarSupported).map((option) => option.value);
    expect(values(true)).toEqual(SORT_OPTIONS.map((option) => option.value));
    expect(values(false)).toEqual(
      SORT_OPTIONS.map((option) => option.value).filter((value) => value !== "radar"),
    );
  });

  it("reads Radar only from scoped servers that declare it, and waits for a named one", () => {
    const radarServer = EnvironmentId.make("env-new");
    const olderServer = EnvironmentId.make("env-old");
    const connecting = EnvironmentId.make("env-connecting");
    const offline = EnvironmentId.make("env-offline");
    const server = (
      environmentId: EnvironmentId,
      capabilities: { pullRequestRadar?: boolean } | null,
      phase: "available" | "connected" | "connecting" | "offline" = "connected",
    ) => ({
      environmentId,
      serverConfig: capabilities === null ? null : { environment: { capabilities } },
      connection: { phase },
    });
    const environments = [
      server(radarServer, { pullRequestRadar: true }),
      server(olderServer, {}),
      server(connecting, null, "connecting"),
      server(offline, null, "offline"),
    ];
    const both = [radarServer, olderServer];

    expect(pullRequestRadarScope(environments.slice(0, 2), both, undefined)).toEqual({
      radarEnvironmentIds: [radarServer],
      scopePending: false,
    });
    expect(pullRequestRadarScope(environments, [olderServer], olderServer)).toEqual({
      radarEnvironmentIds: [],
      scopePending: false,
    });
    // The named server has no config yet: Radar waits for it instead of falling back.
    expect(pullRequestRadarScope(environments, both, connecting).scopePending).toBe(true);
    // An unreachable named server never answers, so the page does not wait for it.
    expect(pullRequestRadarScope(environments, both, offline).scopePending).toBe(false);
    // An idle or switched-off server is not connecting either.
    const idle = EnvironmentId.make("env-idle");
    const withIdle = [...environments, server(idle, null, "available")];
    expect(pullRequestRadarScope(withIdle, both, idle).scopePending).toBe(false);
    // With no server named, any server still connecting is waited for.
    expect(
      pullRequestRadarScope(
        [server(olderServer, {}), server(connecting, null, "connecting")],
        [olderServer],
        undefined,
      ).scopePending,
    ).toBe(true);
    expect(
      pullRequestRadarScope(
        [server(olderServer, {}), server(idle, null, "available")],
        [olderServer],
        undefined,
      ).scopePending,
    ).toBe(false);
  });

  it("shows merge readiness for a Radar link where no server supports Radar", () => {
    expect(effectivePullRequestSort("radar", true)).toBe("radar");
    expect(effectivePullRequestSort("radar", false)).toBe("ready");
    expect(effectivePullRequestSort(undefined, false)).toBe("ready");
    expect(effectivePullRequestSort("largest", false)).toBe("largest");
  });
});
