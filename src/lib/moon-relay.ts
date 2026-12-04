import { DurableObject } from "cloudflare:workers";

export type MoonAction = "list" | "save" | "preview" | "publish";
export type MoonCommand = { id: string; action: MoonAction; body: string };
export type MoonResult = { status: number; body: string };

type Pending = {
  command: MoonCommand;
  sent: boolean;
  finish: (result: MoonResult) => void;
};
type Poll = (command: MoonCommand | null) => void;

// There is one relay per paired node. D1 owns credentials and node ownership.
// An in-flight request is ephemeral and never re-executed after a relay restart.
export class MoonRelay extends DurableObject {
  private pending?: Pending;
  private poll?: Poll;

  dispatch(action: MoonAction, body: string): Promise<MoonResult> {
    if (this.pending) return Promise.resolve({status: 409, body: '{"error":"Moon is busy."}'});
    const command = {id: crypto.randomUUID(), action, body};
    return new Promise((resolve) => {
      const finish = (result: MoonResult) => {
        clearTimeout(timer);
        this.pending = undefined;
        resolve(result);
      };
      const timer = setTimeout(() => finish({status: 504, body: '{"error":"Moon did not respond."}'}), 48_000);
      const poll = this.poll;
      this.pending = {command, sent: Boolean(poll), finish};
      poll?.(command);
    });
  }

  take(): Promise<MoonCommand | null> {
    if (this.pending && !this.pending.sent) {
      this.pending.sent = true;
      return Promise.resolve(this.pending.command);
    }
    this.poll?.(null);
    return new Promise((resolve) => {
      const finish: Poll = (command) => {
        clearTimeout(timer);
        if (this.poll === finish) this.poll = undefined;
        resolve(command);
      };
      const timer = setTimeout(() => finish(null), 18_000);
      this.poll = finish;
    });
  }

  complete(id: string, result: MoonResult): void {
    if (this.pending?.command.id === id && this.pending.sent) this.pending.finish(result);
  }

  revoke(): void {
    this.poll?.(null);
    this.pending?.finish({status: 410, body: '{"error":"Moon was disconnected."}'});
  }
}
