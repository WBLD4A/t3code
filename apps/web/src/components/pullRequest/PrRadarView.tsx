import { Link } from "@tanstack/react-router";
import {
  ThreadId,
  type EnvironmentId,
  type PrRadarLane,
  type PrRadarRow,
  type PrRadarSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isEvidenceStale, LANES, lonelyIssues, runsOf, sessionsOf } from "@t3tools/shared/prRadar";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { usePrRadarSnapshots, pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { usePrRadarActions } from "./usePrRadarActions";

const laneNames = {
  blocked: msg("Blocked"),
  action: msg("Needs action"),
  inprogress: msg("In progress"),
  ready: msg("Ready"),
  waiting: msg("Waiting"),
  draft: msg("Draft"),
  onhold: msg("On hold"),
} satisfies Record<PrRadarLane, string | Msg>;

function RadarCard({
  row,
  snapshot,
  environmentId,
  workspaceRoot,
  onChange,
  onHostChange,
}: {
  row: PrRadarRow;
  snapshot: PrRadarSnapshot;
  environmentId: EnvironmentId;
  workspaceRoot: string | undefined;
  onChange: () => void;
  onHostChange: () => void;
}) {
  const gt = useGT();
  const actions = usePrRadarActions(environmentId, row, workspaceRoot, onChange, onHostChange);
  const [marking, setMarking] = useState(false);
  const session = sessionsOf(row, snapshot.sessions)[0];
  const run = runsOf(row, snapshot.runs)[0];
  const issue = row.jiraKey === null ? undefined : snapshot.jira[row.jiraKey];
  const mark = async () => {
    setMarking(true);
    try {
      await actions.mark();
    } finally {
      setMarking(false);
    }
  };
  return (
    <li className="space-y-2 rounded-lg border bg-card p-3">
      <a
        className="block rounded-sm text-sm font-medium hover:underline focus-visible:outline-ring"
        href={row.url}
        target="_blank"
        rel="noreferrer"
      >
        <span className="block text-xs text-muted-foreground">{row.id}</span>
        {row.title}
      </a>
      <div className="space-y-1 text-xs text-muted-foreground">
        {issue ? (
          <p>
            {issue.key} · {issue.status}
            {issue.priority ? ` · ${issue.priority}` : ""}
          </p>
        ) : row.jiraKey ? (
          <p>{row.jiraKey}</p>
        ) : null}
        {row.hasConflicts ? <p>{gt`Merge conflict`}</p> : null}
        {row.ci === "failure" ? <p>{gt`Checks failed`}</p> : null}
        {isEvidenceStale(row, snapshot.jira) ? (
          <p>{gt`Test evidence is for an earlier commit`}</p>
        ) : null}
        {run ? (
          <p>
            {run.workflow} · {run.status}
          </p>
        ) : null}
        {session ? <p className="truncate">{session.title}</p> : null}
      </div>
      {/* The group names the PR so every card's identical buttons are told apart. */}
      <div
        role="group"
        aria-label={`${row.id} ${row.title}`}
        className="flex flex-wrap items-center gap-1"
      >
        {session ? (
          <Link
            className="rounded-sm px-2 py-1 text-xs font-medium hover:underline focus-visible:outline-ring"
            to="/$environmentId/$threadId"
            params={{ environmentId, threadId: ThreadId.make(session.id) }}
          >
            {gt`Continue thread`}
          </Link>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={snapshot.githubStale === true || !actions.canStart || actions.handoffPending}
          onClick={() => void actions.start()}
        >
          {gt`Next step`}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={snapshot.githubStale === true || !actions.canMark || marking}
          onClick={() => void mark()}
        >
          {row.heldLane === null ? gt`Mark in progress` : gt`Remove mark`}
        </Button>
        {row.role === "author" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={
              snapshot.githubStale === true || !actions.canChangeDraft || actions.actionPending
            }
            onClick={() => void actions.changeDraft()}
          >
            {row.isDraft ? gt`Ready for review` : gt`Convert to draft`}
          </Button>
        ) : null}
      </div>
      {workspaceRoot === undefined ? (
        <p className="text-xs text-muted-foreground">{gt`Add this repository as a project to use checkout actions.`}</p>
      ) : null}
    </li>
  );
}

export function PrRadarView({
  environmentIds,
  projects,
  environmentLabels,
  projectId,
  search,
}: {
  environmentIds: readonly EnvironmentId[];
  projects: readonly EnvironmentProject[];
  environmentLabels: ReadonlyMap<EnvironmentId, string>;
  projectId: ProjectId | undefined;
  search: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const query = usePrRadarSnapshots(
    environmentIds.map((environmentId) => ({ environmentId, input: {} })),
  );
  const refresh = useAtomCommand(pullRequestEnvironment.radarRefresh);
  const [refreshing, setRefreshing] = useState(false);
  const refreshFromHost = async (ids: readonly EnvironmentId[]) => {
    setRefreshing(true);
    try {
      await Promise.all(
        ids.map((environmentId) => refresh({ environmentId, input: { refresh: true } })),
      );
      query.refresh();
    } finally {
      setRefreshing(false);
    }
  };
  const needle = search.trim().toLowerCase();
  const sections = query.values.map(([environmentId, snapshot]) => ({
    environmentId,
    snapshot,
    rows: snapshot.prs.filter(
      (row) =>
        (projectId === undefined || row.projectId === projectId) &&
        (needle === "" ||
          [row.id, row.title, row.jiraKey].some((value) => value?.toLowerCase().includes(needle))),
    ),
    issues:
      projectId === undefined
        ? lonelyIssues(snapshot).filter(
            (issue) =>
              needle === "" || `${issue.key} ${issue.summary}`.toLowerCase().includes(needle),
          )
        : [],
  }));
  return (
    <div className="space-y-4 px-3 py-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{gt`PR Radar`}</h2>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={refreshing || environmentIds.length === 0}
          onClick={() => void refreshFromHost(environmentIds)}
        >
          {gt`Refresh Radar`}
        </Button>
      </div>
      {query.isPending && sections.length === 0 ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner aria-hidden size="sm" />
          {gt`Loading pull requests…`}
        </p>
      ) : null}
      {query.error ? (
        <p role="alert" className="text-sm text-destructive">
          {query.error.message}
        </p>
      ) : null}
      {sections.map(({ environmentId, snapshot, rows, issues }) => (
        <section
          key={environmentId}
          aria-label={environmentLabels.get(environmentId) ?? snapshot.login}
          className="space-y-3"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <h3 className="font-medium text-foreground">
              {environmentLabels.get(environmentId) ?? environmentId} · {snapshot.login}
            </h3>
            {snapshot.jiraState !== "ok" ? <span>{gt`Jira unavailable`}</span> : null}
            {snapshot.sessionsState !== "ok" ? <span>{gt`Threads unavailable`}</span> : null}
            {snapshot.warnings?.includes("runs-unavailable") ? (
              <span>{gt`Agent Context unavailable`}</span>
            ) : null}
            {snapshot.warnings?.includes("marks-unreadable") ? (
              <span>{gt`Radar marks could not be read`}</span>
            ) : null}
            {snapshot.warnings?.includes("github-truncated") ? (
              <span>{gt`Some pull requests may be missing`}</span>
            ) : null}
          </div>
          {snapshot.githubStale === true ? (
            <p role="status" className="text-sm text-muted-foreground">
              {gt`Pull requests unavailable`}
            </p>
          ) : null}
          {rows.length === 0 && issues.length === 0 ? (
            <p className="text-sm text-muted-foreground">{gt`No matching pull requests`}</p>
          ) : null}
          <div className="grid gap-3 xl:grid-cols-2">
            {LANES.map(({ id }) => {
              const laneRows = rows.filter((row) => row.lane === id);
              const name = resolve(laneNames[id]);
              return (
                <section
                  key={id}
                  aria-label={name}
                  className="min-w-0 rounded-lg border bg-muted/30 p-2"
                >
                  <h4 className="mb-2 flex justify-between px-1 text-xs font-semibold">
                    <span>{name}</span>
                    <span className="tabular-nums text-muted-foreground">{laneRows.length}</span>
                  </h4>
                  <ul className="space-y-2">
                    {laneRows.map((row) => (
                      <RadarCard
                        key={row.id}
                        row={row}
                        snapshot={snapshot}
                        environmentId={environmentId}
                        workspaceRoot={
                          projects.find(
                            (project) =>
                              project.environmentId === environmentId &&
                              project.id === row.projectId,
                          )?.workspaceRoot
                        }
                        onChange={() => query.refresh()}
                        onHostChange={() => void refreshFromHost([environmentId])}
                      />
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
          {issues.length > 0 ? (
            <section className="rounded-lg border p-3">
              <h4 className="mb-2 text-xs font-semibold">{gt`Jira work without a pull request`}</h4>
              <ul className="space-y-2 text-sm">
                {issues.map((issue) => (
                  <li key={issue.key}>
                    {snapshot.jiraSite ? (
                      <a
                        className="hover:underline"
                        href={`${snapshot.jiraSite}/browse/${encodeURIComponent(issue.key)}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {issue.key} · {issue.summary}
                      </a>
                    ) : (
                      <span>
                        {issue.key} · {issue.summary}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </section>
      ))}
    </div>
  );
}
