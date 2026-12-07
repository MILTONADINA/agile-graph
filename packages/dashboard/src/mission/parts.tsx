import { createContext, useContext, type ReactNode } from "react";
import type { MissionBoard, StageState } from "../types";
import type { Scope } from "./scope";
import { missionTime } from "../view-model";

type Open = (key: string, opener?: HTMLElement | null) => void;
export const OpenContext = createContext<Open>(() => undefined);
export const useOpen = () => useContext(OpenContext);

export function Bar({
  share,
  label,
  decorative = false,
}: {
  share: number;
  label: string;
  decorative?: boolean;
}) {
  const clamped = Math.max(0, Math.min(100, share));
  return (
    <span
      className="mission-bar"
      {...(decorative
        ? { "aria-hidden": true }
        : {
            role: "progressbar",
            "aria-label": label,
            "aria-valuemin": 0,
            "aria-valuemax": 100,
            "aria-valuenow": Math.round(clamped),
          })}
    >
      <i style={{ width: `${clamped}%` }} />
    </span>
  );
}

export function Observed({ at }: { at: string }) {
  return (
    <time className="mission-observed" dateTime={at}>
      observed {missionTime(at)}
    </time>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="mission-empty">{children}</p>;
}

export function NoData({ what }: { what: string }) {
  return (
    <Empty>
      This engine does not send {what} data yet. Update the engine and reload.
    </Empty>
  );
}

/** A button that opens an entity in the drawer. */
export function Hit({
  entity,
  className,
  label,
  title,
  children,
}: {
  entity: string;
  className?: string;
  label?: string;
  title?: string;
  children: ReactNode;
}) {
  const open = useOpen();
  return (
    <button
      type="button"
      className={`mission-hit${className ? ` ${className}` : ""}`}
      aria-label={label}
      title={title}
      data-entity={entity}
      onClick={(event) => open(entity, event.currentTarget)}
    >
      {children}
    </button>
  );
}

export function StateDot({ state }: { state: StageState }) {
  return <span className={`mission-state st-${state}`} aria-hidden="true" />;
}

export function Pill({
  state,
  children,
}: {
  state: StageState;
  children: ReactNode;
}) {
  return <b className={`mission-pill st-${state}`}>{children}</b>;
}

export const STATE_LEGEND: { state: StageState; label: string }[] = [
  { state: "done", label: "done" },
  { state: "active", label: "active" },
  { state: "blocked", label: "blocked" },
  { state: "waiting", label: "waiting" },
  { state: "todo", label: "to do" },
];

export function Legend() {
  return (
    <ul className="mission-legend" aria-label="Legend">
      {STATE_LEGEND.map((entry) => (
        <li key={entry.state}>
          <StateDot state={entry.state} /> {entry.label}
        </li>
      ))}
    </ul>
  );
}

export function Scoped({ name }: { name: string | null }) {
  return name ? (
    <p className="mission-note">
      This list is not tied to a milestone, so “{name}” does not narrow it.
    </p>
  ) : null;
}

export type Level = "plain" | "developer";
export interface ViewProps {
  board: MissionBoard;
  scope: Scope;
  query: string;
  level: Level;
}
