import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Api } from "./api";

const resource = vi.hoisted(() => vi.fn());
vi.mock("./components", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./components")>()),
  useResource: resource,
}));

import { GraphPage } from "./GraphPage";

it("does not claim no symbols exist when the symbol search failed", () => {
  resource.mockReturnValue({
    data: null,
    error: "Symbol search failed",
    loading: false,
    reload: vi.fn(),
  });
  const html = renderToStaticMarkup(
    <GraphPage api={vi.fn() as unknown as Api} indexVersion={0} active />,
  );
  expect(html).toContain("Symbol search failed");
  expect(html).not.toContain("No symbols found");
});
