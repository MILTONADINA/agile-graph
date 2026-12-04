import { expect, test } from "@playwright/test";

test.skip(
  process.env.GRAPH_E2E_FIXTURE !== "1",
  "Mutations only run in the disposable fixture, never against a live project.",
);

test("the page hands over the accept command instead of accepting, and repository sharing and plan creation persist through the real API", async ({
  page,
}, testInfo) => {
  await page.goto(
    `/#token=${encodeURIComponent(process.env.GRAPH_E2E_TOKEN!)}`,
  );
  // The board opens first: what the graph is doing and what needs a person.
  await expect(
    page.getByRole("heading", {
      name: "What the graph is doing, and what needs you.",
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Context", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Start with the right context." }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Memory", exact: true }).click();
  await page.getByRole("button", { name: "Add memory" }).click();
  const note = `Browser ${testInfo.project.name}: preserve source references when retrieving context.`;
  await page
    .getByRole("textbox", { name: "What should this project remember?" })
    .fill(note);
  await page.getByRole("button", { name: "Save proposal" }).click();
  const record = page.locator("article.memory-card").filter({ hasText: note });
  await expect(record.getByText("proposed", { exact: true })).toBeVisible();
  // Accepting takes a person at a terminal: the page gives the command and
  // the server refuses the route, so the memory stays proposed.
  await expect(
    record.getByRole("button", { name: "Accept", exact: true }),
  ).toHaveCount(0);
  await record.getByRole("button", { name: "Copy command" }).click();
  await expect(record.getByRole("status")).toContainText(
    "Run this in your terminal to accept",
  );
  await expect(
    record.getByRole("textbox", { name: "Command to accept this memory" }),
  ).toHaveValue(/^graph-engine memory-accept \S+$/);
  await expect(record.getByText("proposed", { exact: true })).toBeVisible();
  const refused = await page.request.post(
    `/api/memories/${await record
      .getByRole("textbox", { name: "Command to accept this memory" })
      .inputValue()
      .then((command) => command.split(" ").pop())}/accept`,
    { headers: { Authorization: `Bearer ${process.env.GRAPH_E2E_TOKEN!}` } },
  );
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error).toBe("owner-terminal-required");
  await expect(record.getByText("proposed", { exact: true })).toBeVisible();
  // Sharing works on a memory a person accepted at a terminal (seeded).
  const accepted = page.locator("article.memory-card").filter({
    hasText: `${process.env.GRAPH_E2E_ACCEPTED_NOTE!} (${testInfo.project.name})`,
  });
  await accepted.getByRole("button", { name: "Share to repository" }).click();
  await expect(accepted.getByText("shared", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Shared knowledge written to" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Runs", exact: true }).click();
  await page.getByRole("button", { name: "New run", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Objective", exact: true })
    .fill("Inspect context retrieval behavior");
  await page
    .getByRole("textbox", { name: "Acceptance criteria" })
    .fill("Preserve existing source references");
  await page.getByRole("button", { name: "Create plan" }).click();
  await expect(page.locator(".plan-preview")).toContainText("fixture-local");
  await expect(
    page.getByRole("button", { name: "Start isolated run" }),
  ).toBeVisible();
  // Creating a plan must not begin paid/local inference or create a run.
  await expect(
    page.getByRole("heading", { name: "No runs yet" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a person rejects a memory proposal with a reason", async ({
  page,
}, testInfo) => {
  await page.goto(
    `/#token=${encodeURIComponent(process.env.GRAPH_E2E_TOKEN!)}`,
  );
  await page.getByRole("button", { name: "Memory", exact: true }).click();
  await page.getByRole("button", { name: "Add memory" }).click();
  const note = `Browser ${testInfo.project.name}: a proposal a person rejects.`;
  await page
    .getByRole("textbox", { name: "What should this project remember?" })
    .fill(note);
  await page.getByRole("button", { name: "Save proposal" }).click();
  const record = page.locator("article.memory-card").filter({ hasText: note });
  await expect(record.getByText("proposed", { exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Reject", exact: true }).click();
  await record
    .getByRole("textbox", { name: "Why is this memory rejected?" })
    .fill("It repeats an existing constraint.");
  await record.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(record.getByText("rejected", { exact: true })).toBeVisible();
  await expect(
    record.getByText("Rejected: It repeats an existing constraint."),
  ).toBeVisible();
});
