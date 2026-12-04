/** A duration in the largest unit that reads naturally. */
export function span(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "an unknown time";
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return `${minutes} min`;
  const inHours = Math.round(minutes / 60);
  if (inHours < 48) return `${inHours} h`;
  return `${Math.round(inHours / 24)} days`;
}

/** "3 h ago" for a timestamp, or "at an unknown time" when it cannot be read. */
export function ago(at: string | null | undefined, now: Date): string {
  const parsed = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(parsed) || parsed > now.getTime() + 5000)
    return "at an unknown time";
  return `${span(now.getTime() - parsed)} ago`;
}

/** The first sentence of a text, cut to a length. */
export function sentence(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = /[.!?](?:\s|$)/.exec(flat);
  return (end ? flat.slice(0, end.index + 1) : flat).slice(0, max);
}
