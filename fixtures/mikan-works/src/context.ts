import type { Clock } from "./clock.ts";
import type { Db, UserRow } from "./db.ts";
import type { Defects } from "./defects.ts";

/** アプリ全体で共有する依存（DB・欠陥フラグ・時計）。 */
export interface Mikan {
  db: Db;
  defects: Defects;
  clock: Clock;
  testToken: string;
}

export type Env = {
  Variables: {
    mk: Mikan;
    user: UserRow | null;
    sessionId: string | null;
  };
};

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 500,
    message: string,
  ) {
    super(message);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
