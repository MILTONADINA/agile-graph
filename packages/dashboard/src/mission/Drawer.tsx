import { useEffect, useRef } from "react";
import type { MissionBoard } from "../types";
import { describeEntity } from "./describe";
import type { Link, Section } from "./entities";
import { shouldReturnFocus } from "./focus";
import { StateDot } from "./parts";

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])';

function LinkList({ links, go }: { links: Link[]; go: (key: string) => void }) {
  return (
    <ul className="drawer-links">
      {links.map((link) => (
        <li key={link.key}>
          <button type="button" onClick={() => go(link.key)}>
            {link.state && <StateDot state={link.state} />} {link.label}
          </button>
        </li>
      ))}
    </ul>
  );
}

function SectionView({
  section,
  go,
}: {
  section: Section;
  go: (key: string) => void;
}) {
  const hasBody =
    (section.facts?.length ?? 0) +
      (section.paragraphs?.length ?? 0) +
      (section.links?.length ?? 0) +
      (section.steps?.length ?? 0) >
    0;
  return (
    <section className="drawer-section">
      <h3>{section.title}</h3>
      {section.steps && section.steps.length > 0 && (
        <ol className="drawer-steps" aria-label={section.title}>
          {section.steps.map((step) => (
            <li key={step.key}>
              <button
                type="button"
                className={step.state ? `st-${step.state}` : undefined}
                onClick={() => go(step.key)}
              >
                <span className="drawer-step-dot" aria-hidden="true" />
                {step.label}
              </button>
            </li>
          ))}
        </ol>
      )}
      {section.facts && section.facts.length > 0 && (
        <dl className="drawer-facts">
          {section.facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {section.paragraphs?.map((text, index) => (
        <p key={`${index}-${text}`}>{text}</p>
      ))}
      {section.links && section.links.length > 0 && (
        <LinkList links={section.links} go={go} />
      )}
      {!hasBody && section.empty && (
        <p className="drawer-empty">{section.empty}</p>
      )}
    </section>
  );
}

/** The detail panel for the entity on top of the stack. */
export function Drawer({
  board,
  stack,
  go,
  back,
  close,
}: {
  board: MissionBoard;
  stack: string[];
  go: (key: string) => void;
  back: () => void;
  close: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const top = stack[stack.length - 1];
  const model = top ? describeEntity(board, top) : null;

  useEffect(() => {
    panel.current?.focus();
  }, [top]);

  // A refresh can unmount the focused link; focus then falls to the body and
  // Tab and Escape would miss the dialog. After every commit, and whenever
  // focus moves, pull it back to the heading if it left the dialog.
  const open = Boolean(top);
  useEffect(() => {
    if (!open) return;
    const keepFocus = () => {
      const dialog = panel.current;
      if (!shouldReturnFocus({ open, dialog, active: document.activeElement }))
        return;
      const heading = dialog?.querySelector<HTMLElement>("#drawer-title");
      (heading ?? dialog)?.focus({ preventScroll: true });
    };
    keepFocus();
    document.addEventListener("focusin", keepFocus);
    return () => document.removeEventListener("focusin", keepFocus);
  });

  if (!top) return null;
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab" || !panel.current) return;
    const nodes = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (nodes.length === 0) {
      event.preventDefault();
      return;
    }
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panel.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };
  return (
    <div
      className="drawer-scrim"
      onMouseDown={(e) => e.target === e.currentTarget && close()}
    >
      <aside
        ref={panel}
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="drawer-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <header className="drawer-head">
          <div className="drawer-nav">
            {stack.length > 1 && (
              <button type="button" onClick={back}>
                ← Back
              </button>
            )}
            <button type="button" className="drawer-close" onClick={close}>
              Close
            </button>
          </div>
          {model ? (
            <>
              <span className="drawer-kind">{model.subtitle}</span>
              <h2 id="drawer-title" tabIndex={-1}>
                {model.title}
              </h2>
              <span className={`mission-pill st-${model.status.state}`}>
                {model.status.label}
              </span>
            </>
          ) : (
            <h2 id="drawer-title" tabIndex={-1}>
              This item is no longer on the board
            </h2>
          )}
        </header>
        {model ? (
          model.sections.map((section) => (
            <SectionView key={section.title} section={section} go={go} />
          ))
        ) : (
          <p className="drawer-empty">
            It may have been finished, renamed or removed since you opened it.
            Go back or close this panel.
          </p>
        )}
      </aside>
    </div>
  );
}
