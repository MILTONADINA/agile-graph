import type { BoardFlow, FlowKey, MissionBoard, RoleCard } from "../types";
import { effortLabel } from "./board-model";
import { roleView } from "./role-model";
import { entityKey } from "./entities";
import { Hit } from "./parts";

export const FLOW_TILES: { key: FlowKey; label: string }[] = [
  { key: "mergedToday", label: "merged today" },
  { key: "openPrs", label: "open pull requests" },
  { key: "inProgress", label: "in progress" },
  { key: "rejectedToday", label: "rejected today" },
  { key: "fixRoundsToday", label: "fix rounds today" },
];

/** Who fills a role today, in plain words. */
export function filledByText(role: RoleCard): string {
  if (role.filledBy.length === 0) return "Nobody has run a job for it today";
  return role.filledBy
    .map((entry) => {
      const effort = effortLabel(entry.effort);
      return `${entry.engine} · ${entry.model}${effort ? ` · ${effort}` : ""}${
        entry.jobs > 1 ? ` (${entry.jobs} jobs)` : ""
      }`;
    })
    .join("; ");
}

export function RoleCards({
  roles,
  board,
}: {
  roles: RoleCard[];
  board: MissionBoard;
}) {
  return (
    <ul className="bd-roles" aria-label="Roles">
      {roles.map((role) => {
        const view = roleView(board, role);
        const lead = role.id === "orchestrator";
        if (view.dimmed !== null)
          return (
            <li
              key={role.id}
              className={`bd-role idle kind-${view.kind}`}
              data-role={role.id}
            >
              <Hit entity={entityKey("role", role.id)}>
                <span className="bd-idle-line">
                  <span className="bd-role-title">{role.title}</span>
                  <span className="mission-evidence">{view.dimmed}</span>
                </span>
              </Hit>
            </li>
          );
        return (
          <li
            key={role.id}
            className={`bd-role kind-${view.kind}${lead ? " lead" : ""}`}
            data-role={role.id}
          >
            <Hit entity={entityKey("role", role.id)}>
              <span className="bd-role-title">{role.title}</span>
              {view.filled.top.map((line) => (
                <span key={line} className="mission-evidence bd-filled">
                  {line}
                </span>
              ))}
              <span className="bd-role-does">{role.does}</span>
              <span className="bd-owes">
                <b
                  className={
                    view.unknown !== null || role.owes.count > 0
                      ? "bd-big due"
                      : "bd-big"
                  }
                >
                  {view.count}
                </b>
                <span>{role.owes.label}</span>
              </span>
              {view.unknown !== null && (
                <span className="bd-unknown">{view.unknown}</span>
              )}
              {view.today !== null && (
                <span className="mission-evidence">{view.today}</span>
              )}
            </Hit>
            {view.filled.more.length > 0 && (
              <details className="bd-more-filled">
                <summary>+{view.filled.more.length} more</summary>
                <ul>
                  {view.filled.more.map((line) => (
                    <li key={line} className="mission-evidence">
                      {line}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function FlowTiles({ flow }: { flow: BoardFlow }) {
  return (
    <ul className="bd-flow" aria-label="Flow">
      {FLOW_TILES.map(({ key, label }) => (
        <li key={key}>
          <Hit entity={entityKey("flow", key)}>
            <b className="bd-big">{flow[key]?.count ?? 0}</b>
            <span>{label}</span>
          </Hit>
        </li>
      ))}
    </ul>
  );
}

export const hasTeam = (board: MissionBoard): boolean =>
  Boolean(board.roles && board.roles.length > 0);
