import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import type { Hono } from "hono";
import { createApp } from "./app.tsx";
import { Clock } from "./clock.ts";
import type { Env, Mikan } from "./context.ts";
import { Db } from "./db.ts";
import { Defects, type DefectSpec } from "./defects.ts";

export { ALL_DEFECTS, Defects, parseDefectSpec, type DefectId, type DefectSpec } from "./defects.ts";
export { DEMO_PASSWORD, DEMO_TENANT, DEMO_USERS, seedDemo } from "./seed.ts";
export { PROBE_NAMES } from "./domain/probes.ts";

export interface MikanOptions {
  /** SQLite のパス。省略時はメモリ上。 */
  dbPath?: string;
  /** 有効にする欠陥。既定は "all"。 */
  defects?: DefectSpec;
  /** `/__test/*` に必要な X-Test-Token。既定は "mikan-test-token"。 */
  testToken?: string;
  /** 現在時刻の注入（シミュレータの仮想時刻）。 */
  now?: () => Date;
}

export interface MikanInstance {
  app: Hono<Env>;
  db: Db;
  mk: Mikan;
  setDefects(spec: DefectSpec): void;
  setNow(now: Date | (() => Date) | null): void;
}

export function createMikan(opts: MikanOptions = {}): MikanInstance {
  const db = new Db(opts.dbPath ?? ":memory:");
  const mk: Mikan = {
    db,
    defects: new Defects(opts.defects ?? "all"),
    clock: new Clock(opts.now),
    testToken: opts.testToken ?? "mikan-test-token",
  };
  return {
    app: createApp(mk),
    db,
    mk,
    setDefects: (spec) => mk.defects.set(spec),
    setNow: (now) => mk.clock.set(now),
  };
}

export interface RunningMikan extends MikanInstance {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startMikan(opts: MikanOptions & { port?: number; hostname?: string } = {}): Promise<RunningMikan> {
  const inst = createMikan(opts);
  const hostname = opts.hostname ?? "127.0.0.1";
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: inst.app.fetch, port: opts.port ?? 4900, hostname }, () => resolve(s));
    s.once("error", reject);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    ...inst,
    url: `http://${hostname}:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        const srv = server as unknown as { closeAllConnections?: () => void };
        srv.closeAllConnections?.();
        server.close(() => {
          inst.db.close();
          resolve();
        });
      }),
  };
}
