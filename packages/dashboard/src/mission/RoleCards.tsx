import type { BoardFlow, FlowKey, MissionBoard, RoleCard } from "../types";
import { duration, effortLabel } from "./board-model";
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

export function RoleCards({ roles }: { roles: RoleCard[] }) {
  return (
    <ul className="bd-roles" aria-label="Roles">
      {roles.map((role) => (
        <li
          key={role.id}
          className={`bd-role${role.id === "orchestrator" ? " lead" : ""}`}
        >
          <Hit entity={entityKey("role", role.id)}>
            <span className="bd-role-title">{role.title}</span>
            <span className="mission-evidence">{filledByText(role)}</span>
            <span className="bd-role-does">{role.does}</span>
            <span className="bd-owes">
              <b className={role.owes.count > 0 ? "bd-big due" : "bd-big"}>
                {role.owes.count}
              </b>
              <span>{role.owes.label}</span>
            </span>
            <span className="mission-evidence">
              {role.live} working now · {role.today.jobs} finished today
              {role.today.seconds > 0
                ? ` (${duration(role.today.seconds)})`
                : ""}
            </span>
          </Hit>
        </li>
      ))}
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
