/* 网页拓扑编辑修复的真实浏览器实测（Playwright + Chromium）。
 *
 * 自启 run_wsgi.py（等价于 Docker 镜像内的路由），覆盖：
 *  场景1 改下一跳后加/删行，其它输入不丢；
 *  场景2 删已切设备 -> 草稿分析报错 -> 放弃草稿 -> 原拓扑/进度/记录续跑至完成；
 *  场景3 草稿修正重试 + 映射规则（沿用/删后同名重加旧路由）+ 草稿期间确认批次
 *        + 应用前按最新进度重分析 + 应用后重排并跑完全程；
 *  场景4 应用门槛拦截（期间批次导致拟采用表成环）-> 不应用、放弃后续跑；
 *  场景5 拒绝暂停/重排回归 + 暂缓下发开关。
 *
 * 用法：node tests/browser_verify.mjs
 * 依赖：PLAYWRIGHT_MODULE 指向可导入的 playwright（默认 /tmp/pw-verify/...），
 *       浏览器缺系统库时用 LD_LIBRARY_PATH 指向本地解压的依赖目录。
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const EXTERNAL_BASE = process.env.VERIFY_BASE || "";
const PORT = process.env.VERIFY_PORT || "8011";
const BASE = EXTERNAL_BASE || `http://127.0.0.1:${PORT}`;
const PW_MODULE = process.env.PLAYWRIGHT_MODULE ||
  "/tmp/pw-verify/node_modules/playwright/index.mjs";
const LIB_PATH = "/tmp/pw-libs/root/usr/lib/x86_64-linux-gnu:/tmp/pw-libs/root/lib/x86_64-linux-gnu";
const SHOT_DIR = "/tmp/pw-verify/shots";
mkdirSync(SHOT_DIR, { recursive: true });

let PASS = 0, FAIL = 0;
function check(name, cond, detail = "") {
  if (cond) { PASS += 1; console.log(`  PASS  ${name}`); }
  else { FAIL += 1; console.log(`  FAIL  ${name}  ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 启动被测服务（纯标准库入口，路由与 Flask 版一致）；
//      设置 VERIFY_BASE 时改为直连外部服务（如 gunicorn+Flask / compose 映射端口） ----
let server = null;
if (!EXTERNAL_BASE) {
  server = spawn("python3", ["-I", "/workspace/run_wsgi.py"], {
    env: { ...process.env, PORT, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH || "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on("data", (d) => process.stderr.write(`[server-err] ${d}`));
  process.on("exit", () => { try { server.kill("SIGTERM"); } catch {} });
}

async function waitForServer() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/samples`);
      if (r.ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error("被测服务未在 16s 内启动");
}

const pw = await import(PW_MODULE);
const browser = await pw.chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
  env: { ...process.env, LD_LIBRARY_PATH: LIB_PATH },
});

async function newPage() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const calls = [];
  const pageErrors = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/analyze")) {
      try { calls.push({ body: JSON.parse(req.postData() || "{}") }); } catch {}
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err && err.stack || err)));
  page.__calls = calls;
  page.__pageErrors = pageErrors;
  return page;
}

async function waitText(page, sel, text, timeout = 15000) {
  await page.waitForFunction(
    ([s, t]) => {
      const el = document.querySelector(s);
      return !!el && el.textContent.includes(t);
    },
    [sel, text], { timeout });
}

const rowByRid = (page, rid) =>
  page.locator(`#router-body tr[data-rid="${rid.replace(/"/g, '\\"')}"]`);

async function setHop(page, rid, slot, kind, value) {
  const row = rowByRid(page, rid);
  await row.locator(`.hop-input[data-slot="${slot}"][data-kind="${kind}"]`).fill(value);
}

async function clickAndWaitAnalyze(page, locatorPromiseOrLocator, action) {
  const loc = typeof locatorPromiseOrLocator === "function"
    ? locatorPromiseOrLocator() : locatorPromiseOrLocator;
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/analyze"), { timeout: 20000 }),
    loc.click(),
  ]);
  await sleep(120);
  return resp;
}

async function waitReady(page, n = 6) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#router-body tr[data-uid]", { timeout: 15000 });
  await waitText(page, "#progress-text", `已切换 0 / ${n}`);
  await page.waitForSelector('#plan-area .plan-batch.active button[data-action="execute"]',
    { timeout: 15000 });
  await sleep(200);
}

async function runActivePlanToDone(page, maxClicks = 12) {
  for (let i = 0; i < maxClicks; i += 1) {
    if (await page.locator("#done-banner").isVisible().catch(() => false)) return true;
    const btn = page.locator('#plan-area .plan-batch.active button[data-action="execute"]').first();
    if (await btn.count() === 0) { await sleep(250); continue; }
    await clickAndWaitAnalyze(page, btn);
  }
  return page.locator("#done-banner").isVisible().catch(() => false);
}

async function scenario(name, fn) {
  const page = await newPage();
  try {
    console.log(`\n[${name}]`);
    await fn(page);
    const errs = page.__pageErrors;
    check(`${name} 无未捕获页面脚本错误`, errs.length === 0, errs.join("\n"));
  } catch (e) {
    FAIL += 1;
    console.log(`  FAIL  ${name} 场景异常：${e.message}`);
    try { await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: true }); } catch {}
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
await waitForServer();
console.log(`被测服务：${BASE}`);

// ============================ 场景 1 ============================
await scenario("场景1 改值后加删行不丢输入", async (page) => {
  await waitReady(page);
  await setHop(page, "R1", 0, 0, "ZZZ_KEEP_1");
  await setHop(page, "R2", 1, 1, "MARK_KEEP_2");
  // 改网段名（模型写回 + 表头实时更新）
  await page.fill("#net0", "NET-X");
  await page.waitForFunction(() => {
    const h = document.querySelector('[data-net-head="0"]');
    return h && h.textContent.includes("NET-X");
  });

  await page.click("#add-router");
  await page.waitForSelector('#router-body tr[data-uid]', { count: 7 });
  check("增加一行后共 7 行", await page.locator("#router-body tr[data-uid]").count() === 7);
  check("R1 刚填的下一跳在加行后保留",
    await rowByRid(page, "R1").locator('.hop-input[data-slot="0"][data-kind="0"]').inputValue()
      === "ZZZ_KEEP_1");
  check("R2 刚填的下一跳在加行后保留",
    await rowByRid(page, "R2").locator('.hop-input[data-slot="1"][data-kind="1"]').inputValue()
      === "MARK_KEEP_2");
  check("新行默认 ID 为 R7",
    await page.locator('#router-body tr[data-uid]').last().locator(".rid-input").inputValue() === "R7");
  check("网段改名后 R1 跳值仍在",
    await rowByRid(page, "R1").locator('.hop-input[data-slot="0"][data-kind="0"]').inputValue()
      === "ZZZ_KEEP_1");

  await page.click("#add-router"); // R8
  await page.waitForSelector('#router-body tr[data-uid]', { count: 8 });
  await page.click("#remove-router"); // 删除末行 R8
  await page.waitForSelector('#router-body tr[data-uid]', { count: 7 });
  check("删除末行后其余输入仍保留（R1）",
    await rowByRid(page, "R1").locator('.hop-input[data-slot="0"][data-kind="0"]').inputValue()
      === "ZZZ_KEEP_1");
  check("删除末行后其余输入仍保留（R2）",
    await rowByRid(page, "R2").locator('.hop-input[data-slot="1"][data-kind="1"]').inputValue()
      === "MARK_KEEP_2");

  // 用每行的“删除”按钮删掉刚加的 R7
  await rowByRid(page, "R7").locator(".row-del-btn").click();
  await page.waitForSelector('#router-body tr[data-uid]', { count: 6 });
  check("行内删除按钮可删指定行", await rowByRid(page, "R7").count() === 0);
  check("行内删除后 R1/R2 填写值仍在",
    (await rowByRid(page, "R1").locator('.hop-input[data-slot="0"][data-kind="0"]').inputValue()
      === "ZZZ_KEEP_1") &&
    (await rowByRid(page, "R2").locator('.hop-input[data-slot="1"][data-kind="1"]').inputValue()
      === "MARK_KEEP_2"));
});

// ============================ 场景 2 ============================
await scenario("场景2 删已切设备分析报错后放弃续跑", async (page) => {
  await waitReady(page);
  const calls = page.__calls;
  const before = calls.length;

  // 第一批 [R1,R4] 全部成功
  await clickAndWaitAnalyze(page,
    page.locator('#plan-area .plan-batch.active button[data-action="execute"]').first());
  await waitText(page, "#progress-text", "已切换 2 / 6");
  check("首批确认后进度 2/6",
    (await page.locator("#progress-text").textContent()).includes("已切换 2 / 6"));
  check("下发记录已写入（R1、R4）",
    /R1/.test(await page.locator('[data-testid="dispatch-records"]').textContent()) &&
    /R4/.test(await page.locator('[data-testid="dispatch-records"]').textContent()));

  // 删除已切设备 R1（R2 的新下一跳指向 R1 -> 草稿分析必然 400）
  await rowByRid(page, "R1").locator(".row-del-btn").click();
  await page.waitForSelector('#router-body tr[data-uid]', { count: 5 });
  const errRespP = page.waitForResponse((r) => r.url().includes("/api/analyze"), { timeout: 15000 });
  await page.click("#plan-btn");
  const errResp = await errRespP;
  check("草稿分析因悬空引用返回 400", errResp.status() === 400, `status=${errResp.status()}`);
  await page.waitForSelector('[data-testid="draft-error-box"]', { timeout: 10000 });
  const errText = await page.locator('[data-testid="draft-error-box"]').textContent();
  check("草稿错误指明 R1 下一跳不存在", /R1/.test(errText) && /不是已录入的路由器|下一跳/.test(errText), errText);

  // 原演练状态未被破坏
  check("报错后活跃进度仍是 2/6（R1/R4 已切）",
    (await page.locator("#progress-text").textContent()).includes("已切换 2 / 6"));
  const fwd = await page.locator("#fwd-area").textContent();
  check("原转发表仍显示 R1 走新下一跳且路径可达",
    /R1[\s\S]{0,40}新下一跳/.test(fwd) && /R1 -> \(直连\)/.test(fwd));
  check("下发记录在分析失败后仍保留",
    /批次设备/.test(await page.locator('[data-testid="dispatch-records"]').textContent()));

  // 放弃草稿 -> 原录入恢复，R1 芯片显示沿用已切
  await page.locator('[data-testid="abandon-draft-btn"]').first().click();
  await page.waitForSelector('[data-testid="draft-card"]', { state: "hidden", timeout: 10000 });
  await page.waitForSelector('#router-body tr[data-uid]', { count: 6 });
  check("放弃后 R1 行恢复", await rowByRid(page, "R1").count() === 1);
  const chip = await rowByRid(page, "R1").locator(".row-state-cell").textContent();
  check("恢复的 R1 标注为“已切新·沿用”（未被当成未切）",
    chip.includes("已切新·沿用"), chip);
  check("放弃后进度仍为 2/6",
    (await page.locator("#progress-text").textContent()).includes("已切换 2 / 6"));
  check("日志记录了放弃草稿",
    /已放弃拓扑草稿/.test(await page.locator("#log-list").textContent()));

  // 沿原拓扑继续：[R2,R5] -> [R3,R6] 全部完成
  const contStart = calls.length;
  await clickAndWaitAnalyze(page,
    page.locator('#plan-area .plan-batch.active button[data-action="execute"]').first());
  await waitText(page, "#progress-text", "已切换 4 / 6");
  const done = await runActivePlanToDone(page);
  check("失败续跑：沿原拓扑逐批确认至全部完成", done);
  check("完成横幅显示", await page.locator("#done-banner").isVisible());
  const contCalls = calls.slice(contStart).map((c) => c.body);
  check("续跑过程中活跃分析始终使用原 6 台拓扑",
    contCalls.length >= 2 &&
    contCalls.every((b) => Array.isArray(b.routers) && b.routers.length === 6 &&
      b.routers.map((r) => r.id).sort().join(",") === "R1,R2,R3,R4,R5,R6"),
    `calls=${contCalls.length}`);
});

// ============================ 场景 3 ============================
await scenario("场景3 草稿重试-映射-期间批次-应用重排", async (page) => {
  await waitReady(page);
  const calls = page.__calls;

  // 首批 [R1,R4] 成功
  await clickAndWaitAnalyze(page,
    page.locator('#plan-area .plan-batch.active button[data-action="execute"]').first());
  await waitText(page, "#progress-text", "已切换 2 / 6");

  // 删掉已切的 R4（R5 新跳指向 R4 -> 报错），再同名重加并填回原始 4 个下一跳
  await rowByRid(page, "R4").locator(".row-del-btn").click();
  await page.waitForSelector('#router-body tr[data-uid]', { count: 5 });
  const errP = page.waitForResponse((r) => r.url().includes("/api/analyze"));
  await page.click("#plan-btn");
  await errP;
  await page.waitForSelector('[data-testid="draft-error-box"]');
  check("删 R4 后草稿分析报错（可修正）",
    /R4/.test(await page.locator('[data-testid="draft-error-box"]').textContent()));

  await page.click("#add-router"); // 新行 R7
  await page.waitForSelector('#router-body tr[data-uid]', { count: 6 });
  const newRow = page.locator('#router-body tr[data-uid]').last();
  await newRow.locator(".rid-input").fill("R4");
  await newRow.locator('.hop-input[data-slot="0"][data-kind="0"]').fill("R5");
  await newRow.locator('.hop-input[data-slot="0"][data-kind="1"]').fill("DIRECT");
  await newRow.locator('.hop-input[data-slot="1"][data-kind="0"]').fill("R5");
  await newRow.locator('.hop-input[data-slot="1"][data-kind="1"]').fill("DIRECT");

  await clickAndWaitAnalyze(page, page.locator("#plan-btn"));
  await page.waitForSelector('[data-testid="draft-verdict-ok"]', { timeout: 15000 });
  check("修正重试后草稿达可达门槛", await page.locator('[data-testid="draft-verdict-ok"]').isVisible());
  const firstBody = calls.at(-1).body; // 最近一次分析即修正后的草稿分析
  check("首次草稿映射：未删未改名 R1 沿用已切=true",
    firstBody.switched && firstBody.switched.R1 === true, JSON.stringify(firstBody.switched));
  check("首次草稿映射：删后同名重加 R4 从旧路由起步=false",
    firstBody.switched && firstBody.switched.R4 === false &&
      Object.keys(firstBody.switched).length === 6, JSON.stringify(firstBody.switched));
  const mappingText = await page.locator("#draft-area").textContent();
  check("草稿区明示 R4 为“同名重加·旧路由”", /同名重加·旧路由/.test(mappingText));
  check("草稿预览给出重排方案", /应用后的重排方案/.test(mappingText));

  // 草稿挂起期间，沿原拓扑在“安全批次”区确认单台 [R2]
  const r2Box = page.locator("#batches-area .batch-box")
    .filter({ hasText: /批次：R2\s*（1 台/ });
  await clickAndWaitAnalyze(page, r2Box.locator('button[data-action="execute"]'));
  await waitText(page, "#progress-text", "已切换 3 / 6");
  check("草稿期间沿原拓扑确认 [R2] 后进度 3/6",
    (await page.locator("#progress-text").textContent()).includes("已切换 3 / 6"));
  await page.waitForFunction(() => {
    const n = document.querySelector("#draft-stale-note");
    return n && !n.hidden && n.textContent.includes("进度已更新");
  }, undefined, { timeout: 5000 });
  check("草稿区提示进度已更新、应用前将重分析", true);

  // 值班员确认应用
  const applyCallsBefore = calls.length;
  await page.locator('[data-testid="apply-draft-btn"]').click();
  await page.waitForSelector('[data-testid="draft-card"]', { state: "hidden", timeout: 20000 });
  // 应用映射把“删后同名重加”的 R4 重置为旧路由：活跃进度里的 R4 不再计入，
  // 故已切数由 3（R1/R4/R2）变为 2（沿用的 R1/R2）——这正是规则要求。
  await waitText(page, "#progress-text", "已切换 2 / 6");
  check("应用后进度按映射落账为 2/6（重加的 R4 从旧路由起步）",
    (await page.locator("#progress-text").textContent()).includes("已切换 2 / 6"));

  const applyBody = calls.slice(applyCallsBefore)
    .map((c) => c.body).find((b) => b && b.routers && b.switched);
  check("应用前按最新进度重新分析（请求体存在）", !!applyBody);
  const expectedMap = { R1: true, R2: true, R3: false, R5: false, R6: false, R4: false };
  check("应用重分析映射符合规则（R1/R2 沿用最新进度；重加 R4 旧路由）",
    applyBody && Object.keys(expectedMap).every((k) => applyBody.switched[k] === expectedMap[k])
      && Object.keys(applyBody.switched).length === 6,
    JSON.stringify(applyBody && applyBody.switched));
  check("应用后表格以新拓扑重建且 R4 位于重加位置之后的镜像",
    await page.locator("#router-body tr[data-uid]").count() === 6);
  const r4ChipAfterApply = await rowByRid(page, "R4").locator(".row-state-cell").textContent();
  check("应用后 R4 芯片为“仍旧·沿用”（映射 false 落账）",
    r4ChipAfterApply.includes("仍旧·沿用"), r4ChipAfterApply);
  check("R1/R2 应用后芯片为已切新·沿用",
    (await rowByRid(page, "R1").locator(".row-state-cell").textContent()).includes("已切新·沿用") &&
    (await rowByRid(page, "R2").locator(".row-state-cell").textContent()).includes("已切新·沿用"));
  check("下发记录在应用后仍保留（含首批与 [R2]）",
    /R1/.test(await page.locator('[data-testid="dispatch-records"]').textContent()) &&
    /R2/.test(await page.locator('[data-testid="dispatch-records"]').textContent()));
  check("日志记录应用与重排",
    /值班员确认并应用拓扑变更/.test(await page.locator("#log-list").textContent()));

  // 应用后的重排方案首批应为 [R3,R4]（引擎实测）
  const firstBatchText = await page.locator('#plan-area .plan-batch.active .batch-title').textContent();
  check("应用后重排首批为 R3、R4",
    /第 1 批（2 台）/.test(firstBatchText) && /R3/.test(firstBatchText) && /R4/.test(firstBatchText),
    firstBatchText);

  const done = await runActivePlanToDone(page);
  check("应用后按新重排逐批执行至全部完成", done);
  check("应用后终态横幅可见", await page.locator("#done-banner").isVisible());
  const fwdOk = await page.locator("#fwd-area .path-ok").count();
  check("应用后转发表全部可达（含可达性结论行）", fwdOk >= 1);
});

// ============================ 场景 4 ============================
await scenario("场景4 最新进度使草稿不通时拦截应用", async (page) => {
  await waitReady(page);
  await clickAndWaitAnalyze(page,
    page.locator('#plan-area .plan-batch.active button[data-action="execute"]').first());
  await waitText(page, "#progress-text", "已切换 2 / 6");

  // 删 R4 同名重加（草稿映射 R4=false）
  await rowByRid(page, "R4").locator(".row-del-btn").click();
  await page.waitForSelector('#router-body tr[data-uid]', { count: 5 });
  await page.click("#add-router");
  await page.waitForSelector('#router-body tr[data-uid]', { count: 6 });
  const newRow = page.locator('#router-body tr[data-uid]').last();
  await newRow.locator(".rid-input").fill("R4");
  await newRow.locator('.hop-input[data-slot="0"][data-kind="0"]').fill("R5");
  await newRow.locator('.hop-input[data-slot="0"][data-kind="1"]').fill("DIRECT");
  await newRow.locator('.hop-input[data-slot="1"][data-kind="0"]').fill("R5");
  await newRow.locator('.hop-input[data-slot="1"][data-kind="1"]').fill("DIRECT");
  await clickAndWaitAnalyze(page, page.locator("#plan-btn"));
  await page.waitForSelector('[data-testid="draft-verdict-ok"]');

  // 期间确认 [R2,R5] 整批 -> 最新进度 R2/R5 已切，与重加后旧路由的 R4 成环
  await clickAndWaitAnalyze(page,
    page.locator('#plan-area .plan-batch.active button[data-action="execute"]').first());
  await waitText(page, "#progress-text", "已切换 4 / 6");

  await page.locator('[data-testid="apply-draft-btn"]').click();
  await page.waitForSelector('[data-testid="draft-verdict-bad"]', { timeout: 20000 });
  check("应用前重分析发现成环 -> 显示不可应用门槛",
    await page.locator('[data-testid="draft-verdict-bad"]').isVisible());
  const badText = await page.locator('[data-testid="draft-area"]').textContent();
  check("拦截视图给出 R4<->R5 环路路径", /R4 -> R5 -> R4/.test(badText) || /R5 -> R4 -> R5/.test(badText),
    badText.slice(0, 300));
  check("被拦截后草稿卡片仍在（未应用）", await page.locator('[data-testid="draft-card"]').isVisible());
  check("活跃进度仍是 4/6，未被草稿映射覆盖",
    (await page.locator("#progress-text").textContent()).includes("已切换 4 / 6"));
  check("表格仍是草稿（重加的 R4 在末行）",
    await rowByRid(page, "R4").count() === 1 &&
    (await page.locator('#router-body tr[data-uid]').last().locator(".rid-input").inputValue()) === "R4");

  // 放弃 -> 原拓扑恢复，R4 恢复为已切新（原批次成功）
  await page.locator('[data-testid="abandon-draft-btn"]').first().click();
  await page.waitForSelector('[data-testid="draft-card"]', { state: "hidden" });
  const r4Chip = await rowByRid(page, "R4").locator(".row-state-cell").textContent();
  check("放弃后原拓扑 R4 恢复“已切新·沿用”", r4Chip.includes("已切新·沿用"), r4Chip);
  check("放弃后原转发表仍全网可达",
    (await page.locator("#fwd-area").textContent()).includes("每台路由器到两个网段均可达"));
});

// ============================ 场景 5 ============================
await scenario("场景5 拒绝暂停重排与暂缓开关回归", async (page) => {
  await waitReady(page);
  // 首批 [R1,R4]：R1 拒绝、R4 成功
  await page.check('#plan-area input[name="res-plan-R1"][value="deny"]');
  await clickAndWaitAnalyze(page,
    page.locator('#plan-area .plan-batch.active button[data-action="execute"]').first());
  await waitText(page, "#progress-text", "已切换 1 / 6");
  check("R1 拒绝、R4 成功 -> 进度 1/6",
    (await page.locator("#progress-text").textContent()).includes("已切换 1 / 6"));
  check("拒绝后暂停横幅出现", await page.locator("#paused-banner").isVisible());
  check("“按当前转发表重新规划”按钮出现", await page.locator("#replan-btn").isVisible());
  const replanFirst = await page.locator('#plan-area .plan-batch.active .batch-title').textContent();
  check("重排首批含被拒的 R1 且不含已成功的 R4",
    /R1/.test(replanFirst) && !/R4/.test(replanFirst), replanFirst);

  // 暂缓下发开关
  await page.click('[data-testid="pause-dispatch-btn"]');
  await page.waitForSelector('[data-testid="hold-banner"]:visible');
  check("暂缓横幅出现", await page.locator('[data-testid="hold-banner"]').isVisible());
  const confirmDisabled = await page.locator(
    '#plan-area .plan-batch.active button[data-action="execute"]').isDisabled();
  check("暂缓期间批次确认按钮禁用", confirmDisabled);
  await page.click('[data-testid="pause-dispatch-btn"]');
  await page.waitForSelector('[data-testid="hold-banner"]', { state: "hidden" });
  check("恢复后确认按钮可用",
    !(await page.locator('#plan-area .plan-batch.active button[data-action="execute"]').isDisabled()));

  const done = await runActivePlanToDone(page);
  check("拒绝重排后逐批执行至全部完成", done);
  check("完成横幅可见", await page.locator("#done-banner").isVisible());
});

// ---- 收尾 ----
await browser.close();
if (server) server.kill("SIGTERM");
console.log(`\n浏览器实测结果：${PASS} 通过 / ${FAIL} 失败`);
writeFileSync("/tmp/pw-verify/result.json", JSON.stringify({ PASS, FAIL }, null, 2));
process.exit(FAIL ? 1 : 0);
