// Web UI の目視確認用スクリーンショット（開発用）: pnpm exec tsx scripts/ui-shots.ts <storageDir> <outDir>
import { chromium } from "playwright";
import { Store } from "../packages/store/src/index.ts";
import { startServer } from "../apps/server/src/index.ts";
const store = new Store(process.argv[2] ?? "~/.aut");
const out = process.argv[3] ?? "reports/ui";
const srv = startServer({ store, port: 4877 });
const run = store.listRuns(1)[0]!;
const ep = store.episodes(run.id)[0]!;
const b = await chromium.launch();
for (const [name, path, w] of [["dashboard", "/", 1280], ["run", `/runs/${run.id}`, 1280], ["replay", `/runs/${run.id}/episodes/${ep.id}`, 1280], ["approvals", "/approvals", 1280], ["run-mobile", `/runs/${run.id}`, 390]] as const) {
  const p = await b.newPage({ viewport: { width: w, height: 900 } });
  await p.goto(srv.url + path);
  await p.screenshot({ path: `${out}/${name}.png`, fullPage: false });
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  console.log(name, overflow ? "横スクロールあり" : "ok");
  await p.close();
}
await b.close();
srv.close();
process.exit(0);
