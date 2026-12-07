import type { ArchitectureBox, MissionBoard } from "../types";
import { boxText, isPeople, percentText } from "./arch-model";
import { boxStatus, entityKey } from "./entities";
import { Bar, Hit } from "./parts";

export function BoxCard({
  board,
  box,
}: {
  board: MissionBoard;
  box: ArchitectureBox;
}) {
  const text = boxText(board, box);
  const people = isPeople(box);
  const state = text.live?.red ? "blocked" : boxStatus(box).state;
  return (
    <div data-box={box.id} className={`mission-box st-${state}`}>
      <Hit entity={entityKey("box", box.id)}>
        <span className="mission-item-head">
          <span>{box.title}</span>
          {text.percent !== null ? (
            <b>{percentText(text.percent)}</b>
          ) : text.owes === null && !people ? (
            <b>no item</b>
          ) : null}
        </span>
        {box.subtitle && (
          <span className="mission-evidence">{box.subtitle}</span>
        )}
        {people ? (
          text.owes && (
            <span
              className={
                box.owes?.unknown ? "bd-owes-line bd-unknown" : "bd-owes-line"
              }
            >
              {text.owes}
            </span>
          )
        ) : (
          <>
            {text.names && <span className="bd-names">{text.names}</span>}
            {box.items.length > 0 && (
              <>
                <Bar
                  share={text.percent ?? 0}
                  label={`${box.title} progress`}
                  decorative
                />
                <span className="mission-evidence">{text.proven}</span>
              </>
            )}
          </>
        )}
        {text.live && (
          <span className={text.live.red ? "mission-flag" : "mission-evidence"}>
            Live check: {text.live.title}, {text.live.status}
          </span>
        )}
        {box.flags.length > 0 && (
          <span className="mission-flag">{box.flags.join("; ")}</span>
        )}
      </Hit>
    </div>
  );
}
