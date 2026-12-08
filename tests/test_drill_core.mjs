/* drill-core 纯逻辑 Node 自测：node --test tests/test_drill_core.mjs
 * 覆盖：编辑器序列化槽位对齐、加删行模型、草稿切换状态映射
 * （未删未改名沿用 / 改名重置 / 删后同名重加从旧路由起步）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import DrillCore from "../static/drill-core.js";

const sampleConfig = {
  network_ids: ["NET-A", "NET-B"],
  batch_limit: 2,
  routers: [
    { id: "R1", hops: { "NET-A": ["R2", "DIRECT"], "NET-B": ["R2", "DIRECT"] } },
    { id: "R2", hops: { "NET-A": ["R3", "R1"], "NET-B": ["R3", "R1"] } },
    { id: "R3", hops: { "NET-A": ["DIRECT", "R2"], "NET-B": ["DIRECT", "R2"] } },
  ],
};

test("seed + serialize 往返保留全部录入值", () => {
  const editor = DrillCore.seedEditorFromConfig(sampleConfig);
  assert.equal(editor.netNames.length, 2);
  assert.equal(editor.routers.length, 3);
  const payload = DrillCore.serializeEditor(editor);
  assert.deepEqual(payload.network_ids, ["NET-A", "NET-B"]);
  assert.equal(payload.batch_limit, 2);
  assert.equal(payload.routers[0].hops["NET-A"][0], "R2");
  assert.equal(payload.routers[0].hops["NET-A"][1], "DIRECT");
  assert.deepEqual(payload.routers.map((r) => r.id), ["R1", "R2", "R3"]);
});

test("空名网段槽位保持下标对齐（槽0空、槽1有名）", () => {
  const editor = DrillCore.seedEditorFromConfig(sampleConfig);
  editor.netNames = ["", "NET-B"];
  editor.routers[0].hops[1] = ["R9", "DIRECT"];
  const payload = DrillCore.serializeEditor(editor);
  assert.deepEqual(payload.network_ids, ["NET-B"]);
  assert.deepEqual(payload.routers[0].hops["NET-B"], ["R9", "DIRECT"]);
  assert.equal(payload.routers[0].hops["NET-A"], undefined);
});

test("序列化校验：空 ID / 重复 ID / 非法上限", () => {
  const editor = DrillCore.seedEditorFromConfig(sampleConfig);
  editor.routers[0].id = "  ";
  assert.throws(() => DrillCore.serializeEditor(editor), /未命名/);

  const e2 = DrillCore.seedEditorFromConfig(sampleConfig);
  e2.routers[1].id = "R1";
  assert.throws(() => DrillCore.serializeEditor(e2), /重复/);

  const e3 = DrillCore.seedEditorFromConfig(sampleConfig);
  e3.batchLimitText = "0";
  assert.throws(() => DrillCore.serializeEditor(e3), /上限/);

  const e4 = DrillCore.seedEditorFromConfig(sampleConfig);
  e4.netNames = ["", ""];
  assert.throws(() => DrillCore.serializeEditor(e4), /网段名称/);
});

test("映射：未删未改名的已切设备沿用最新进度", () => {
  const editor = DrillCore.seedEditorFromConfig(sampleConfig);
  const activeSwitched = { R1: true, R2: false, R3: false };
  const { switched, infos } = DrillCore.buildDraftSwitched(editor, activeSwitched);
  assert.deepEqual(switched, { R1: true, R2: false, R3: false });
  assert.equal(infos[0].kind, "kept-new");
  assert.equal(infos[1].kind, "kept-old");
});

test("映射：改名行按新设备从旧路由起步，旧名状态不带入", () => {
  const editor = DrillCore.seedEditorFromConfig(sampleConfig);
  editor.routers[0].id = "R1X"; // R1 -> R1X
  const { switched, infos } = DrillCore.buildDraftSwitched(
    editor, { R1: true, R2: false, R3: false });
  assert.deepEqual(switched, { R1X: false, R2: false, R3: false });
  assert.equal(infos[0].kind, "renamed");
});

test("映射：删掉已切 R1 后同名重加 -> 从旧路由起步（核心回归）", () => {
  const editor = DrillCore.seedEditorFromConfig(sampleConfig);
  const r1 = editor.routers[0];
  DrillCore.removeRow(editor, r1.uid); // 删除继承行 R1（演练中已切）
  assert.deepEqual(editor.deletedBaseIds, ["R1"]);
  const fresh = DrillCore.makeNewRow(editor, "R1"); // 同名重加
  editor.routers.push(fresh);

  const activeSwitched = { R1: true, R2: false, R3: false };
  const { switched, infos } = DrillCore.buildDraftSwitched(editor, activeSwitched);
  // 草稿分析/应用的映射中，重加的 R1 必须是 false
  assert.deepEqual(switched, { R2: false, R3: false, R1: false });
  const readded = infos.find((i) => i.id === "R1");
  assert.equal(readded.kind, "readded");
  assert.equal(readded.inherits, false);

  // 若放弃草稿，活跃演练状态原封不动（由 app 层保证不覆盖 active.switched）
  assert.deepEqual(activeSwitched, { R1: true, R2: false, R3: false });
});

test("映射：草稿期间确认新批次后，应用前按最新进度重算", () => {
  const editor = DrillCore.seedEditorFromConfig(sampleConfig);
  const r4 = {
    uid: "row-r4", carried: true, baseId: "R4", id: "R4",
    hops: [["R5", "DIRECT"], ["R5", "DIRECT"]],
  };
  editor.routers.push(r4);
  // 删掉 R4 并重加同名行
  DrillCore.removeRow(editor, r4.uid);
  editor.routers.push(DrillCore.makeNewRow(editor, "R4"));

  // 草稿首次分析时的进度：R1、R4 已在原拓扑批次中成功
  let mapped = DrillCore.buildDraftSwitched(
    editor, { R1: true, R2: false, R3: false, R4: true }).switched;
  assert.equal(mapped.R1, true);
  assert.equal(mapped.R4, false); // 重加行不沿用 R4 的已切状态

  // 草稿期间沿原拓扑又确认了 [R2] 批次
  const latest = { R1: true, R2: true, R3: false, R4: true };
  mapped = DrillCore.buildDraftSwitched(editor, latest).switched;
  assert.equal(mapped.R1, true);
  assert.equal(mapped.R2, true); // 未删未改名 -> 沿用最新进度
  assert.equal(mapped.R4, false); // 重加行仍从旧路由起步
});

test("sameConfig 识别内容差异", () => {
  const a = DrillCore.seedEditorFromConfig(sampleConfig);
  const ca = DrillCore.serializeEditor(a);
  const b = DrillCore.seedEditorFromConfig(sampleConfig);
  const cb = DrillCore.serializeEditor(b);
  assert.ok(DrillCore.sameConfig(ca, cb));
  b.routers[0].hops[0][1] = "R9";
  const cb2 = DrillCore.serializeEditor(b);
  assert.ok(!DrillCore.sameConfig(ca, cb2));
});
