import { followDefaultPlan, resolveMicPlan, type MicPlan } from '../micRouting'

/**
 * The microphone plan of the default route, kept in memory between recordings.
 *
 * Opening the microphone must not wait for any IPC answer, and the default route cannot be
 * planned without one: with a virtual default endpoint (a virtual cable) the right device is
 * a real input that only the native endpoint list and the web device list can name. So a
 * recording opens this prepared plan first and verifies the route while the microphone opens;
 * the plan is refreshed off the start path (on settings refreshes and on device changes) and
 * after every verification, so a start after the first one already opens the right device.
 *
 * It holds only a hint. The verification after the first open has the last word, and a plan
 * that turns out wrong costs one reopen, as the unmapped route always did.
 */
export class PreparedMicPlan {
  private plan: MicPlan | null = null
  /** Bumped by every write and every refresh that starts, so a refresh that lands late is dropped. */
  private version = 0

  /** The plan the first open of a default-route start uses; the system default until one is known. */
  initial(): MicPlan {
    return this.plan ?? followDefaultPlan()
  }

  /** Keeps a verified plan for the next start. */
  remember(plan: MicPlan): void {
    this.version++
    this.plan = plan
  }

  /** Drops a plan whose device could not be opened. */
  forget(): void {
    this.version++
    this.plan = null
  }

  /**
   * Plans the default route in full and keeps the answer, unless a newer write or refresh came
   * first. Never call this on the start path: it waits for the native endpoint list.
   */
  async refresh(): Promise<void> {
    const version = ++this.version
    const { plan } = await resolveMicPlan('')
    if (version === this.version) this.plan = plan
  }
}
