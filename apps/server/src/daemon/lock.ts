import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";

/**
 * 二重起動を防ぐロックファイル（pid を書く）。前のプロセスが残したファイルでも、そのプロセスが生きていなければ取り直す。
 */
export class DaemonLock {
  private held = false;
  constructor(readonly path: string) {}

  /** 取れたら true。ほかの daemon が動いていれば、その pid を添えて失敗する。 */
  acquire(): { ok: true } | { ok: false; pid: number } {
    for (let i = 0; i < 2; i++) {
      try {
        const fd = openSync(this.path, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        this.held = true;
        return { ok: true };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number(readFileSync(this.path, "utf8").trim());
        if (pid && pid !== process.pid && alive(pid)) return { ok: false, pid };
        try {
          unlinkSync(this.path); // 持ち主のいないロック
        } catch {
          /* 競合して誰かが消した */
        }
      }
    }
    return { ok: false, pid: Number(readFileSync(this.path, "utf8").trim()) };
  }

  release(): void {
    if (!this.held) return;
    try {
      if (Number(readFileSync(this.path, "utf8").trim()) === process.pid) unlinkSync(this.path);
    } catch {
      /* 既に無い */
    }
    this.held = false;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
