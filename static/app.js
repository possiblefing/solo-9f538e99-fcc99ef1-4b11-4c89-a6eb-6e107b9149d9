/* 分批改路演练台前端（原生 JS，无外部依赖）
 *
 * 状态分层（本次修复的核心）：
 * - state.active：唯一“已应用”的演练。包含已应用拓扑 config、已确认进度 switched、
 *   最近一次分析结果 result、暂停/暂缓标志与下发记录。草稿任何失败/取消都不动它。
 * - state.editor：拓扑录入表的唯一数据源（DrillCore 编辑器模型，行带稳定 uid 与
 *   carried 来源标记）。所有输入即时写回模型，加行/删行只重建 DOM，绝不丢已填值。
 * - state.draft：当前编辑器内容的草稿分析会话（analyzing/ready/error）。
 *   只有值班员点击“确认应用”且应用前重新分析证明拟采用转发表全网可达时，
 *   才把草稿提交为新的 active 并重排；否则可修正重试或放弃，原演练继续。
 */
"use strict";

const Core = window.DrillCore;

const state = {
  active: null,          // 已应用演练 {config, switched, result, paused, dispatchHeld}
  editor: null,          // DrillCore 编辑器模型（表格数据源）
  editorDirty: false,    // 编辑器相对上次应用/载入是否被改过
  editorRev: 0,          // 编辑器模型变更计数（用于判断草稿结果是否过期）
  draft: null,           // 草稿分析会话
  draftSeq: 0,            // 草稿分析序号，丢弃过期响应
  records: [],            // 操作日志（时序）
  dispatchRecords: [],   // 已确认批次的下发记录
  busy: false,            // 批次提交中的防重入
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nowTime = () => new Date().toLocaleTimeString("zh-CN", { hour12: false });

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
async function init() {
  document.querySelectorAll(".sample-btn").forEach((btn) =>
    btn.addEventListener("click", () => loadSample(btn.dataset.sample)));
  $("#add-router").addEventListener("click", addRouterRow);
  $("#remove-router").addEventListener("click", removeLastRow);
  $("#plan-btn").addEventListener("click", onDraftAnalyzeClick);
  $("#replan-btn").addEventListener("click", () => analyzeActive("手动重新规划"));
  $("#reset-btn").addEventListener("click", resetDrill);
  $("#pause-dispatch-btn").addEventListener("click", toggleDispatchHold);
  ["net0", "net1", "batch-limit"].forEach((id) =>
    $("#" + id).addEventListener("input", onMetaInput));
  renderLog();
  await loadSample("six_routers");
}

// ---------------------------------------------------------------------------
// 日志与下发记录（状态化，跨草稿/重渲染保留）
// ---------------------------------------------------------------------------
function log(level, msg) {
  state.records.push({ time: nowTime(), level, text: msg });
  renderLog();
}

function renderLog() {
  $("#log-list").innerHTML = state.records.slice().reverse().map((rec) =>
    `<li class="${esc(rec.level)}">[${esc(rec.time)}] ${esc(rec.text)}</li>`).join("");
}

function renderDispatchRecords() {
  const el = $("#dispatch-records-area");
  if (!el) return;
  if (!state.dispatchRecords.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<details open class="dispatch-records">
    <summary>本演练下发记录（已确认 ${state.dispatchRecords.length} 个批次；草稿失败/放弃/应用均保留）</summary>
    <table class="dispatch-table"><thead><tr>
      <th>时间</th><th>批次设备</th><th>成功</th><th>拒绝</th>
    </tr></thead><tbody>
    ${state.dispatchRecords.map((rec) => `<tr>
      <td class="mono">${esc(rec.time)}</td>
      <td class="mono">${rec.routers.map(esc).join("、")}</td>
      <td class="path-ok mono">${rec.ok.map(esc).join("、") || "—"}</td>
      <td class="path-bad mono">${rec.deny.map(esc).join("、") || "—"}</td>
    </tr>`).join("")}
    </tbody></table></details>`;
}

function showError(msg) {
  const el = $("#input-error");
  el.textContent = msg;
  el.hidden = false;
}
function clearError() { $("#input-error").hidden = true; }

// ---------------------------------------------------------------------------
// 样例载入（等同于开启一次新的已应用演练）
// ---------------------------------------------------------------------------
async function loadSample(key) {
  let samples;
  try {
    const resp = await fetch("/api/samples");
    samples = await resp.json();
  } catch (e) {
    showError("无法加载样例服务：" + e.message);
    return;
  }
  const sample = samples[key];
  if (!sample) { showError("未知样例：" + key); return; }

  const config = {
    network_ids: sample.network_ids.slice(),
    batch_limit: sample.batch_limit,
    routers: sample.routers.map((r) => ({
      id: r.id,
      hops: Object.fromEntries(sample.network_ids.map((n) => [n, r.hops[n].slice()])),
    })),
  };

  state.active = {
    config, switched: {}, result: null, paused: false, dispatchHeld: false,
  };
  state.editor = Core.seedEditorFromConfig(config);
  state.editorDirty = false;
  state.editorRev = 0;
  state.draft = null;
  state.draftSeq += 1; // 使任何在途草稿响应失效
  state.records = [];
  state.dispatchRecords = [];

  $("#sample-hint").textContent = sample.hint || "";
  renderLog();
  renderDispatchRecords();
  renderInputTable();
  renderDraftCard();
  renderResultsPlaceholder();
  log("info", `已载入${sample.label}：按全旧转发表开始演练`);
  await analyzeActive("载入样例");
}

function renderResultsPlaceholder() {
  $("#drill-card").hidden = true;
  $("#batches-card").hidden = true;
  $("#fwd-card").hidden = true;
  $("#diag-card").hidden = true;
}

// ---------------------------------------------------------------------------
// 拓扑录入表格（模型为唯一数据源；输入即时写回，结构操作不丢值）
// ---------------------------------------------------------------------------
function onMetaInput(ev) {
  if (!state.editor) return;
  const el = ev.currentTarget;
  if (el.id === "net0") state.editor.netNames[0] = el.value;
  else if (el.id === "net1") state.editor.netNames[1] = el.value;
  else state.editor.batchLimitText = el.value;
  const slot = el.id === "net0" ? 0 : el.id === "net1" ? 1 : -1;
  if (slot >= 0) {
    const head = document.querySelector(`[data-net-head="${slot}"]`);
    if (head) head.textContent = `网段 ${el.value.trim() || "（未命名）"} 下一跳`;
  }
  markEditorChanged();
}

function markEditorChanged() {
  state.editorRev += 1;
  state.editorDirty = true;
  renderEditorStatus();
  updateDraftStaleNote();
}

function renderInputTable() {
  const ed = state.editor;
  $("#net0").value = ed.netNames[0] || "";
  $("#net1").value = ed.netNames[1] || "";
  $("#batch-limit").value = ed.batchLimitText;

  const head = $("#router-head");
  let headHtml = "<th>路由器 ID</th>";
  ed.netNames.forEach((name, slot) => {
    headHtml += `<th colspan="2" data-net-head="${slot}">网段 ${esc(name || "（未命名）")} 下一跳</th>`;
  });
  headHtml += "<th>切换状态映射</th><th>行操作</th>";
  head.innerHTML = headHtml;

  let subRowHtml = '<tr class="sub-head"><th></th>';
  ed.netNames.forEach(() => {
    subRowHtml += '<th class="mono">旧 →</th><th class="mono">新 →</th>';
  });
  subRowHtml += "<th></th><th></th></tr>";

  $("#router-body").innerHTML =
    subRowHtml + ed.routers.map((row) => rowHtml(row)).join("");

  $("#router-body").querySelectorAll("input").forEach((inp) =>
    inp.addEventListener("input", onTableCellInput));
  $("#router-body").querySelectorAll(".row-del-btn").forEach((btn) =>
    btn.addEventListener("click", () => deleteRow(btn.dataset.uid)));

  renderEditorStatus();
}

function rowHtml(row) {
  const info = Core.rowMappingInfo(
    row, state.active ? state.active.switched : {}, state.editor.deletedBaseIds);
  let html = `<tr data-uid="${esc(row.uid)}" data-rid="${esc(row.id)}">
    <td><input class="rid-input" data-uid="${esc(row.uid)}" data-field="id"
      value="${esc(row.id)}" aria-label="路由器 ID"></td>`;
  state.editor.netNames.forEach((name, slot) => {
    const pair = row.hops[slot] || ["", ""];
    html += `<td><input class="hop-input" data-uid="${esc(row.uid)}" data-slot="${slot}" data-kind="0"
        value="${esc(pair[0])}" aria-label="网段${slot + 1} 旧下一跳"></td>
      <td><input class="hop-input" data-uid="${esc(row.uid)}" data-slot="${slot}" data-kind="1"
        value="${esc(pair[1])}" aria-label="网段${slot + 1} 新下一跳"></td>`;
  });
  html += `<td class="row-state-cell">${mappingChipHtml(info)}</td>
    <td><button type="button" class="row-del-btn danger" data-uid="${esc(row.uid)}"
      title="仅删除草稿行；未应用前不影响已进行的演练">删除</button></td></tr>`;
  return html;
}

function shortMappingLabel(kind) {
  switch (kind) {
    case "kept-new": return "已切新·沿用";
    case "kept-old": return "仍旧·沿用";
    case "renamed": return "改名·旧路由";
    case "readded": return "同名重加·旧路由";
    default: return "新增·旧路由";
  }
}

function mappingChipHtml(info) {
  const cls = info.inherits ? "chip-new"
    : info.kind === "kept-old" ? "chip-old" : "chip-warn";
  return `<span class="device-chip ${cls}" title="${esc(info.label)}">${esc(shortMappingLabel(info.kind))}</span>`;
}

function mappingListHtml(infos) {
  if (!infos || !infos.length) return '<span class="hint">（无设备）</span>';
  return `<span class="mapping-chips">` + infos.map((i) =>
    `<span class="device-chip ${i.inherits ? "chip-new"
      : i.kind === "kept-old" ? "chip-old" : "chip-warn"}"
      title="${esc(i.label)}">${esc(i.id || "?")}：${esc(shortMappingLabel(i.kind))}</span>`
  ).join(" ") + "</span>";
}

function onTableCellInput(ev) {
  const inp = ev.currentTarget;
  const row = state.editor.routers.find((r) => r.uid === inp.dataset.uid);
  if (!row) return;
  if (inp.dataset.field === "id") {
    row.id = inp.value;
    const tr = inp.closest("tr");
    if (tr) tr.setAttribute("data-rid", inp.value); // 实时同步行标识，便于定位/测试
  } else {
    const slot = Number(inp.dataset.slot);
    const kind = Number(inp.dataset.kind);
    row.hops[slot][kind] = inp.value;
  }
  markEditorChanged();
  refreshRowChip(row);
}

function refreshRowChip(row) {
  const tr = document.querySelector(`#router-body tr[data-uid="${row.uid}"]`);
  const cell = tr && tr.querySelector(".row-state-cell");
  if (!cell) return;
  const info = Core.rowMappingInfo(row, state.active.switched, state.editor.deletedBaseIds);
  cell.innerHTML = mappingChipHtml(info);
}

function addRouterRow() {
  if (!state.editor) return;
  if (state.editor.routers.length >= Core.MAX_ROUTERS) {
    showError("最多录入 8 台路由器");
    return;
  }
  const id = Core.uniqueRouterId(
    state.editor, "R" + (state.editor.routers.length + 1));
  const row = Core.makeNewRow(state.editor, id);
  state.editor.routers.push(row);
  markEditorChanged();
  renderInputTable();
  const inp = document.querySelector(`.rid-input[data-uid="${row.uid}"]`);
  if (inp) { inp.focus(); inp.select(); }
  log("info", `草稿增加路由器行 ${id}；其它行已填输入全部保留`);
}

function deleteRow(uid) {
  const row = state.editor.routers.find((r) => r.uid === uid);
  if (!row) return;
  if (state.editor.routers.length <= 1) {
    showError("至少保留 1 台路由器");
    return;
  }
  Core.removeRow(state.editor, uid);
  markEditorChanged();
  renderInputTable();
  log("info", `草稿删除路由器行 ${row.id || "(未命名)"}；其余输入保留，未应用前演练进度不变`);
}

function removeLastRow() {
  const last = state.editor.routers[state.editor.routers.length - 1];
  if (last) deleteRow(last.uid);
}

function renderEditorStatus() {
  const el = $("#editor-status");
  const d = state.draft;
  let cls = "editor-status", html = "";
  if (d && d.status === "analyzing") {
    cls += " info";
    html = "草稿分析中：正在按最新演练进度计算切换映射并请求分析…";
  } else if (d && d.status === "error") {
    cls += " bad";
    html = "草稿分析未通过：请在第 2 区查看错误并修正重试，或放弃草稿（原演练不受影响）。";
  } else if (d && d.status === "ready") {
    if (d.result.current_state.ok) {
      cls += " ok";
      html = "草稿分析通过：拟采用转发表全网可达，等待值班员在第 2 区确认应用。";
    } else {
      cls += " bad";
      html = "草稿分析完成但拟采用转发表存在不通路径：按门槛不能应用，请修正或放弃。";
    }
  } else if (state.editorDirty) {
    cls += " warn";
    html = "表格有未分析的草稿修改；加/删行不会丢失已填内容。点“分析草稿”校验，应用前演练仍按原拓扑与最新进度进行。";
  } else {
    cls += " ok";
    html = "表格与当前已应用拓扑一致；可直接分析草稿，或在下方继续逐批下发演练。";
  }
  el.className = cls;
  el.textContent = "";
  el.innerHTML = html;
}

function updateDraftStaleNote() {
  const note = $("#draft-stale-note");
  if (!note || !state.draft || state.draft.status !== "ready") return;
  const reasons = [];
  if (state.editorRev !== state.draft.editorRev) reasons.push("草稿表格在本次分析后又被修改");
  if (state.draft.progressStale) reasons.push("草稿分析期间沿原拓扑确认了新批次、进度已更新");
  if (reasons.length) {
    note.hidden = false;
    note.textContent = "⚠ " + reasons.join("；") +
      "。点击“确认应用”时会按最新表格与最新进度重新分析，通过后才应用。";
  } else {
    note.hidden = true;
    note.textContent = "";
  }
}

// ---------------------------------------------------------------------------
// 草稿分析
// ---------------------------------------------------------------------------
function onDraftAnalyzeClick() {
  clearError();
  runDraftAnalysis();
}

async function postAnalyze(payload) {
  const resp = await fetch("/api/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => null);
  return { resp, data };
}

async function runDraftAnalysis() {
  const seq = ++state.draftSeq;
  let config;
  try {
    config = Core.serializeEditor(state.editor);
  } catch (e) {
    state.draft = {
      seq, status: "error", error: e.message, result: null,
      switched: {}, infos: [], editorRev: state.editorRev, progressStale: false,
    };
    renderDraftCard();
    renderEditorStatus();
    showError(e.message);
    return false;
  }

  const mapping = Core.buildDraftSwitched(state.editor, state.active.switched);
  state.draft = {
    seq, status: "analyzing", error: null, result: null,
    switched: mapping.switched, infos: mapping.infos,
    editorRev: state.editorRev, progressStale: false,
  };
  renderDraftCard();
  renderEditorStatus();

  let outcome;
  try {
    outcome = await postAnalyze({ ...config, switched: mapping.switched });
  } catch (e) {
    if (seq !== state.draftSeq) return false;
    state.draft = {
      seq, status: "error", error: `请求分析服务失败：${e.message}`, result: null,
      switched: mapping.switched, infos: mapping.infos,
      editorRev: state.editorRev, progressStale: false,
    };
    renderDraftCard();
    renderEditorStatus();
    showError(state.draft.error);
    log("bad", `草稿分析请求失败：${e.message}；原演练与下发记录保留`);
    return false;
  }

  if (seq !== state.draftSeq) return false; // 已被放弃/更新的分析取代
  const { resp, data } = outcome;
  if (!resp.ok || !data) {
    const msg = (data && data.error) || `分析失败（HTTP ${resp.status}）`;
    state.draft = {
      seq, status: "error", error: msg, result: null,
      switched: mapping.switched, infos: mapping.infos,
      editorRev: state.editorRev, progressStale: false,
    };
    renderDraftCard();
    renderEditorStatus();
    showError(msg);
    log("bad", `草稿分析失败：${msg}；未应用任何变更，原拓扑演练与下发记录继续保留，可修正重试或放弃`);
    return false;
  }

  state.draft = {
    seq, status: "ready", result: data,
    switched: mapping.switched, infos: mapping.infos,
    editorRev: state.editorRev, progressStale: false,
  };
  renderDraftCard();
  renderEditorStatus();
  clearError();
  const reachable = data.current_state.ok;
  log(reachable ? "info" : "bad",
    `草稿分析完成：映射 ${mapping.infos
      .map((i) => `${i.id || "?"}=${i.inherits ? "沿用已切" : "旧路由"}`)
      .join("，")}；拟采用转发表${reachable ? "全网可达，可由值班员确认应用" : "存在不通路径，禁止应用"}`);
  return true;
}

function renderDraftCard() {
  const card = $("#draft-card");
  const d = state.draft;
  if (!d) {
    card.hidden = true;
    $("#draft-area").innerHTML = "";
    return;
  }
  card.hidden = false;
  const area = $("#draft-area");

  if (d.status === "analyzing") {
    area.innerHTML = `
      <div class="draft-verdict info"><span class="spinner" aria-hidden="true"></span>
        正在分析草稿：按“未删未改名沿用、删后同名重加从旧路由起步”计算映射…</div>
      <div class="draft-actions">
        <button type="button" class="ghost-btn" data-draft-action="abandon">放弃草稿，沿用原拓扑继续</button>
      </div>`;
  } else if (d.status === "error") {
    area.innerHTML = `
      <div class="draft-verdict bad" data-testid="draft-error-box">
        <b>✘ 草稿分析失败：</b>${esc(d.error)}
      </div>
      <p class="hint">草稿尚未应用：第 3–6 区仍是原拓扑与已确认的最新进度，下发记录完整保留。
        可修正表格后“重新分析”，也可直接“放弃草稿”恢复原录入继续演练。</p>
      ${mappingListHtml(d.infos)}
      <div class="draft-actions">
        <button type="button" class="primary" data-draft-action="retry">修正后重新分析</button>
        <button type="button" class="ghost-btn" data-draft-action="abandon"
          data-testid="abandon-draft-btn">放弃草稿（恢复原录入，继续演练）</button>
      </div>`;
  } else {
    const r = d.result;
    const ok = !!r.current_state.ok;
    const verdict = ok
      ? `<div class="draft-verdict ok" data-testid="draft-verdict-ok">
           <b>✔ 应用门槛核对通过：</b>拟采用的转发表下，${r.router_ids.length} 台设备
           到 ${r.network_ids.length} 个网段的转发路径全部可达。请值班员核对映射与重排方案后确认应用。
         </div>`
      : `<div class="draft-verdict bad" data-testid="draft-verdict-bad">
           <b>✘ 未达应用门槛：</b>拟采用的转发表存在不通的转发路径（见下方红色行与诊断）。
           值班员不能应用此草稿，请修正后重新分析，或放弃草稿。
         </div>`;

    let body = verdict;
    body += `<div id="draft-stale-note" class="banner warn" hidden></div>`;
    body += `<div class="mapping-block"><b>应用时的切换状态映射：</b>${mappingListHtml(d.infos)}</div>`;
    body += `<h3>草稿拟采用转发表（映射后的状态）</h3>` + forwardingTableHtml(r, d.switched);

    if (ok) {
      body += draftPlanPreviewHtml(r);
      body += `<div class="draft-actions">
        <button type="button" class="primary" id="apply-draft-btn"
          data-testid="apply-draft-btn">值班员确认：应用拓扑变更并重排</button>
        <button type="button" class="ghost-btn" data-draft-action="retry">修正后重新分析</button>
        <button type="button" class="ghost-btn" data-draft-action="abandon"
          data-testid="abandon-draft-btn">放弃草稿（沿用原拓扑与最新进度）</button>
      </div>
      <p class="hint">点击应用前会按当前最新演练进度与表格内容再分析一次；若届时转发表不通则拒绝应用。</p>`;
    } else {
      body += `<details class="draft-diag"><summary>查看卡点诊断（基线 / 逐台试切 / 环路路径）</summary>`
        + diagnosisBodyHtml(r) + `</details>`;
      body += `<div class="draft-actions">
        <button type="button" class="primary" data-draft-action="retry">修正后重新分析</button>
        <button type="button" class="ghost-btn" data-draft-action="abandon"
          data-testid="abandon-draft-btn">放弃草稿</button>
      </div>`;
    }
    area.innerHTML = body;
    updateDraftStaleNote();
    const applyBtn = $("#apply-draft-btn");
    if (applyBtn) applyBtn.addEventListener("click", applyDraft);
  }

  area.querySelectorAll("[data-draft-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.draftAction === "abandon") abandonDraft();
      else if (btn.dataset.draftAction === "retry") runDraftAnalysis();
    });
  });
}

function draftPlanPreviewHtml(r) {
  if (r.all_done) {
    return '<p class="path-ok">草稿映射后所有设备均已处于新下一跳状态，应用后无需再排批次。</p>';
  }
  if (!r.plan) {
    return `<div class="diag-block">
      <b>⚠ 注意：</b>草稿当前转发表虽可达，但从映射后的状态出发不存在保证任意下发顺序安全的批次序列；
      应用后第 6 区会给出卡点诊断，值班员可据此继续修正草稿。</div>`;
  }
  if (r.plan.length === 0) return "";
  return `<h3>应用后的重排方案（只读预览，共 ${r.plan.length} 批）</h3>
    <div class="draft-plan">` + r.plan.map((batch, i) => {
      const chips = batch.map((rid) =>
        `<span class="device-chip ${r.switched[rid] ? "chip-new" : "chip-old"}">${esc(rid)}</span>`
      ).join(" ");
      return `<div class="plan-batch ${i === 0 ? "active" : ""}">
        <div class="batch-title">第 ${i + 1} 批（${batch.length} 台）：${chips}</div></div>`;
    }).join("") + `</div>`;
}

async function applyDraft() {
  if (!state.draft) return;
  // 关键：应用前按“最新表格 + 期间可能更新的进度”强制重新分析。
  const ok = await runDraftAnalysis();
  if (!ok) return;
  const d = state.draft;
  if (!d || d.status !== "ready" || !d.result.current_state.ok) {
    log("bad", "应用前复核未通过：最新拟采用转发表不通，拓扑变更未应用");
    return;
  }

  let config;
  try {
    config = Core.serializeEditor(state.editor);
  } catch (e) {
    showError(e.message);
    return;
  }

  // 提交：草稿成为新的已应用演练；映射后的 switched 即最新进度。
  state.active.config = config;
  state.active.switched = { ...d.switched };
  state.active.result = d.result;
  state.active.paused = false;
  state.active.dispatchHeld = false;

  state.draft = null;
  state.draftSeq += 1;
  state.editor = Core.seedEditorFromConfig(config);
  state.editorDirty = false;
  state.editorRev = 0;

  renderInputTable();
  renderDraftCard();
  renderResults();
  $("#pause-dispatch-btn").textContent = "⏸ 暂缓下发";
  log("ok", `值班员确认并应用拓扑变更：${config.routers.length} 台设备 / ${config.network_ids.length} 个网段、` +
    `单批上限 ${config.batch_limit}；未删未改名设备沿用切换状态，删后同名重加设备从旧路由起步；已按新拓扑重排`);
}

function abandonDraft() {
  state.draftSeq += 1; // 丢弃在途草稿响应
  state.draft = null;
  // 用当前已应用拓扑重建编辑器：恢复原录入，草稿的增删改全部撤销。
  state.editor = Core.seedEditorFromConfig(state.active.config);
  state.editorDirty = false;
  state.editorRev = 0;
  renderInputTable();
  renderDraftCard();
  renderEditorStatus();
  log("info", "已放弃拓扑草稿：录入表恢复为原拓扑；演练继续使用原拓扑与已确认的最新进度，下发记录保留");
}

// ---------------------------------------------------------------------------
// 已应用演练：分析 / 重置 / 暂缓
// ---------------------------------------------------------------------------
async function analyzeActive(reason) {
  const a = state.active;
  if (!a) return null;
  const payload = {
    network_ids: a.config.network_ids,
    batch_limit: a.config.batch_limit,
    routers: a.config.routers,
    switched: { ...a.switched },
  };
  let outcome;
  try {
    outcome = await postAnalyze(payload);
  } catch (e) {
    showError(`原拓扑分析请求失败：${e.message}`);
    log("bad", `原拓扑分析请求失败：${e.message}；当前页面进度保留`);
    return null;
  }
  const { resp, data } = outcome;
  if (!resp.ok || !data) {
    const msg = (data && data.error) || `分析失败（HTTP ${resp.status}）`;
    showError(msg);
    log("bad", `${reason ? reason + "：" : ""}原拓扑分析失败：${msg}`);
    return null;
  }
  a.result = data;
  a.switched = { ...data.switched };
  clearError();
  renderResults();
  if (state.draft && state.draft.status === "ready") {
    // 草稿仍挂着：进度已变，标记过期并刷新草稿区提示（应用时会重算映射）。
    state.draft.progressStale = true;
    renderDraftCard();
  }
  return data;
}

function resetDrill() {
  const a = state.active;
  a.switched = {};
  a.paused = false;
  a.dispatchHeld = false;
  $("#pause-dispatch-btn").textContent = "⏸ 暂缓下发";
  log("info", "演练重置：全部路由器回到旧下一跳（已应用拓扑与下发记录保留）");
  analyzeActive("重置演练");
}

function toggleDispatchHold() {
  const a = state.active;
  a.dispatchHeld = !a.dispatchHeld;
  log("info", a.dispatchHeld
    ? "值班员暂缓下发：批次确认按钮已禁用；草稿核对期间可先暂停操作"
    : "恢复下发：可继续沿原拓扑确认批次结果");
  renderResults();
}

// ---------------------------------------------------------------------------
// 批次下发确认（沿已应用原拓扑继续；草稿挂起时也可用）
// ---------------------------------------------------------------------------
function batchControls(routers, source) {
  const held = !!(state.active && state.active.dispatchHeld);
  const rows = routers.map((rid) => `<span class="device-row mono" data-rid="${esc(rid)}">
      <span class="device-chip chip-old">${esc(rid)}</span>
      下发结果：
      <input type="radio" name="res-${esc(source)}-${esc(rid)}" value="ok" checked${held ? " disabled" : ""}> 成功
      <input type="radio" name="res-${esc(source)}-${esc(rid)}" value="deny"${held ? " disabled" : ""}> 拒绝
    </span>`).join("");
  return `<div class="batch-ctrl" data-batch-source="${esc(source)}">
    ${rows}
    <button type="button" class="primary batch-confirm-btn" data-action="execute"
      data-source="${esc(source)}" data-routers='${esc(JSON.stringify(routers))}'${held ? " disabled" : ""}>
      确认本批下发结果</button>
    ${held ? '<p class="hint path-bad">下发已暂缓：恢复下发后才能确认</p>' : ""}
  </div>`;
}

async function executeBatch(btn) {
  if (state.busy) return;
  const source = btn.dataset.source;
  const container = btn.closest("[data-batch-source]");
  let routers;
  try {
    routers = JSON.parse(btn.dataset.routers);
  } catch (e) {
    showError("批次数据读取失败");
    return;
  }
  if (state.active.dispatchHeld) {
    showError("当前已暂缓下发，请先点击“恢复下发”");
    return;
  }

  const okDevices = [];
  const deniedDevices = [];
  routers.forEach((rid) => {
    const group = Array.from(container.querySelectorAll("[data-rid]"))
      .find((el) => el.dataset.rid === rid);
    const checked = group && group.querySelector("input[type=radio]:checked");
    const val = checked ? checked.value : "ok";
    (val === "deny" ? deniedDevices : okDevices).push(rid);
  });

  state.busy = true;
  btn.disabled = true;
  const a = state.active;
  okDevices.forEach((rid) => { a.switched[rid] = true; });
  state.dispatchRecords.push({
    time: nowTime(), routers: routers.slice(),
    ok: okDevices.slice(), deny: deniedDevices.slice(),
  });

  if (deniedDevices.length) {
    a.paused = true;
    log("bad", `批次 [${routers.join("、")}] 下发：成功 ${okDevices.join("、") || "无"}；` +
      `拒绝 ${deniedDevices.join("、")}，后续批次暂停`);
  } else {
    a.paused = false;
    log("ok", `批次 [${routers.join("、")}] 全部下发成功，按新下一跳转发`);
  }
  renderDispatchRecords();

  try {
    const data = await analyzeActive("确认批次下发");
    if (data && data.diagnosis && deniedDevices.length) {
      log("bad", "重新规划失败：剩余设备无安全批次，详见卡点诊断");
    } else if (deniedDevices.length) {
      log("info", "已按当前转发表重新规划剩余设备的切换批次");
    }
  } finally {
    state.busy = false;
  }
}

// ---------------------------------------------------------------------------
// 结果渲染（全部针对 state.active）
// ---------------------------------------------------------------------------
function renderResults() {
  const a = state.active;
  const r = a && a.result;
  if (!r) return;
  $("#drill-card").hidden = false;
  $("#fwd-card").hidden = false;

  const doneCount = Object.values(a.switched).filter(Boolean).length;
  $("#progress-text").innerHTML =
    `已切换 <b>${doneCount}</b> / ${r.router_ids.length} 台` +
    (a.paused ? '　<span class="path-bad">（有设备拒绝：后续暂停，等待重排）</span>' : "") +
    (a.dispatchHeld ? '　<span class="path-bad">（下发已暂缓）</span>' : "");
  $("#paused-banner").hidden = !a.paused;
  $("#hold-banner").hidden = !a.dispatchHeld;
  $("#done-banner").hidden = !r.all_done;
  $("#replan-btn").hidden = r.all_done || !a.paused;
  $("#pause-dispatch-btn").textContent = a.dispatchHeld ? "▶ 恢复下发" : "⏸ 暂缓下发";

  renderDispatchRecords();
  renderPlan(r);
  renderFeasibleBatches(r);
  renderForwarding(r);
  renderDiagnosis(r);
}

function renderPlan(r) {
  const area = $("#plan-area");
  if (r.all_done) {
    area.innerHTML = '<p class="path-ok">✅ 切换方案已全部执行完毕。</p>';
    return;
  }
  if (!r.plan) {
    area.innerHTML = '<p class="path-bad">⚠ 从当前状态出发不存在可行批次序列，请查看下方卡点诊断。</p>';
    return;
  }
  if (r.plan.length === 0) { area.innerHTML = ""; return; }

  area.innerHTML = r.plan.map((batch, i) => {
    const chips = batch.map((rid) =>
      `<span class="device-chip ${state.active.switched[rid] ? "chip-new" : "chip-old"}">${esc(rid)}</span>`
    ).join(" ");
    const isFirst = i === 0;
    return `<div class="plan-batch ${isFirst ? "active" : ""}">
      <div class="batch-title">第 ${i + 1} 批（${batch.length} 台）：${chips}</div>
      ${isFirst ? batchControls(batch, "plan") :
        `<p class="hint">${state.active.paused ? "原计划已暂停，待本批复核通过后再继续" : "等待上一批完成"}</p>`}
    </div>`;
  }).join("");
  area.querySelectorAll("button[data-action='execute']").forEach((btn) =>
    btn.addEventListener("click", () => executeBatch(btn)));
}

function renderFeasibleBatches(r) {
  const card = $("#batches-card");
  if (r.all_done || !r.feasible_batches.length) { card.hidden = true; return; }
  card.hidden = false;
  const safe = r.feasible_batches.filter((b) => b.feasible);
  const unsafe = r.feasible_batches.filter((b) => !b.feasible);

  $("#batches-area").innerHTML =
    `<p><b class="path-ok">安全批次 ${safe.length} 个</b>，
      不安全批次 ${unsafe.length} 个（展开可见失败的切换子集与环路路径）。
      草稿核对期间也可在此沿原拓扑确认任意安全批次。</p>` +
    r.feasible_batches.map((b, bi) => batchCardHtml(b, bi)).join("");

  document.querySelectorAll("#batches-area button[data-action='execute']").forEach((btn) =>
    btn.addEventListener("click", () => executeBatch(btn)));
}

function batchCardHtml(batch, bi) {
  const head = `<div class="batch-box" style="${batch.feasible ? "" : "background:#fef2f2;border-color:#fca5a5"}">
    <div class="batch-title">
      <span class="${batch.feasible ? "path-ok" : "path-bad"}">
        ${batch.feasible ? "✔ 安全" : "✘ 不安全"}</span>
      批次：${batch.routers.map(esc).join("、")}
      （${batch.routers.length} 台，校验 ${batch.checks.length} 个切换子集）
    </div>`;
  const ctrl = batch.feasible ? batchControls(batch.routers, "feasible-" + bi) : "";
  const failChecks = batch.checks.filter((c) => !c.ok);
  const evidence = `<details><summary>查看子集校验明细（${failChecks.length} 个失败子集）</summary>
    <table class="subset-table"><thead><tr><th>已切子集</th><th>结果</th><th>失败转发路径</th></tr></thead><tbody>
    ${batch.checks.map((c) => `<tr>
      <td class="mono">${c.switched_in_subset.length ? c.switched_in_subset.map(esc).join(",") : "（空集，切换前）"}</td>
      <td class="${c.ok ? "path-ok" : "path-bad"}">${c.ok ? "通" : "不通"}</td>
      <td class="mono">${c.failures.map((f) =>
        `[${esc(f.network)}] ${esc(f.router)}: ${esc(f.path_text)}`).join("<br>") || "—"}</td>
    </tr>`).join("")}
    </tbody></table></details>`;
  return head + ctrl + evidence + "</div>";
}

// ---------------------------------------------------------------------------
// 转发表（活跃区与草稿区共用）
// ---------------------------------------------------------------------------
function forwardingTableHtml(r, switched) {
  const nets = r.network_ids;
  let html = `<table class="fwd-table"><thead><tr><th>路由器</th><th>状态</th>` +
    nets.map((n) => `<th>到 ${esc(n)} 的转发路径</th>`).join("") + `</tr></thead><tbody>`;

  r.router_ids.forEach((rid) => {
    const isNew = switched[rid];
    html += `<tr><td><b>${esc(rid)}</b></td>
      <td><span class="fwd-switch ${isNew ? "fwd-new" : "fwd-old"}">
        ${isNew ? "新下一跳" : "旧下一跳"}</span></td>`;
    nets.forEach((n) => {
      const entry = r.current_state.networks[n].find((e) => e.router === rid);
      html += `<td class="mono ${entry.ok ? "path-ok" : "path-bad"}">
        ${entry.ok ? "✔" : "✘"} ${esc(entry.path_text)}</td>`;
    });
    html += "</tr>";
  });
  html += "</tbody></table>";
  return (r.current_state.ok
    ? '<p class="path-ok">✔ 当前转发表下，每台路由器到两个网段均可达。</p>'
    : '<p class="path-bad">✘ 当前转发表存在不通路径（见下表红色行）。</p>') + html;
}

function renderForwarding(r) {
  $("#fwd-area").innerHTML = forwardingTableHtml(r, state.active.switched);
}

// ---------------------------------------------------------------------------
// 卡点诊断（活跃区与草稿折叠区共用）
// ---------------------------------------------------------------------------
function diagnosisBodyHtml(r) {
  const d = r.diagnosis;
  if (!d) return "";
  let html = `<div class="diag-block"><b>结论：</b>${esc(d.reason)}</div>`;
  html += "<h3>基线校验</h3>" + d.endpoints.map((ep) =>
    `<div class="diag-block ${ep.ok ? "good" : ""}">
      <b>${esc(ep.title)}：${ep.ok ? "全网可达" : "本身就不通"}</b>
      ${failureList(ep.failures)}</div>`).join("");
  html += "<h3>逐台试切（当前状态下只切一台）</h3>";
  html += `<table><thead><tr><th>试切设备</th><th>结果</th><th>卡住的转发路径</th></tr></thead><tbody>` +
    d.singletons.map((s) => `<tr>
      <td><b>${esc(s.router)}</b></td>
      <td class="${s.ok ? "path-ok" : "path-bad"}">${s.ok ? "通" : "成环/不通"}</td>
      <td class="mono">${s.failures.map((f) =>
        `[${esc(f.network)}] ${esc(f.router)}: ${esc(f.path_text)}`).join("<br>") || "—"}</td>
    </tr>`).join("") + "</tbody></table>";
  if (d.pairs && d.pairs.length) {
    html += `<h3>两台同时试切仍失败的组合</h3>` +
      d.pairs.map((p) => `<div class="diag-block">
        <b>${esc(p.routers.join(" + "))}</b>${failureList(p.failures)}</div>`).join("");
  }
  return html;
}

function renderDiagnosis(r) {
  const card = $("#diag-card");
  if (!r.diagnosis) { card.hidden = true; return; }
  card.hidden = false;
  $("#diag-area").innerHTML = diagnosisBodyHtml(r);
}

function failureList(failures) {
  if (!failures.length) return "";
  return `<ul class="mono" style="margin:6px 0 0;padding-left:18px">` +
    failures.map((f) => `<li>[${esc(f.network)}] 从 ${esc(f.router)} 出发：
      <span class="path-bad">${esc(f.path_text)}</span></li>`).join("") + "</ul>";
}

document.addEventListener("DOMContentLoaded", init);
