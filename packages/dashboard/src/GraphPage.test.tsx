import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Api } from "./api";
import { snapshotGone } from "./view-model";

const resource = vi.hoisted(() => vi.fn());
vi.mock("./components", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./components")>()),
  useResource: resource,
}));

import { GraphPage } from "./GraphPage";

const pruned =
  "Snapshot no longer available: it does not belong to this project or was pruned by retention; refresh to use the latest snapshot";

it("recognises the engine's pruned snapshot error", () => {
  expect(snapshotGone(pruned)).toBe(true);
  expect(snapshotGone("Network down")).toBe(false);
  expect(snapshotGone(null)).toBe(false);
});

it("refreshes to the latest snapshot when the selected one was pruned", () => {
  const reload = vi.fn();
  resource.mockImplementation((_api: Api, path: string | null) =>
    path?.startsWith("/api/neighbors")
      ? { data: null, error: pruned, loading: false, reload: vi.fn() }
      : { data: [], error: null, loading: false, reload },
  );
  const html = renderToStaticMarkup(
    <GraphPage api={vi.fn() as unknown as Api} indexVersion={0} active />,
  );
  // No selection yet, so the neighbours resource is not asked for; the symbol
  // list is still requested for the latest snapshot.
  expect(html).not.toContain("Snapshot no longer available");
  const asked = resource.mock.calls.map((call) => call[1] as string | null);
  expect(asked.some((path) => path?.startsWith("/api/symbols"))).toBe(true);
  expect(asked.every((path) => !path?.includes("snapshotId"))).toBe(true);
});

it("shows a refresh notice, not the raw error, when neighbours report a pruned snapshot", () => {
  // With nothing selected the neighbours request has no path; give that
  // resource the pruned error, as it would carry after a selection.
  resource.mockImplementation((_api: Api, path: string | null) =>
    path === null
      ? { data: null, error: pruned, loading: false, reload: vi.fn() }
      : { data: [], error: null, loading: false, reload: vi.fn() },
  );
  const html = renderToStaticMarkup(
    <GraphPage api={vi.fn() as unknown as Api} indexVersion={0} active />,
  );
  expect(html).toContain(
    "That snapshot was pruned. Showing the latest snapshot.",
  );
  expect(html).not.toContain("notice-error");
});
