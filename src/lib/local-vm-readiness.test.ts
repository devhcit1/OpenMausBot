import { expect, it } from "vitest";

import { panelErrorText } from "./computer-messages";
import { localVmStartFailure } from "./local-vm-readiness";

it("says a desktop stopped right after starting, rather than showing Start again with nothing said", () => {
  expect(panelErrorText(localVmStartFailure({ container: "stopped", problem: null })))
    .toBe("The private desktop stopped right after starting. Try again; if it keeps stopping, the server's log says why.");
});

it("shows the runtime's problem for a desktop that is up but never got ready", () => {
  expect(panelErrorText(localVmStartFailure({ container: "running", problem: "Timed out waiting for the Local VM desktop." })))
    .toBe("Timed out waiting for the Local VM desktop.");
});

it("says the desktop isn't ready when the runtime gives no problem", () => {
  expect(panelErrorText(localVmStartFailure({ container: "running", problem: null }))).toBe("The private desktop isn't ready");
});
