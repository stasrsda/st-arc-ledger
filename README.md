# 弧光账本 · ArcLedger (`v2.0.0-alpha.1`)

面向 **SillyTavern（酒馆）** 的 Agentic 长程记忆原生扩展：纯原生 ES Module（零构建、零 npm 依赖），支持单卡及单卡多 NPC 沙盒、KV Cache 冻结前缀、三种可随时切换的读盘模式、AI 读卡建表与 P0 人工锁定机制。

> **说明**：v2 架构专注于单卡角色（含单卡多 NPC 沙盒）；检测到酒馆原生群聊（`ctx.groupId`）时将自动进入休眠模式（零注入、零写入、自动卸载原生工具）。

---

## 1. 一键导入 SillyTavern

1. 将整个 `st-arc-ledger` 目录复制到酒馆第三方扩展目录：
   ```
   SillyTavern/public/scripts/extensions/third-party/st-arc-ledger/
   ```
   （或直接在酒馆顶部 **扩展 → 安装扩展** 中填入仓库地址安装）。
2. 刷新酒馆页面，顶部栏会出现 **「弧光账本 v2」** 状态徽章，点击即可打开 **6 页签可视化工作台**：
   - `⚙️ 1. 总览与配置`：读盘模式、预算档位（`light` 6K / `standard` 18K / `deep_sandbox` 45K / 自定义）、模型槽配置、回溯补录与真机自检
   - `📜 2. 观察与卷宗`：按楼层 / 类别 / 叙述框架 / 知情人筛选观察事实与宏观 `Epoch` 卷宗
   - `💞 3. 人物与关系网`：多 NPC 图谱、心境、有向关系、未解心结、习惯冷却与别名合并
   - `🧵 4. 伏笔与心结`：剧情线索 / 承诺 / 悬念状态追踪与触发提示词
   - `🗺️ 5. 世界与自定义表`：AI 读卡建表向导、内置地点/势力/物品与自定义表编辑（支持 P0 字段锁）
   - `🔍 6. 查档轨迹与注入预览`：实时预览冻结静态前缀 `<arc_ledger_static>` 与 `@D1` 动态注入 `<arc_ledger_dynamic>`、查档工具轨迹及增强槽错误面板

---

## 2. 三种可随时切换的读盘模式

在 **「1. 总览与配置」** 中可随时热切换（`Mode 3` 切走时会自动卸载全部 `arc_*` 工具，零残留）：

| 模式 | 内部标识 | 工作方式 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **Mode 1：纯宽前缀直注** | `pure_wide_prefix` | 将冻结静态前缀 + `@D1` 动态场景/增量/克制简报（≤4条）直注主模型，**零额外检索延迟** | 主模型上下文充足、追求最低延迟与高 KV Cache 命中率 |
| **Mode 2：混合子代理查档（默认）** | `hybrid_subagent` | 冻结前缀 + 复合隐式门控触发只读子代理（共享 4 个只读工具，最多 3 轮，自动降级单次 JSON），输出经本地 `knownBy` 二次核验的简报（≤5条 + `⚠️` 防开天眼警告） | 多 NPC 秘密隔离、千楼深档精准调阅与高性价比控本 |
| **Mode 3：主模型原生工具** | `native_main_tools` | 通过酒馆 `registerFunctionTool` 注册 4 个只读工具（`arc_list_memory_index` / `arc_search_ledger` / `arc_read_raw_floors` / `arc_inspect_entities_and_tables`），若宿主不支持自动回退 | 主模型支持原生 Function Calling 且希望由主模型自主按需查档 |

---

## 3. 模型槽配置（1 必需 + 2 可选）

- **1 个必需槽位 — 副 LLM（OpenAI 兼容直连或酒馆 Connection Profile）**：
  - 负责异步 Observer 归档、辩证 Reflector 反思压缩与 Mode 2 只读子代理；支持将写端（Observer / Reflector）与读端拆分为不同模型。
- **2 个可选增强槽位（默认全部关闭 `enabled: false`，关闭时零请求、零报错）**：
  1. **Decision Router（默认 `gemini-decision-1`）**：单请求并发输出 `trigger_deep_recall` / `scene_changed` / 候选评分，支持写前框架与 `knownBy` 审计（`auditWriteDraft`）及归档重排。
  2. **Embedding Recall（支持 Gemini `:embedContent` 与 OpenAI `/embeddings`）**：按 `fnv1aHash` 增量向量化，与词法/CJK 二元组检索融合提升跨千楼语义召回。
  - 任一可选槽位异常（401/403/429/5xx/超时）均会记录到可见错误列表，并支持按需开启严格中断模式（`strictHaltOnError`）。

---

## 4. AI 读卡建表与 MVU 去重

- 在 **「5. 世界与自定义表」** 点击 **AI 读卡生成建议表**：自动读取当前角色卡、世界书摘要、用户补充要求及当前 MVU (`stat_data`) 托管字段。
- 已由 MVU 追踪的数值（如好感、体力、银两等）会被自动加入去重跳过列表，避免建表冗余；支持勾选预览后以追加/替换应用，并可导出/导入可复用表模板。

---

## 5. 严格跳过最新楼层 + 截断重填与 P0 锁定工作流

- **永不归档最新楼层（`0 .. chat.length - 2`）**：发送拦截器与水位线同步严格跳过最新楼层 `chat.length - 1`，确保玩家高频编辑或 Swipe 最新一条消息时无需反复重算账本。
- **删楼截断 + 一次性撤销**：若从末尾删楼导致已归档水位线超出当前范围，账本自动截断并在工作台提供 **「撤销上次删楼截断」**（单次生效，防误删）。
- **改楼标脏 + 原位重填（Truncate & Refill）**：修改历史楼层后，`dirtyFloors` 会触发提示横幅，点击 **「截断并重填」** 即从该楼层起清空后续派生数据并重新排入 Observer 队列；用户手动开启的 **P0 全局字段锁（`sourceFloor: null` / `userLocked`）** 在重填后完整保留不被覆盖。
- **跨端存储与分支写时复制（COW）**：仅在 `chatMetadata.arc_ledger_ref` 写入 `<500B` 瘦引用，完整账本双写至浏览器 `IndexedDB` 与酒馆 `/api/files/upload`；克隆分支对话时自动分配独立 `ledgerId`，互不污染。

---

## 6. 独立可视化沙盒 (`demo.html`)

无需启动酒馆，在仓库根目录启动任意本地静态服务器即可打开 `demo.html` 直观体验：
```powershell
npx serve .
# 浏览器访问 http://localhost:3000/demo.html
```

---

## 7. 运行自动化测试与真实 API 盲测

在仓库根目录执行：

```powershell
# 1. 运行完整 v2 单元、集成与 1500 楼端到端测试套件（确定性零外部依赖）
node --test tests/v2-*.test.mjs

# 2. 未配置真实 API 时运行盲测脚本：诚实提示未配置并安全退出（不伪造通过）
node tests/run-live-eval.mjs

# 3. 挂载真实副 API（及可选增强槽）运行端到端盲测与客观耗时/Token 报告
$env:ARC_API_URL="https://你的OpenAI兼容接口/v1"
$env:ARC_API_KEY="sk-..."
$env:ARC_MODEL="gpt-4o-mini"
# 可选：Decision Router 与 Embedding 真实连通性测试
# $env:ARC_DECISION_URL="https://generativelanguage.googleapis.com/v1beta"
# $env:ARC_DECISION_KEY="AIza..."
# $env:ARC_EMBED_URL="https://generativelanguage.googleapis.com/v1beta"
# $env:ARC_EMBED_KEY="AIza..."
node tests/run-live-eval.mjs
```
