# 网页拓扑编辑修复报告（分批改路演练台）

日期：2026-12-08　范围：`static/`、`templates/`、`tests/`（后端规划引擎与 HTTP 接口未改）

## 1. 问题现象与根因

任务描述的两个故障都出在旧版 `static/app.js` 的"表格即状态"实现上：

1. **改了下一跳再增减路由器，刚填的值丢失。**
   旧 `addRouterRow()/removeRouterRow()` 直接修改 `state.config`（上一次
   `/api/analyze` 返回后、由 `readForm()` 快照下来的配置），随后
   `renderInputTable()` 用这份快照全量重建表格。用户在 DOM 输入框里新填、
   尚未点"生成方案"的值从未回写模型，重建时被旧快照覆盖。

2. **删掉已切设备后分析报错，恢复原录入再分析仍把它当成未切。**
   旧 `removeRouterRow()` 删行时立刻 `delete state.switched[removed.id]`，
   已确认进度被当场污染；随后草稿分析若被服务端以 400 拒绝（例如其它设备的
   下一跳指向被删设备），`submitAnalyze()` 在错误分支提前返回，不会用服务端
   结果纠正状态；用户把同名设备重新录入后再分析，请求里的 `switched` 仍由
   被污染的 `state.switched` 生成（该 ID 已不存在 → `false`），成功响应回显后
   该设备就被永久当成"未切"。根本原因是**拓扑录入没有草稿边界**：表格改动
   与正在进行的演练共用同一份状态，一次失败的编辑就能破坏已确认进度。

## 2. 修复方案

### 2.1 新增纯逻辑模块 `static/drill-core.js`（无 DOM 依赖）

UMD 形式同时供页面 `<script>` 与 Node 测试使用，集中实现：

- **编辑器模型**：每行有稳定 `uid`、`carried`（是否从已应用拓扑镜像继承）、
  `baseId`（继承时的原名）、按两个网段槽位对齐的 `hops[slot][0/1]`；
  网段名输入框与槽位一一对应，空名槽位跳过但不错位。
- `seedEditorFromConfig()`：从已应用配置生成编辑器镜像（全部 `carried=true`）。
- `add/remove` 模型操作；删除继承行时记录 `deletedBaseIds`，用于识别
  "删后同名重加"。
- `serializeEditor()`：把模型序列化为 `/api/analyze` 配置片段（trim、
  至少一个网段、1–8 台、ID 非空不重复、上限为正整数；下一跳合法性仍由
  服务端校验并回显中文错误）。
- **`buildDraftSwitched()` 应用映射规则**（与需求逐条对应）：
  - 未删且未改名的继承行（`carried && id === baseId`）→ 沿用最新已确认
    进度 `active.switched[baseId]`；
  - 改名行 → 新身份，`false`（从旧路由起步）；
  - 草稿新增行、以及删掉后同名重加的行 → `false`（从旧路由起步）。
- `rowMappingInfo()` 给出每行芯片文案（`kept-new/kept-old/renamed/readded/new`）。

### 2.2 重写 `static/app.js`：三层状态 + 草稿生命周期

- `state.active`：唯一"已应用"的演练（已应用拓扑 `config`、已确认进度
  `switched`、最近分析结果 `result`、暂停/暂缓标志、下发记录）。草稿的任何
  失败或取消都不触碰它。
- `state.editor`：录入表唯一数据源。所有输入事件即时写回模型（ID、各网段
  旧/新下一跳、网段名、批上限），因此**加行/删行只重建 DOM，其余输入原样
  保留**；每行新增"删除"按钮可精确删行，原"删除末行"保留；行 `<tr>` 实时
  同步 `data-rid` 便于定位。
- `state.draft`：草稿分析会话（`analyzing/ready/error` + 单调 `draftSeq`
  丢弃过期响应）。界面新增第 2 区"拓扑草稿核对"：
  - 分析中：状态提示，可放弃；
  - 失败（含 HTTP 400/校验错误/请求异常）：红色错误框显示服务端中文原因，
    提供"修正后重新分析"与"放弃草稿"；
  - 就绪且 `current_state.ok`（拟采用转发表下每台设备到每个网段均可达）：
    绿色门槛结论、逐行切换映射清单、草稿映射态转发表、只读的应用后重排
    预览，以及"**值班员确认：应用拓扑变更并重排**"与"放弃草稿"；
  - 就绪但转发表不通：红色门槛结论 + 红色路径/诊断，**不提供应用按钮**，
    只能修正重试或放弃。
- **应用语义**：点击确认后先按"最新表格 + 最新 `active.switched`"强制
  重新分析一次（满足"期间确认了批次，应用前按更新后的进度重新分析"）；
  仅当本次复核 `current_state.ok` 才提交——用草稿配置替换 `active.config`、
  用映射结果替换 `active.switched/result`，清空草稿并以新配置重建编辑器
  镜像，随后渲染演练区与重排方案、写应用日志；否则停留在草稿错误/拦截态。
- **取消/失败续跑**：放弃草稿时用 `active.config` 重建编辑器，恢复原录入；
  第 3–6 区始终渲染原拓扑的最新结果，批次确认按钮在草稿分析期间照常可用；
  操作日志改为 `state.records` 状态化渲染，新增"本演练下发记录"表
  （时间/批次/成功/拒绝），草稿失败、放弃、应用均不清除。
- 草稿挂起期间沿原拓扑确认批次走原 `analyzeActive()` 流程更新进度；草稿区
  显示"进度已更新/表格已修改，应用前将重分析"提示。
- 新增"⏸ 暂缓下发 / ▶ 恢复下发"开关：暂缓时禁用所有批次确认与单选项并
  显示横幅；原"拒绝→暂停→按当前转发表重排"流程保留并回归验证。
- `templates/index.html`：新增 `#draft-card`、`#editor-status`、
  `#hold-banner`、`#dispatch-records-area`、`#pause-dispatch-btn`、
  表格"切换状态映射/行操作"列，引入 `/static/drill-core.js`；卡片序号
  重排为 1 录入 / 2 草稿 / 3 演练 / 4 批次 / 5 转发表 / 6 诊断。
- `static/style.css`：补充草稿结论、映射芯片（新增琥珀色 `chip-warn`）、
  行删除按钮、动作区、旋转指示、下发记录表等样式，沿用原有视觉体系。
- **后端 `app/planner.py`、`app/web.py`、`run_wsgi.py` 未改动**：现有
  `/api/analyze` 已支持任意拓扑 + `switched` 映射与完整诊断，新流程全部在
  前端编排。

## 3. 实测结果（本沙箱真实执行）

环境：Debian 12、Python 3.11.2（初始无 Flask、无 docker）、Node v22.23.4；
用 Playwright 1.49 + Chromium 1148 做真实浏览器实测（系统库通过
`apt-get download` 取 17 个 deb 本地解压、`LD_LIBRARY_PATH` 注入，未用 root）；
另将 `Flask==3.0.3`、`gunicorn==22.0.0` 装到 `/tmp/drill-pylib`，按
Dockerfile 的 CMD 方式启动验证。

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 引擎单元测试 | `python3 -I -m unittest discover -s tests` | **16/16 OK** |
| 草稿映射纯逻辑 | `node --test tests/test_drill_core.mjs` | **8/8 通过** |
| HTTP 端到端（标准库入口 :8000） | `python3 -I tests/e2e_http.py` | **17/17 通过** |
| HTTP 端到端（gunicorn+Flask :8012） | `python3 -I tests/e2e_http.py http://127.0.0.1:8012` | **17/17 通过** |
| 浏览器全流程（自启 run_wsgi :8011） | `node tests/browser_verify.mjs` | **64/64 通过，5 场景无页面脚本错误** |
| 浏览器全流程（gunicorn+Flask :8012） | `VERIFY_BASE=http://127.0.0.1:8012 node tests/browser_verify.mjs` | **64/64 通过** |
| 容器入口等价验证 | `gunicorn --bind 127.0.0.1:8012 --workers 2 'app.web:create_app()'` | 启动成功；`/`、`/static/drill-core.js`(200, text/javascript)、`/static/app.js`、`/api/samples` 均 200 |

浏览器 5 个场景与需求逐条对应（断言均基于真实 DOM 与抓到的
`/api/analyze` 请求体）：

- **场景1 加删行保留输入（10 项）**：R1 的 NET-A 旧跳填 `ZZZ_KEEP_1`、
  R2 的 NET-B 新跳填 `MARK_KEEP_2`、网段1 改名 NET-X；连续"增加"到 8 行、
  "删除末行"、行内删除新加的 R7 后，两个标记值与改名后的表头/取值全部保留。
- **场景2 失败后续跑（15 项）**：首批 `[R1,R4]` 全成功 → 进度 2/6、下发
  记录表有 R1/R4；行内删除已切的 R1（R2 新跳指向 R1）→ 点"分析草稿"收到
  **400** 且错误框指明 R1 不是已录入路由器；此时活跃进度仍 2/6、第 5 区
  仍显示 R1 走新路径 `R1 -> (直连)` 且可达、下发记录保留；点"放弃草稿"后
  表格恢复 6 行且 R1 芯片为"**已切新·沿用**"（未被当成未切）；随后沿原
  拓扑确认 `[R2,R5]`、`[R3,R6]` 至完成横幅出现；续跑请求体始终是原 6 台
  拓扑。
- **场景3 修正重试 + 映射 + 期间批次 + 应用重排（20 项）**：删已切 R4 →
  草稿 400 → 新增行并同名填回 R4 原始 4 个下一跳 → 重新分析达
  `draft-verdict-ok`；抓到首次草稿请求体
  `switched={R1:true,R2:false,R3:false,R5:false,R6:false,R4:false}`
  （未删未改名 R1 沿用；删后同名重加 R4 为 false，共 6 键），草稿区出现
  "同名重加·旧路由"与重排预览；草稿挂起期间在安全批次区确认单台 `[R2]`
  → 进度 3/6，草稿出现"进度已更新、应用前将重分析"提示；点应用后抓到
  应用前重分析请求体
  `{R1:true,R2:true,R3:false,R5:false,R6:false,R4:false}`（R2 沿用最新
  进度，重加 R4 仍旧路由）；应用成功后草稿区关闭、进度按映射落账
  **2/6**（R4 按规则重置，不计入已切）、R4 芯片"仍旧·沿用"、R1/R2
  "已切新·沿用"、下发记录与应用日志保留；重排首批实测为 `[R3,R4]`，
  逐批确认 `[R5]`、`[R6]` 后全部完成、终态表全网可达。
- **场景4 应用门槛拦截（8 项）**：同样删 R4 同名重加后，草稿期间确认
  `[R2,R5]`；最新进度下映射态为 R4 走旧路（→R5）而 R5 已切走新路
  （→R4），形成 `R4 -> R5 -> R4` 环；点应用触发重分析后显示
  `draft-verdict-bad` 与环路路径，**应用被拒绝**、草稿卡片仍在、活跃
  进度仍 4/6、表格仍是草稿；放弃后原拓扑 R4 恢复"已切新·沿用"，原转发表
  仍全网可达。
- **场景5 既有拒绝流程回归 + 暂缓开关（11 项）**：首批 `[R1,R4]` 中
  R1 选拒绝、R4 成功 → 进度 1/6、暂停横幅与"重新规划"按钮出现、重排首批
  含 R1 不含 R4（引擎方案 `[R1,R5],[R2,R6],[R3]`）；"暂缓下发"后确认
  按钮禁用、横幅出现，恢复后可用；逐批执行至全部完成。

复现命令（浏览器脚本支持 `VERIFY_BASE` 指向外部服务；默认自启
`run_wsgi.py`）：

```bash
python3 -I -m unittest discover -s tests -v
node --test tests/test_drill_core.mjs
python3 -I tests/e2e_http.py            # 先启动 run_wsgi.py 或 compose
node tests/browser_verify.mjs           # 需 npm i playwright 且装好 Chromium 系统库
```

## 4. 待补事项 / 限制

- **未能在本沙箱实际运行 Docker Compose**：环境无 `docker`/`docker-compose`
  二进制与守护进程。已用与 `Dockerfile` 完全相同的
  `gunicorn + Flask 3.0.3 + app.web:create_app()` 命令在本机等价验证
  （路由、静态资源、API、64 项浏览器流程全通过）；新文件
  `static/drill-core.js` 位于 `COPY static ./static` 整体复制范围内，
  `docker-compose.yml`、`Dockerfile`、端口映射均未改动。建议在有 Docker
  的环境执行一次 `docker compose up --build` 做最终演示确认。
- 浏览器实测脚本 `tests/browser_verify.mjs` 与 Node 逻辑测试
  `tests/test_drill_core.mjs` 已入库，但 Playwright 依赖与 Chromium
  系统库未入库；复现需 `npm install playwright` 并
  `npx playwright install --with-deps chromium`（或像本次一样本地解压
  deb + `LD_LIBRARY_PATH`）。
- 无头 Chromium 未装中文字体，截图里中文显示为方块；DOM 文本断言与
  正常桌面/容器浏览器（含 CJK 字体）不受影响。
- 沿用 README 已列限制：无持久化（刷新丢进度，状态仅浏览器内存）；
  规划为 2^n 全量枚举、按 ≤8 台设计；无鉴权与审计落库。后续可把
  active/draft 与下发记录写入 localStorage 或后端，支持刷新续练。
