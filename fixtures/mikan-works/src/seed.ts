import type { Mikan } from "./context.ts";
import type { Role } from "./db.ts";
import { createTenant, createUser } from "./domain/org.ts";
import { decide, submitRequest } from "./domain/requests.ts";

export const DEMO_TENANT = "demo";
export const DEMO_PASSWORD = "mikan123";

/** デモ用の社員（ユーザー名, 氏名, 部署, 役割, 上長）。パスワードはすべて DEMO_PASSWORD。 */
export const DEMO_USERS: [string, string, string, Role, string | null][] = [
  ["shacho", "柑橘 太郎", "経営企画部", "admin", null],
  ["eigyo-bucho", "伊予 花子", "営業部", "manager", "shacho"],
  ["tanaka", "田中 一郎", "営業部", "member", "eigyo-bucho"],
  ["suzuki", "鈴木 美咲", "営業部", "member", "eigyo-bucho"],
  ["kaihatsu-bucho", "清見 健", "開発部", "manager", "shacho"],
  ["sato", "佐藤 翔太", "開発部", "member", "kaihatsu-bucho"],
  ["keiri", "八朔 由美", "経理部", "accounting", "shacho"],
  ["jinji", "文旦 誠", "人事部", "hr", "shacho"],
];

/** デモテナント（みかん商事）を作る。既にあれば何もしない。 */
export async function seedDemo(mk: Mikan): Promise<void> {
  if (!createTenant(mk, DEMO_TENANT, "みかん商事")) return;
  for (const [username, name, dept, role, manager] of DEMO_USERS) {
    createUser(mk, { tenant_id: DEMO_TENANT, username, password: DEMO_PASSWORD, display_name: name, department: dept, role, manager_username: manager });
  }
  const today = mk.clock.today();
  const month = today.slice(0, 7);
  const samples: [string, string, number, string, "draft" | "submit" | "manager" | "accounting"][] = [
    ["tanaka", "旅費交通費", 1280, "A社訪問（品川→新橋）", "submit"],
    ["tanaka", "会議費", 3200, "B社との打合せ", "accounting"],
    ["suzuki", "消耗品費", 860, "ボールペン・付箋", "manager"],
    ["suzuki", "接待交際費", 15400, "C社との会食", "submit"],
    ["sato", "新聞図書費", 4180, "技術書", "accounting"],
    ["sato", "通信費", 520, "見積書の郵送", "draft"],
  ];
  for (const [username, category, amount, note, stage] of samples) {
    const u = mk.db.userByName(username)!;
    const now = mk.clock.iso();
    const { lastId } = mk.db.run(
      "INSERT INTO requests (tenant_id, kind, requester_id, status, department, date, category, amount, note, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      DEMO_TENANT,
      "expense",
      u.id,
      "下書き",
      u.department,
      `${month}-01`,
      category,
      amount,
      note,
      now,
      now,
    );
    if (stage === "draft") continue;
    let r = submitRequest(mk, mk.db.request(lastId)!, u);
    if (stage === "submit") continue;
    const manager = mk.db.user(u.manager_id)!;
    r = await decide(mk, manager, r.id, { action: "approve", version: r.version, stage: "manager", comment: "" });
    if (stage === "manager") continue;
    await decide(mk, mk.db.userByName("keiri")!, r.id, { action: "approve", version: r.version, stage: "accounting", comment: "" });
  }
}
