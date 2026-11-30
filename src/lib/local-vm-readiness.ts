import { LocalizedPanelError } from "./computer-messages";
import { t } from "./i18n";

export async function waitForLocalVmReady<T extends { ready: boolean; container: string; problem: string | null }>(
  initial: T,
  read: () => Promise<T>,
  signal: AbortSignal,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let status = initial;
  while (!status.ready && status.container === "running" && Date.now() < deadline) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => { window.clearTimeout(timer); reject(signal.reason); };
      const timer = window.setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 2_000);
      signal.addEventListener("abort", abort, { once: true });
    });
    status = await read();
  }
  signal.throwIfAborted();
  return status;
}

/** What a start that did not end ready tells the person: a desktop that stopped again has no problem of its own to show. */
export function localVmStartFailure(status: { container: string; problem: string | null }): Error {
  return status.container === "stopped"
    ? new LocalizedPanelError("computer.err.vmStoppedAfterStart")
    : new Error(status.problem ?? t("computer.err.vmNotReady"));
}
