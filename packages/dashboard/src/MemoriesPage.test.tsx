import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// Static rendering cannot click "Add memory", so open the editor by starting
// the only boolean state (`adding`) as true.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) =>
      (actual.useState as (value: unknown) => unknown)(
        initial === false ? true : initial,
      ),
  };
});

import { MemoriesPage } from "./MemoriesPage";

it("limits the memory text box to what the server accepts (16000 characters)", () => {
  const html = renderToStaticMarkup(
    <MemoriesPage api={(async () => []) as never} active={false} />,
  );
  expect(html).toContain('id="memory-text"');
  expect(html).toMatch(/<textarea[^>]*id="memory-text"[^>]*maxLength="16000"/);
});
