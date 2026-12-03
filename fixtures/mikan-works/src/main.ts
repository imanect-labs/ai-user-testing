import { DEMO_PASSWORD, DEMO_USERS, parseDefectSpec, seedDemo, startMikan } from "./index.ts";

const port = Number(process.env.MIKAN_PORT ?? 4900);
const defects = parseDefectSpec(process.env.MIKAN_DEFECTS);
const testToken = process.env.MIKAN_TEST_TOKEN ?? "mikan-test-token";

const m = await startMikan({ port, defects, testToken, ...(process.env.MIKAN_DB ? { dbPath: process.env.MIKAN_DB } : {}) });
if (process.env.MIKAN_DEMO === "1") {
  await seedDemo(m.mk);
  console.log(`[mikan] デモテナント「みかん商事」を作成しました（パスワードはすべて ${DEMO_PASSWORD}）: ${DEMO_USERS.map((u) => u[0]).join(", ")}`);
}
console.log(`[mikan] ${m.url} で起動しました（有効な欠陥: ${m.mk.defects.list().join(", ") || "なし"}）`);

const stop = () => {
  void m.close().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
