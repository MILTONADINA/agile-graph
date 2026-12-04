/**
 * Whether an open dialog must pull focus back in: focus is outside it, which
 * includes falling to the body or nowhere after the focused node unmounted.
 */
export function shouldReturnFocus(state: {
  open: boolean;
  dialog: { contains(node: Node | null): boolean } | null;
  active: Node | null;
}): boolean {
  if (!state.open || !state.dialog) return false;
  return !state.dialog.contains(state.active);
}
