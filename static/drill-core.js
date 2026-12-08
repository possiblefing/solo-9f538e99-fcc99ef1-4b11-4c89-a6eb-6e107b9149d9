/* 拓扑编辑草稿 / 应用映射的纯逻辑（无 DOM 依赖，浏览器与 Node 均可加载）。
 *
 * 业务规则（见修复说明）：
 * - 录入表是一份“草稿编辑器”模型：每一行有稳定 uid 与行来源标记 carried。
 * - carried=true 表示该行从“已应用拓扑”的表格镜像继承而来；carried=false
 *   表示草稿期间新增的行（含删掉后同名重加的设备）。
 * - 应用草稿时的切换状态映射：
 *     * 未删且未改名的继承行（carried 且当前 id === baseId）沿用最新已确认进度；
 *     * 改名行、新增行（含删后同名重加）一律从旧路由起步（switched=false）。
 */
"use strict";

(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.DrillCore = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const MAX_ROUTERS = 8;

  let uidSeq = 0;
  function nextUid() {
    uidSeq += 1;
    return "row-" + uidSeq;
  }

  function trim(v) {
    return String(v == null ? "" : v).trim();
  }

  /**
   * 从已应用拓扑配置构造编辑器模型（表格的唯一数据源）。
   * config: {network_ids: string[], batch_limit: number,
   *          routers: [{id, hops: {net: [old, new]}}]}
   * 编辑器固定保留两个网段槽位（与页面两个网段输入框对应），不足补空槽。
   */
  function seedEditorFromConfig(config) {
    const netNames = (config.network_ids || []).map(trim);
    while (netNames.length < 2) netNames.push("");
    const routers = (config.routers || []).map((r) => {
      const hops = netNames.map((net, slot) => {
        if (net && r.hops && Array.isArray(r.hops[net])) {
          return [trim(r.hops[net][0]), trim(r.hops[net][1])];
        }
        // 配置只有一个网段时，第二个槽位留空
        const srcNet = (config.network_ids || [])[slot];
        if (srcNet && r.hops && Array.isArray(r.hops[srcNet])) {
          return [trim(r.hops[srcNet][0]), trim(r.hops[srcNet][1])];
        }
        return ["", ""];
      });
      return {
        uid: nextUid(),
        carried: true,
        baseId: trim(r.id),
        id: trim(r.id),
        hops, // hops[slot][0]=旧下一跳, [1]=新下一跳
      };
    });
    return {
      netNames: netNames.slice(0, 2),
      batchLimitText: String(config.batch_limit || ""),
      routers,
      deletedBaseIds: [],
    };
  }

  /** 生成不与当前编辑器内 ID 冲突的新设备 ID（R<n>，冲突时加 -i 后缀）。 */
  function uniqueRouterId(editor, base) {
    const existing = new Set(editor.routers.map((r) => trim(r.id)));
    let candidate = base;
    let i = 1;
    while (existing.has(candidate)) {
      candidate = base + "-" + i++;
    }
    return candidate;
  }

  function makeNewRow(editor, id) {
    return {
      uid: nextUid(),
      carried: false,
      baseId: null,
      id,
      hops: editor.netNames.map(() => ["DIRECT", "DIRECT"]),
    };
  }

  /** 删除一行：记录被删继承行的 baseId，用于识别“删后同名重加”。 */
  function removeRow(editor, uid) {
    const idx = editor.routers.findIndex((r) => r.uid === uid);
    if (idx < 0) return null;
    const [removed] = editor.routers.splice(idx, 1);
    if (removed.carried && removed.baseId) {
      if (!editor.deletedBaseIds.includes(removed.baseId)) {
        editor.deletedBaseIds.push(removed.baseId);
      }
    }
    return removed;
  }

  /**
   * 把编辑器模型序列化为 /api/analyze 的配置片段（不含 switched）。
   * 仅做 trim 与基础结构整理；下一跳合法性等交给服务端校验并回显中文错误。
   */
  function serializeEditor(editor) {
    const network_ids = editor.netNames.map(trim).filter(Boolean);
    if (network_ids.length === 0) {
      throw new Error("至少填写一个网段名称");
    }
    if (network_ids.length > 2) {
      throw new Error("最多支持 2 个网段");
    }
    if (editor.routers.length === 0) {
      throw new Error("至少录入 1 台路由器");
    }
    if (editor.routers.length > MAX_ROUTERS) {
      throw new Error("最多支持 8 台路由器");
    }

    const limit = parseInt(editor.batchLimitText, 10);
    if (!Number.isFinite(limit) || limit < 1) {
      throw new Error("单批设备数上限必须是 >= 1 的整数");
    }

    const routers = editor.routers.map((row) => {
      const id = trim(row.id);
      const hops = {};
      // 按页面固定的两个槽位遍历：空名槽位跳过，但槽位下标保持对齐，
      // 因此“槽0 留空、槽1 有名”时仍取 row.hops[1]。
      editor.netNames.forEach((rawName, slot) => {
        const net = trim(rawName);
        if (!net) return;
        const pair = row.hops[slot] || ["", ""];
        hops[net] = [trim(pair[0]), trim(pair[1])];
      });
      return { id, hops };
    });

    const ids = routers.map((r) => r.id);
    if (ids.some((id) => !id)) throw new Error("存在未命名的路由器");
    if (new Set(ids).size !== ids.length) {
      const dup = ids.find((id, i) => ids.indexOf(id) !== i);
      throw new Error(`路由器 ID 重复：${dup}`);
    }

    return { network_ids, batch_limit: limit, routers };
  }

  /**
   * 计算草稿分析 / 应用时使用的 switched 映射。
   * @param editor 草稿编辑器模型
   * @param activeSwitched 最新已确认演练进度 {rid: boolean}（原拓扑）
   * @returns {{switched: Object, infos: Array}}
   */
  function buildDraftSwitched(editor, activeSwitched) {
    const prev = activeSwitched || {};
    const switched = {};
    const infos = editor.routers.map((row) => {
      const id = trim(row.id);
      const info = rowMappingInfo(row, prev, editor.deletedBaseIds || []);
      switched[id] = info.inherits;
      return { uid: row.uid, id, ...info };
    });
    return { switched, infos };
  }

  /**
   * 单行的切换状态来源说明（同时决定映射与表格芯片文案）。
   * kind:
   *  kept-new   继承行、未改名、原演练中已切 -> 沿用 true
   *  kept-old   继承行、未改名、原演练中仍旧 -> false
   *  renamed    继承行但 ID 已改 -> 新身份，从旧路由起步
   *  readded    草稿中删掉过同名继承设备后又新增同名行 -> 从旧路由起步
   *  new        草稿新增行 -> 从旧路由起步
   */
  function rowMappingInfo(row, activeSwitched, deletedBaseIds) {
    const id = trim(row.id);
    const prev = activeSwitched || {};
    if (row.carried) {
      if (id && id === trim(row.baseId)) {
        const inherits = prev[row.baseId] === true;
        return {
          inherits,
          kind: inherits ? "kept-new" : "kept-old",
          label: inherits ? "演练进度沿用：已切新" : "演练进度沿用：仍旧",
        };
      }
      return {
        inherits: false,
        kind: "renamed",
        label: `已改名（原 ${trim(row.baseId) || "?"}）：按新设备从旧路由起步`,
      };
    }
    if (id && (deletedBaseIds || []).includes(id)) {
      return {
        inherits: false,
        kind: "readded",
        label: "删后同名重加：从旧路由起步",
      };
    }
    return {
      inherits: false,
      kind: "new",
      label: "草稿新增设备：从旧路由起步",
    };
  }

  /** 比较两份配置的路由条目（按 id 与各网段新旧下一跳）是否完全一致。 */
  function sameConfig(a, b) {
    if (!a || !b) return false;
    if (String(a.batch_limit) !== String(b.batch_limit)) return false;
    const na = (a.network_ids || []).join("|");
    const nb = (b.network_ids || []).join("|");
    if (na !== nb) return false;
    const ra = a.routers || [];
    const rb = b.routers || [];
    if (ra.length !== rb.length) return false;
    for (let i = 0; i < ra.length; i += 1) {
      const x = ra[i], y = rb[i];
      if (x.id !== y.id) return false;
      for (const net of a.network_ids) {
        const hx = (x.hops && x.hops[net]) || [];
        const hy = (y.hops && y.hops[net]) || [];
        if (trim(hx[0]) !== trim(hy[0]) || trim(hx[1]) !== trim(hy[1])) {
          return false;
        }
      }
    }
    return true;
  }

  return {
    MAX_ROUTERS,
    nextUid,
    trim,
    seedEditorFromConfig,
    uniqueRouterId,
    makeNewRow,
    removeRow,
    serializeEditor,
    buildDraftSwitched,
    rowMappingInfo,
    sameConfig,
  };
});
