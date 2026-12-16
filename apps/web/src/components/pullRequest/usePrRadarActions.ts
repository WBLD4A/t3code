import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type PrRadarRow } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { actionPrompt } from "@t3tools/shared/prRadar";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { usePullRequestActionRunner, usePullRequestHandoffs } from "./usePullRequestActions";

export function usePrRadarActions(
  environmentId: EnvironmentId,
  row: PrRadarRow,
  workspaceRoot: string | undefined,
  onChange: () => void,
  onHostChange: () => void,
) {
  const reference =
    row.projectId === undefined
      ? null
      : {
          projectId: row.projectId,
          host: "github.com",
          repository: row.repo,
          number: row.number,
        };
  const canMark = useAtomValue(pullRequestEnvironment.radarMark.permissionAtom(environmentId));
  const canWrite = useAtomValue(pullRequestEnvironment.runAction.permissionAtom(environmentId));
  const mark = useAtomCommand(pullRequestEnvironment.radarMark);
  const terminology = (
    sourceControlClients.findByChangeRequestUrl(row.url) ?? sourceControlClients.get(undefined)
  ).changeRequest;
  const action = usePullRequestActionRunner({
    environmentId,
    reference,
    terminology,
    headSha: row.headSha,
    onSuccess: onHostChange,
  });
  const handoffs = usePullRequestHandoffs({
    environmentId,
    detail:
      reference === null || workspaceRoot === undefined
        ? null
        : { projectId: reference.projectId, url: row.url, workspaceRoot },
  });
  const prompt = actionPrompt(row);
  return {
    canMark: canMark && row.lane !== "onhold",
    canChangeDraft: canWrite && reference !== null && row.role === "author",
    canStart: workspaceRoot !== undefined && reference !== null && prompt !== null,
    actionPending: action.actionPending,
    handoffPending: handoffs.handoff !== null,
    changeDraft: () => action.perform(row.isDraft ? "ready" : "draft"),
    start: () =>
      prompt === null ? Promise.resolve() : handoffs.startHandoff("radar", { prompt: prompt.text }),
    mark: async () => {
      const result = await mark({
        environmentId,
        input: {
          prs: [row.id],
          inProgress: row.heldLane === null,
          expectedUpdates: { [row.id]: row.updatedAt },
        },
      });
      if (result._tag === "Success") onChange();
    },
  };
}
