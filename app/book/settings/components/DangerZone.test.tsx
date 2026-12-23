import "../../../../tests/_lib/dom";

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { accountDeleteError } from "../lib/account-delete-core";
import { DangerZone } from "./DangerZone";

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  document.body.style.paddingRight = "";
});

test("ACCT-07: the delete dialog says what happens to billing, including App Store subscriptions", async () => {
  const view = render(<DangerZone onDeactivate={async () => {}} onDelete={async () => {}} />);
  fireEvent.click(view.getByRole("button", { name: /Delete account/ }));

  const dialog = await waitFor(() => view.getByRole("dialog"));
  const text = dialog.textContent ?? "";
  assert.match(text, /subscription/i);
  assert.match(text, /App Store/);
});

test("ACCT-16: the deactivate dialog says a web subscription stops renewing and access lasts to the period end", async () => {
  const view = render(<DangerZone onDeactivate={async () => {}} onDelete={async () => {}} />);
  fireEvent.click(view.getByRole("button", { name: /Deactivate account/ }));
  const dialog = await waitFor(() => view.getByRole("dialog"));
  const text = dialog.textContent ?? "";
  assert.match(text, /subscription will stop renewing/);
  assert.match(text, /until the end of the period/);
});

test("ACCT-15: a failed deactivate keeps the dialog open with its error", async () => {
  const view = render(
    <DangerZone
      onDeactivate={async () => {
        throw new Error("failed");
      }}
      onDelete={async () => {}}
    />,
  );
  fireEvent.click(view.getByRole("button", { name: /Deactivate account/ }));
  const dialog = await waitFor(() => view.getByRole("dialog"));
  fireEvent.click(within(dialog).getByRole("button", { name: /^Deactivate$/ }));
  await waitFor(() => assert.match(within(dialog).getByRole("alert").textContent ?? "", /couldn't deactivate/));
  assert.ok(view.getByRole("dialog"), "the dialog is still open");
});

test("a failed delete says the account is still active only when the reply proves it", async () => {
  const failures: Error[] = [
    accountDeleteError(400),
    new TypeError("Failed to fetch"),
    // After an attempt without an answer, a refusal proves nothing any more.
    accountDeleteError(403),
  ];
  const view = render(
    <DangerZone
      onDeactivate={async () => {}}
      onDelete={async () => {
        throw failures.shift()!;
      }}
    />,
  );
  fireEvent.click(view.getByRole("button", { name: /Delete account/ }));
  const dialog = await waitFor(() => view.getByRole("dialog"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  fireEvent.change(within(dialog).getByPlaceholderText("Type DELETE"), { target: { value: "DELETE" } });

  const attempt = async (expected: RegExp, never: RegExp) => {
    fireEvent.click(await waitFor(() => within(dialog).getByRole("button", { name: "Permanently delete" })));
    await waitFor(() => assert.match(within(dialog).getByRole("alert").textContent ?? "", expected));
    assert.doesNotMatch(within(dialog).getByRole("alert").textContent ?? "", never);
  };
  await attempt(/still active/, /confirm/);
  await attempt(/couldn't confirm that your account was deleted\. Please try again/, /still active/);
  await waitFor(() => within(dialog).getByRole("button", { name: "Permanently delete" }));
  await attempt(/couldn't confirm/, /still active/);
  assert.equal(failures.length, 0);
});

test("only a refusal before any work counts as proof", () => {
  const proves = (status: number) => accountDeleteError(status).constructor !== Error;
  assert.deepEqual([400, 403, 429].map(proves), [true, true, true]);
  assert.deepEqual([401, 408, 500, 502, 503, 504].map(proves), [false, false, false, false, false, false]);
});
