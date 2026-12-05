# 弧光账本（ArcLedger）v2 — 面向长上下文旗舰模型的 Agent-Native 酒馆记忆引擎设计规格书

> **日期**：2026-12-05  
> **范围定级**：完整项目（Full Project）  
> **状态**：已通过独立审查员检查并合并修订，待用户最终批准（获批前不修改任何产品代码）

---

## 1. 背景、意图与核心优先级

### 1.1 为什么要重做，而不是沿用现有酒馆数据库？
现有酒馆主流记忆插件（如龙血玄黄数据库、小白X 摘要、Horae 等）本质上都是 **32k 旧模型时代的产物**：
1. 为了帮旧模型省上下文，把几百楼剧情硬压成一两千 token 的扁平干瘪表格，导致人物情绪、微妙潜台词和人际张力在压缩中彻底流失；
2. 依赖被动单次 RAG（`jieba` / BM25 / 向量余弦 Top-K）提前猜碎片塞给主模型，面对 RP 里极低信噪比、隐式旧物共鸣、多 NPC 视界隔离与戏剧反讽时频频失效。

本项目面向 **150k～500k 健康输入窗口的现代旗舰长上下文模型**（如 Argon / Neon 等）与 **独立副 API**，将 2026 年成熟的 Agent 记忆范式（观察者-反思者流、编译式虚拟 Wiki/表、辩证心智理论、只读工具查档）针对酒馆 RP 场景做深度重构。在大窗口时代，记忆引擎要解决的不仅是“超长截断后忘事”，更是 **几十万字散落各处导致的注意力稀释（Lost in the Middle）、多 NPC 关系演进错乱、未在场角色全知穿帮、未完伏笔丢失，以及 RLHF 瞬间原谅奉承**。

### 1.2 核心优先级（不可颠倒）
1. **活人感（P1）**：人与人的交互是核心——不仅涵盖 `{{user}} ↔ 主角`，还覆盖大型沙箱与多 NPC 场景下的 `NPC ↔ NPC` 关系演进、未解情绪心结的惯性、隐瞒与戏剧反讽、克制的微表情/态度体现。
2. **不忘事（P2）**：经原文核验锁死的原话、事件时间线、未完伏笔与打断的对话、世界现状与自定义表状态永不被有损滚动摘要悄悄磨平；超长篇（500～5000+ 楼）可按需回溯当年清洗后的原始楼层原文。
3. **全自动省心 + 玩家 P0 查改主权（P3）**：配好副 API 与（可选）开卡建表后全自动静默运行；前端随时可查、可手改、可锁死任何条目（玩家手动锁定永远覆盖 AI 自动提取），并可透明查看查档轨迹与实际注入内容。

---

## 2. 目标、非目标与反目标

### 2.1 目标（Goals）
- **100% 纯前端一键导入**酒馆原生第三方扩展（零 Node.js 服务端插件，零强制 `JS-Slash-Runner` / `TavernHelper` 依赖）。
- **全卡型兼容**：单卡单主角、单卡多 NPC、大型沙箱卡（多地点/多势力/多物品/多暗线）、MVU 卡（`MagVarUpdate` / `stat_data` / `[InitVar]` / `<UpdateVariable>`）。
- **三种可自由切换的读取模式 + 异构可选增强槽**：支持纯宽前缀模式（0 等待）、宽前缀 + 隔离副 API 查档子代理（默认推荐）、主模型原生工具模式（高级可选）；模型配置采用「1 必填副 API 基础槽 + 2 个可开关可选增强槽（决策路由模型 `gemini-decision-1` + 外部向量召回槽 `Embedding`）」，关闭增强槽时零额外依赖。
- **AI 读卡建表 + 自由自定义表**：可调用副 API 读取当前卡设定、开场白、世界书、MVU 字段并结合用户自然语言需求生成该卡专用表结构，且支持前端自由增删改列与导出复用。
- **跨端同步且不撑爆 `.jsonl`**：基于酒馆原生文件 API（`/api/files/upload`）+ 浏览器 `IndexedDB` 热缓存持久化账本。

### 2.2 非目标（Non-Goals）
- **暂不支持酒馆原生多卡群聊（`ctx.groupId`）**：v2 专注单卡体系（含单卡单主角、单卡多 NPC、大型沙箱卡与 MVU 卡）。检测到原生多卡群聊时插件优雅休眠（不注入、不写库）并在面板顶部提示，多卡群聊留待 v3 扩展。
- **不耦合“重预设”**：不针对深度魔改思维链/特定第三方预设脚本写硬编码兼容，只依赖酒馆标准宿主能力。
- **不做 MVU 反向写回**：v2 仅对 MVU 做只读镜像、数值 delta 情绪归因与注入去重，不尝试写回 `stat_data`（避免触发 MVU 卡自带 Zod 校验失败）。
- **不做旧版 `v0.5.3` M0 聊天数据就地迁移（Clean Break）**：`v0.5.3` 仅为本地未上线原型，v2 采用全新 `schemaVersion: 2` 存储格式，仅兼容继承全局 API 设置，忽略旧 `chatMetadata.arcLedger`（并提供一键清理），已有长聊天通过 v2 分批补档重建。
- **不引入本地 WASM Embedding / 外部向量数据库服务，也不退回每轮被动向量 RAG**：默认关闭任何向量依赖；仅提供可选外部 Embedding API 作为 `search_ledger` 的混合初筛加速槽（默认关闭）。
- **不劫持 `window.fetch`**：所有注入均走酒馆官方拦截器与扩展提示词接口。

### 2.3 反目标（Anti-Goals — 出现即视为失败）
- **幽灵记忆**：玩家在最新楼反复 Swipe 刷卡或删楼回档后，AI 仍记得被刷掉/删掉分支里的事件。
- **全知/读心术穿帮**：未在场角色突然知道别处发生的事，或角色把他人内心独白/`<think>` 当成公开听见的话。
- **过度心理化（神经质）**：辩证反思每轮强行编造阴谋与委屈，把普通问候过度解读。
- **副模型文风污染**：廉价副模型输出抒情/网文腔总结，拉低顶配主模型文笔。
- **背书式回忆**：单轮向 `@D1` 灌入过多旧记忆，导致主模型像交考卷一样把历史全吐进一楼台词。
- **副 API 拒答污染**：NSFW/暗黑剧情触发副 API 审查拒答时，将拒答话术写入账本或卡死对话流。

---

## 3. 宿主环境与硬约束

已通过酒馆参考扩展源码核实的原生宿主能力与约束：
1. **扩展入口与注入**：`manifest.json` 注册 `generate_interceptor`；通过 `ctx.setExtensionPrompt(key, text, position, depth, scan, role)` 注入（无该函数时仅以非破坏式内存副本兜底，绝不持久污染 `ctx.chat`）。
2. **格式噪声清洗**：优先调用酒馆内置正则引擎 `extensions/regex/engine.js` 的 `getRegexedString(rawString, placement, { isPrompt: true, depth })`，复用角色卡与预设自带的发送前清洗规则，外加可开关的极薄兜底清洗（默认仅清残留 `<think>` 与 `<UpdateVariable>`，支持用户补充自定义正则）。
3. **零后端跨端持久化**：使用酒馆原生 `POST /api/files/upload`（`{ name, data: base64 }`）与 `GET /user/files/<name>`。**硬约束**：文件名必须严格仅含 ASCII 字符 `[a-zA-Z0-9_-]` 与 `.json` 后缀，禁止中文与特殊字符。
4. **独立副 API 通道**：支持两路且不寄生主对话输出——① 独立 OpenAI 兼容直连 `fetch`（支持 `/models` 拉取、自定义 BaseURL/Key/Model、单独指定写入模型与查档模型）；② 酒馆原生 `ConnectionManagerRequestService.sendRequest(profileId, messages, maxTokens, custom, overridePayload)`。
5. **原生工具调用检测（模式 3）**：通过 `ctx.isToolCallingSupported()` 检测支持度，使用 `ctx.registerFunctionTool` / `ctx.unregisterFunctionTool` 注册与清理只读工具。
6. **浏览器单页断电特性**：无 24/7 常驻服务端，玩家随时可能刷新、关网页、切卡或换设备，所有后台写入与补档必须基于水位线幂等、可中断、可续跑。

---

## 4. 方案比选与选定的统一架构

### 4.1 曾比选的 3 套方案（及已排除路线）
*已提前排除的路线*：① Node.js 服务端/Python 外部后端（违背一键纯前端）；② 被动向量 RAG + 静态小表（32k 时代旧范式，隐式触发漏召回且丢细节）。

| 方案 | 核心机制 | 优点 | 权衡/代价 |
| :--- | :--- | :--- | :--- |
| **方案 1：宽前缀 + 隔离副 API 查档子代理（可选原生主模型工具）** | 高保真宽前缀常驻 + 触发时派隔离副代理调只读工具翻原始楼层/归档，输出极净 `@D1` 简报 | 全卡型最稳、不挑主模型工具支持、超长篇（500～5000 楼）可 100% 翻原文、大窗口与工具上限兼得 | 触发查档时多等几秒；需实现工具循环与降级路径 |
| **方案 2：纯宽前缀编译引擎** | 写入/关系网/自定义表相同；读取侧无发送前子代理，靠 150k～500k 窗口直接吃 `25k～60k` 编译账本 + 本地门控 | 发送 0 等待、0 额外查档费用、结构最简、不挑副 API `tools` 能力 | 超过 500～1000+ 楼细节折叠后，无法按需翻回当年 100% 原始台词 |
| **方案 3：瘦前缀 + 主模型原生工具主导** | 静态前缀缩至 `4k～8k` 目录，由 Argon/Neon 主模型亲自调酒馆原生工具翻旧楼与沉睡表 | 查档智商吃满旗舰主模型、前缀最省 | 强依赖主模型接口/中转的 Function Calling 稳定性，且主模型可能懒调或打断流式 |

### 4.2 选定路线：统一内核 + 三档可切换读取模式
用户选择**三者共存、按需一键切换**。三套方案共享 **100% 相同的写入层、存储层、虚拟账本、多 NPC 关系网、AI 读卡自定义表与前端工作台**，仅读取装配层按模式分支：
1. **`pure_wide_prefix`（纯宽前缀模式 · 对应方案 2）**：0 等待、0 额外查档请求；适合短中篇、追求秒回或低配副 API。
2. **`hybrid_subagent`（宽前缀 + 隔离副 API 子代理 · 对应方案 1，默认推荐）**：宽前缀保底 + 复合隐式门控触发隔离副代理多步工具查档（不支持 `tools` 的副 API 自动降级单轮 JSON 目录选择）。
3. **`native_main_tools`（主模型原生工具模式 · 对应方案 3，高级可选）**：检测 `isToolCallingSupported()` 后把同一套只读工具注册给主模型亲自翻查；若当前主模型/中转不支持工具调用，自动回退至 `hybrid_subagent` 或 `pure_wide_prefix` 并在状态条明确提示原因。

**分层交付红利**：第一阶段落完统一写入/存储/关系网/自定义表/宽前缀编排后，模式 1 已是独立可用的完整产品；第二阶段构建统一只读工具核心，同时接出模式 2（隔离副代理）与模式 3（ST 原生工具桥）。

---

## 5. 详细系统设计

### 5.1 历史反悔、水位线与砍头重填机制
放弃复杂的实时多分支动态折叠，采用简单可预测、零幽灵记忆的**水位线 + 砍头重填**模型：
1. **最新楼不填（永远滞后 1 轮定稿）**：
   - 当聊天共有 `N` 楼（索引 `0 .. N-1`）时，仅把 `0 .. N-2` 视为已定稿可归档区间；最新一楼（`N-1`）处于自由编辑/刷卡态，用户可任意 Swipe 刷卡、重生成、手改，记忆系统完全不触发写入。
   - 当用户发送下一条消息（或点击手动「立即归档当前楼」）时，上一楼定稿并异步进入写入队列。
2. **楼层指纹与水位线（`lastArchivedFloor`）**：
   - 每条已归档楼层记录：`{ floor, fingerprint, swipeId, status: 'archived' | 'skipped_by_safety' | 'pending' }`（`fingerprint` 由清洗后文本的轻量内容哈希 + 长度组成）。
   - **删楼自动截断与幽灵防线** *(设计默认项)*：若检测到 `chat.length - 1 <= lastArchivedFloor`，自动丢弃所有 `sourceFloor >= chat.length`（含新暴露出的最新楼若变为未定稿则回退 1 位）产生的 AI 记录及绑定在已删楼层上的手改记录（同步暂存一份本地一次性撤销槽防误操作），杜绝被删时间线的幽灵记忆；仅保留全局手动创建（`sourceFloor === null`）的 P0 设定与自定义表 Schema，并触发静态前缀快照失效重编。
   - **编辑/切换旧楼 Swipe 的防误杀保护**：若检测到某已归档旧楼 `k`（`k <= lastArchivedFloor`）的清洗文本指纹发生变化：
     - 不自动砍掉 `k .. lastArchivedFloor` 后面可能上百楼的记录（避免改一个错别字烧掉 180 轮 API）；
     - 在插件顶部条与该楼记录旁**标黄提示「第 k 楼内容已变更」**，提供两个一键按钮：**「从第 k 楼砍头重填」**（原位截断 `>= k` 的 AI 自动记录并顺序重填，默认保留 P0 字段级/子项级锁定，确认弹窗提供「同时重置该区间手动锁定项」可选项）与 **「仅忽略此改动」**（更新指纹继续）。
3. **补档与断电续跑**：
   - 打开已有长聊天或刷新断电恢复后，检测到 `lastArchivedFloor < chat.length - 2` 时，可自动/一键启动**分批顺序补档**（支持暂停、恢复、切卡时自动中止并发防串线）。
4. **酒馆原生 Branch 兼容**：
   - 账本以当前聊天的 `ledgerId`（绑定聊天元数据）隔离存储；酒馆开新分支会复制聊天，新分支首次写入时检测到 `chatId` 变更即触发**写时复制（Copy-on-Write）**生成独立文件名与 `ledgerId`，原分支与新分支从此彻底隔离、各自记账。

### 5.2 零后端持久化架构
- **聊天元数据薄指针**（存入 `chat_metadata.arc_ledger_ref`，体积 < 500 字节）：
  `{ schemaVersion: 2, ledgerId, fileName, lastArchivedFloor, updatedAt, contentHash }`
- **本地热缓存**：浏览器 `IndexedDB`（库名 `arc_ledger_v2`，表 `ledgers` 与 `schema_templates`），页面加载与查询毫秒级响应。
- **跨端持久化**：写入后防抖（如 1.5s）序列化为 JSON，经 Base64 编码调用 `POST /api/files/upload` 存至酒馆服务端用户文件目录，文件名为 `arcledger_<ledgerId>.json`（纯 ASCII）。
- **多端冲突处理（PC ↔ 手机）**：切换聊天时同时读取 `IndexedDB` 与 `GET /user/files/<fileName>`，比对 `updatedAt` 与 `lastArchivedFloor`，默认取较新且校验通过的版本；若检测到双方都发生过独立修改且无法自动判定，弹窗提示用户选择保留本地或服务端版本，并始终支持一键导出/导入完整 `.json` 备份。

### 5.3 核心数据模型（虚拟记忆文件系统）
所有数据在内存与持久化 JSON 中以清晰分区组织，并在前端直接映射为可查、可改、可锁的表格与卡片：

#### A. 分层观察流（`observations[]` & `epochs[]`）
每条观察由 `Observer` 从定稿楼层提取，带 `sourceFloor` 以便截断回滚：
```json
{
  "id": "obs_0042",
  "sourceFloor": 42,
  "storyTime": "入秋第三日黄昏",
  "frame": "present",
  "category": "conflict",
  "visibility": "witnessed",
  "knownBy": ["user", "peer_su_qinghan"],
  "fact": "苏清寒在客栈二楼发现user左手旧伤渗血，当场收走了酒壶。",
  "claims": [
    { "speaker": "user", "statement": "只是刚才搬箱子蹭破点皮，不碍事。" }
  ],
  "verifiedQuotes": [
    { "speaker": "peer_su_qinghan", "text": "你每次说不碍事，回头都要发三天烧。", "floor": 42, "verified": true }
  ],
  "priority": "high",
  "pinned": false,
  "userLocked": false
}
```
- **`frame` 约束**：取值为 `present | flashback | dream | hypothetical | ooc`。仅 `present` 允许修改当下世界现状与角色客观状态；非 `present` 仅作为记忆/心理线索保留并明确标注来源域。
- **双轨真相**：`fact`（客观发生）与 `claims[]`（角色对外声称/撒谎内容）分离存储，绝不用声称覆盖事实，也不用事实抹掉撒谎行为。
- **原话锁死校验**：复用并强化 `verifiedQuotes` 校验逻辑——提取的引用必须在清洗后的目标楼层原文中匹配成功才标为 `verified: true`，防止副模型瞎编“当年说过的话”。
- **卷宗折叠（`epochs[]`）**：当活跃观察流超过当前前缀预算上限的观察区配额时，`Reflector` 将最早的一批观察压缩生成一份 `Epoch` 篇章卷宗（保留关键转折、未完后果、代表原话 ID），原 `observations` 标为 `archived: true` **永不删除**，下沉到归档供查档工具检索。

#### B. 完整多 NPC 社交关系网与动态生命周期（`peers{}` & `relations[]`）
1. **角色节点（`peers[peerId]`）**：
   - `id`, `name`, `aliases[]`, `tier`: `'core' | 'recurring' | 'transient'`, `status`: `'active' | 'dormant' | 'deceased' | 'merged'`, `mergedInto?`;
   - `factionIds[]`, `currentLocationId?`, `lastSeenFloor`, `mentionCount`, `interactionCount`;
   - `summary`（身份、核心诉求、性格底色）, `currentMindset`（仅 `core` / 活跃 `recurring` 维护的克制型辩证心智短句）, `epistemicNotes[]`（该角色当前已知的关键秘密/误解，按 `knownBy` 严格隔离）。
2. **动态生命周期规则**：
   - **自动晋升**：`transient` 角色一旦累计出场/互动 `>= 2` 楼，或卷入 `high` 优先级事件/未完伏笔，自动晋升为 `recurring`；与主角或核心主线持续高频互动、产生情感心结或核心阵营冲突时晋升为 `core`（玩家随时可在前端手动调整分级或锁死分级）。
   - **退场休眠与重逢唤醒**：`recurring` / `core` 若超过设定阈值（默认如 40 楼未出场、未被提及且无激活态紧急心结），自动转入 `dormant`（从常驻宽前缀折叠为单行索引，不挤占预算）；一旦新楼层出现其名字/别名或相关伏笔被触发，立即自动恢复 `active`。
   - **别名合并**：剧情后期揭晓身份（如“斗笠女剑客”→“苏清寒”）时，`Reflector` 提出合并建议或由用户在前端一键合并，自动将旧 `peerId` 的事件、`knownBy` 引用与关系边重定向至主角色并记录 `aliases`。
3. **有向人际关系边（`relations[]`）**：
   - 同时支持 **`user ↔ peer`** 与 **`peer_A ↔ peer_B`**，按 `(fromId, toId)` 建有向边（允许 A 暗恨 B 而 B 信任 A 的不对称关系）：
   ```json
   {
     "id": "rel_su_to_user",
     "fromId": "peer_su_qinghan",
     "toId": "user",
     "label": "外冷内护的同行旧识",
     "surfaceAttitude": "语气冷淡，公事公办",
     "innerAttitude": "怀疑对方仍在隐瞒旧伤与真正目的，嘴硬心软",
     "emotionalArc": "从戒备试探转为并肩同行，第42楼因隐瞒伤势再度出现裂痕",
     "openKnots": [
       { "id": "knot_1", "desc": "不满user屡次逞强隐瞒伤势", "intensity": "medium", "sinceFloor": 42, "status": "open", "userLocked": false }
     ],
     "secretsWithheld": ["尚未告诉user自己其实认出了黑衣人的佩刀纹样"],
     "debtsAndPromises": ["欠user一次荒庙挡刀之恩"],
     "sharedHabits": [
       { "id": "hab_1", "cue": "递茶换左手/摸旧伤", "behavior": "会皱眉盯住手腕但未必直接点破", "evidenceFloors": [18, 42], "cooldownFloors": 8, "lastTriggeredFloor": 42, "userLocked": false }
     ],
     "sourceFloor": 42,
     "lockedFields": [],
     "userLocked": false
   }
   ```
   - **信息传播与视界隔离**：仅当事件 `knownBy` 包含某角色，或后续记录了明确的传播行为（目击、转述、书信、公开流言）并将其加入 `knownBy` 时，该事实才允许进入该角色的辩证反思输入与前端认知列表。

#### C. 未完伏笔状态机（`threads[]`）
统一追踪被打断的对话、未完成动作、约定、未解心结、沙箱暗线谜团：
- 字段：`id`, `type`（`interrupted_speech | unfinished_action | promise | emotional_knot | plot_mystery`）, `title`, `detail`, `involvedPeers[]`, `knownBy[]`, `triggerCues[]`（旧物/地点/母题/情境触发线索）, `status`（`open | armed | dormant | resolved | dropped`）, `createdFloor`, `updatedFloor`, `resolvedFloor?`, `userLocked`。
- 明确要求：未解决的 `emotional_knot` 具**情绪惯性**，除非剧情中发生真实化解/和解事件，否则 `Observer` / `Reflector` 禁止将其悄悄标为 `resolved`。

#### D. 世界现状、MVU 只读镜像与自由自定义表（`worldState` & `customTables`）
1. **内置世界现状与沙箱表**（默认开启，可按卡关闭不需要的表）：
   - `scene_state`：当前叙事时间、当前地点、在场人物名单、当前气氛/正在进行的事；
   - `locations[]`：重要地点、状态变化、相关势力与遗留线索；
   - `factions[]`：势力/阵营、立场、与主角及关键 NPC 关系、当前动向；
   - `items[]`：关键信物/道具、当前持有者、来历、附带秘密或触发意义。
2. **MVU 只读镜像（`mvuMirror`）**：
   - 自动探测多源 MVU 变量（`TavernHelper.getVariables`、`message.variables`、`chatMetadata.variables`、`[InitVar]`、`<UpdateVariable>`）；
   - 记录每轮数值 `delta`（如好感 `-15`、警戒 `+20`），提供给 `Observer` / `Reflector` 做情绪归因，但**永不回写**；
   - 记录 MVU 已追踪字段列表，供**读卡建表**与**前缀注入**自动去重。
3. **自由自定义表引擎（`customTables`）**：
   - 每张自定义表由声明式 Schema 定义：
     ```json
     {
       "tableId": "tbl_cultivation",
       "name": "境界与功法表",
       "description": "记录主要角色修为境界、主修功法与瓶颈限制",
       "primaryKey": "character",
       "columns": [
         { "key": "character", "label": "角色", "type": "string", "required": true },
         { "key": "realm", "label": "当前境界", "type": "string" },
         { "key": "arts", "label": "核心功法", "type": "string" },
         { "key": "constraint", "label": "暗伤/瓶颈", "type": "string" }
       ],
       "updateRule": "仅当正文明确发生突破、习得新功法或受伤跌境时更新，不得臆测数值。",
       "injectInPrefix": true,
       "maxRowsInPrefix": 20,
       "createdBy": "ai_bootstrap"
     }
     ```
   - 行记录支持 `sourceFloor`（随砍头重填同步回滚；全局手动新增行 `sourceFloor: null`）与字段级锁定 `lockedFields[]` + 整行删除/保留标记 `userLocked`（P0 覆盖），前端提供完整增删改表、增删改列、导入导出模板 `.json`。

#### E. AI 读卡生成卡专用表（Card-Aware Schema Bootstrap）
- **触发方式**：新聊天首次启用插件时在引导条一键触发，或在「自定义表」页签随时点击「AI 读卡设计专用表」。
- **读取上下文**：当前角色卡核心字段（`name`, `description`, `personality`, `scenario`, `first_mes`）、已绑定角色世界书的常驻/关键条目摘要（带字数上限截断，防超大世界书撑爆副 API）、探测到的 MVU 字段清单、以及用户在对话框输入的**自然语言自定义需求**（如“这是一张权谋沙箱卡，额外帮我建一张【朝堂官职与派系表】和【秘密交易账本】，不要建好感度数值表”）。
- **两步确认流**：副 API 返回 JSON 草案（建议的自定义表 Schema + 是否关闭冗余内置沙箱表 + 可选初始角色/地点/势力种子）→ 前端以可视化卡片展示预览，允许用户先勾选、改列名或微调填表规则 → 点击「确认应用」才写入账本生效。支持「增量追加新表」或「替换旧自定义表」。

#### F. P0 玩家锁定覆盖粒度 *(设计默认项)*
为避免玩家只修改活角色的单个属性就把整个角色“冻死”不再演化，P0 锁定采用 **字段级 + 子项级粒度**：
- **活实体（`Peer`、`Relation`、`CustomTable` 行、`locations/factions/items`）**：维护 `lockedFields: string[]`（例如改过角色分级只锁 `['tier']`，改过表面态度只锁 `['surfaceAttitude']`）。后台 `Observer` / `Reflector` 合并更新时严格跳过 `lockedFields` 中的字段，但仍允许继续向该实体追加新的 `openKnots`、`sharedHabits`、`epistemicNotes` 或位置变动；同时支持显式勾选「锁定整条记录」。
- **离散条目（单条 `observation`、`thread`、`openKnots[]` 项、`sharedHabits[]` 项）**：各自带独立 `userLocked: boolean`，锁定后后台不可覆盖或自动标为解决/删除。

### 5.4 后台双潜意识写入代理（异步不阻塞）
1. **前置文本准备**：对目标定稿楼层先执行酒馆内置正则 `getRegexedString(..., { isPrompt: true })`，再按用户开关执行极薄残留兜底（`<think>`/`<UpdateVariable>`），并把当楼 MVU 数值变化拼为只读附加信号。
2. **`Observer`（观察者 · 每定稿楼层触发，补档时可按 3～5 楼小批合并提速）**：
   - 输入：清洗后的楼层原文（带句号索引便于原话校验）、现有角色/伏笔/地点索引表、MVU delta、当前激活的自定义表 Schema；
   - 输出：严格 JSON 增量操作（`observations_add`, `threads_upsert`, `peer_signals`, `world_updates`, `custom_table_ops`）；
   - 强约束：区分 `spoken / witnessed / inner_only`，禁止把内心独白写入他人的 `knownBy`；非 `present` 帧禁止修改当下现状表；原话引文须逐字取自原文。
3. **`Dialectic Reflector`（辩证反思者 · 周期触发，默认每 6 楼或高张力/MVU 突变触发）**：
   - **视角隔离输入**：针对本次活跃的 `Core` 与关键 `Recurring` 角色，仅输入**该角色 `knownBy` 可见**的近期事件、其当前关系边与公开台词，绝不喂入其他角色的内心独白或未在场剧情；
   - **克制推理约束**：显式允许输出 `{ "status": "no_new_anomaly" }`（无反常不硬造心结）；当存在真正言行矛盾或未解张力时，用客观、简短的陈述句更新 `surfaceAttitude / innerAttitude / openKnots`，严禁廉价抒情/网文腔；
   - 同时负责：角色生命周期检查（晋升/休眠建议、别名合并提案）与超预算早期观察的 `Epoch` 卷宗折叠。
4. **安全拒答与健壮性**：
   - 复用并升级 JSON 容错解析（剥离 `<think>`、Markdown 代码块、修复尾逗号）、Schema 消毒校验、指数退避重试与超时中止；
   - 识别空输出或常见安全拒答模板时，不写入任何脏数据，将该楼记为 `skipped_by_safety`，在前端给出温和标记及「换模型重试 / 手补一条观察」按钮。

### 5.5 三档读取模式与主模型注入编排

#### 公共静态前缀编排（`arc_ledger_static` — 周期冻结快照架构）
为在 150k～500k 主模型下最大化命中 Prompt Cache，采用 **周期冻结快照（Checkpointed Frozen Prefix）** 而非每轮重编：
- **冻结与刷新时机**：`arc_ledger_static` 仅在以下事件发生时重新编译并缓存快照 `{ text, checkpointFloor, tokenEstimate, generatedAt }`：① `Reflector` 周期完成（默认每 6～8 楼）；② 用户手动点击「立即刷新静态前缀」；③ 发生删楼截断/砍头重填；④ 用户修改预算档位、自定义表结构或 P0 锁定项。在两次刷新之间，**`arc_ledger_static` 保持字节级完全不变**。
- **分级预算档位**（可自由输入数字）：
  - `轻量`：`6,000 tokens`（适合小窗口或模式 3 瘦前缀）
  - `标准（默认）`：`18,000 tokens`（适配 150k～300k 主模型）
  - `深潜沙箱`：`45,000 tokens`（适配 300k～500k 超大型多 NPC 沙箱）
- **静态区内容与滑窗去重**：冻结编译时以 `checkpointFloor - recentWindow`（默认近窗 `12` 楼，可调）为去重边界，只把已出当时近窗的高保真长期脉络固化进静态前缀：**① 卷宗骨架（Epochs）→ ② 已出窗的高保真观察流 → ③ 活跃核心/常驻人物与有向关系网（含 `known_by` 边界提醒）→ ④ 长期未完伏笔与活跃情绪心结 → ⑤ 静态世界表（地点/势力/物品）与允许注入的自定义表（避开 MVU 已注入字段）**。
- **动态增量区（放在 `@D1 arc_ledger_dynamic` 的固定头部，不占查档条数配额）**：每轮易变的 **`scene_state`（当前时间/地点/在场人物/进行中的事）** 以及自 `checkpointFloor + 1` 至 `lastArchivedFloor` 新产生的增量观察与伏笔微调，不写进静态前缀，而是动态渲染到 `@D1` 头部，既保证主模型看到最新现场，又不击穿 18k～45k 静态区缓存。
- **Cache 透明提示**：在 UI 的注入预览页展示当前静态快照的冻结楼层、年龄（已稳定复用 N 轮），并提示预设中的动态时间宏或前置绿灯世界书可能影响缓存命中，允许用户调整静态块插入位置。

#### 模式 1：`pure_wide_prefix`（纯宽前缀）
- 发送前 **0 次额外 LLM 调用、0 秒等待**。
- 除周期冻结的静态宽前缀与 `@D1` 头部当下增量区外，由纯本地确定性规则将本轮最直接相关的活跃未完打断/高张力心结/命中触发词的习惯（严格受冷却与 `>=2` 证据门控，**回忆/伏笔简报上限最多 4 条**）放入 `@D1` 简报区，并附简短扮演克制指令（*“以下为幕后事实与情绪参考，请自然融入语气与细节，切勿一次罗列全部记忆”*）。

#### 模式 2：`hybrid_subagent`（默认：宽前缀 + 隔离副 API 子代理）
1. **复合隐式门控**（不以“是否问句/字数长短”判断是否查档）：
   - 当命中以下任意条件时触发隔离查档子代理（用户也可设为「每轮必查」或「仅手动触发」）：
     - 存在 `armed / open` 紧急伏笔或高强度未解情绪心结；
     - 存在 `archived` 早期观察或 `dormant` 休眠角色（长篇跨度），且当前输入/近两楼出现相关人名、别名、旧物、地点或情境母题词；
     - 最近一轮出现 MVU 关键数值突变；
     - 玩家输入为极短反常回复（如“嗯。”“随便”）且当前在场角色存在未解心结；
     - 用户点击了“强制深度查档”。
2. **统一 4 把只读查档工具**（在浏览器内存中执行，零网络延迟）：
   - `list_memory_index(scope?)`：列出卷宗目录、休眠角色列表、自定义表清单与关系网概览；
   - `search_ledger({ query, peerId?, category?, frame?, includeArchived?, limit? })`：按关键词/角色/分类检索完整观察流（含已归档观察）、伏笔、关系边与自定义表行；
   - `read_raw_floors({ startFloor, endFloor, cleaned?: true })`：按楼层区间调出原始聊天正文（默认经酒馆正则清洗，最多单次 6 楼、带字数上限保护，支持传 `cleaned: false` 核对原始未清洗文本）；
   - `inspect_entities_and_tables({ peerIds?, tableIds?, includeMvu?: true })`：读取指定角色（含休眠角色）完整档案、与他人有向关系边、指定自定义表及 MVU 当前镜像。
3. **子代理执行、视角护栏与安全熔断**：
   - 在完全隔离的副 API 对话窗口内运行最多 `3` 轮 Tool Calling（支持自定义超时、前端「跳过本轮查档」即时中止按钮）；
   - 若副 API 不支持 OpenAI `tools` 参数（返回 400/不支持错误或用户在设置中显式关闭 `tools`），自动无感回退为**单轮 JSON 目录挑选模式**；
   - **在场并集 + 显式视角护栏（`known_by` 校验策略）** *(设计默认项)*：
     - 本轮活跃角色集 = `scene_state.presentPeers` ∪ 对尚未归档的最新玩家消息 `ctx.chat[N-1]` 做本地人名/别名扫描命中的角色（覆盖 1 轮归档滞后下的场景切换/新登场角色） ∪ `user`；
     - 子代理输出必须附带所引用的 `sourceObsIds` / `sourceThreadIds`，本地校验器**直接从本地账本回填权威 `knownBy`**（不信任副模型自报的知情名单），并对引文做原文存在性核验；
     - **保留不对称秘密以维持戏剧反讽**：只要条目被至少一名本轮活跃角色知晓即予保留（仅丢弃完全无关的场外秘密）；若该条目并非在场全员知晓，在其后**内联附加显式视角禁令**（如 `⚠️ 仅[user, 苏清寒]知晓，[林掌柜]不知情，禁止提前获知或读心`）；
     - 简报区硬限**最多 5 条**防主模型背书（内联视角禁令与 `@D1` 头部当下增量区不占用这 5 条配额），并在前端「查档轨迹」页签完整记录本次调用的工具、参数、翻阅楼层与耗时。

#### 模式 3：`native_main_tools`（高级可选：主模型原生工具）
- 启用时先检查 `ctx.isToolCallingSupported()`：
  - **支持**：通过 `ctx.registerFunctionTool` 注册上述同一套 4 把只读工具（带清晰的参数 JSON Schema 与只读说明，执行时同步记录至「查档轨迹」面板）；静态前缀可按设置保持标准档或自动切至精简档，发送前不再触发副 API 查档；
  - **不支持**：自动回退到用户指定的兜底模式（默认 `hybrid_subagent`），在 UI 显示原因（例如当前 API/酒馆设置未启用 Function Calling）。
- 切换离模式 3 或卸载扩展时，统一调用 `ctx.unregisterFunctionTool` 清理，不留残留工具。

### 5.6 异构模型路由：2 个可开关可选增强槽（默认关闭）
在不增加基础上手门槛（仅配 1 个副 API 即可完整运行）的前提下，提供两个独立可开关、支持自定义反代 BaseURL 的增强模型槽：

1. **可选增强槽 A — 决策路由模型（`Decision Model`，支持 Google Decisions API `gemini-decision-1` 与自定义端点）**
   - **定位**：利用单次 ~200ms 并发评判数百个 `bool / choice / score` 问题的特性，接管 4 处高价值判断节点：
     1. **语义隐式门控**：判断玩家新消息（哪怕是“你伞歪了”“嗯。”）是否暗含旧事/冷战/切镜信号、是否触发深度查档；
     2. **并发候选打分**：单次请求并发给所有活跃/休眠伏笔、心结、共享习惯、休眠 NPC 与卷宗打共鸣分（`0～3`），精准唤醒；
     3. **写入防投毒质检**：对 `Observer` / `Reflector` 产出的草稿校验 `frame` 现实域、各在场角色的 `known_by` 真实可见性，并拦截过度脑补/网文腔/审查拒答；
     4. **归档候选语义精排**：对 `search_ledger` 捞出的归档候选做上下文相关的语义 Rerank。
   - **配额与节奏适配**：日常逐轮 RP 节奏通常间隔 2 分钟以上，`50k TPM` 免费配额足够喂入较完整上下文（约 `4k～15k tokens`）；仅在**长聊天批量补档（Backfill）**高频连发时启用自适应限速与 `429` 退避重试。
2. **可选增强槽 B — 外部向量召回槽（`Embedding Model`，支持 `gemini-embedding-001` 768 维 / OpenAI 兼容 `/embeddings`）**
   - **定位**：仅作为统一只读工具 `search_ledger` 下层的**混合初筛加速器**，补齐 2000～5000+ 楼无关键词模糊比喻盲搜短板。
   - **三阶漏斗**：开启时对归档观察与卷宗计算轻量 768 维向量（批量补档带限速退避），查询时走 `向量初筛 Top-30 →（若开启决策模型）200ms 语义精排 Top-8 → RLM 子代理/主模型按需翻原始楼层核验`；关闭时零向量计算与零向量存储。
3. **显式可见报错策略（绝不静默吞错）**：
   - 任一增强槽触发 401/403/429、CORS 拦截、超时或安全审查拒答时，**必须第一时间在插件顶部状态条与「查档轨迹/错误日志」弹出清晰报错详情**（HTTP 状态码、原因分类、原始错误体摘要、一键复制诊断信息），方便直接排查修复；
   - 默认勾选「出错时弹警告但允许回退继续本轮发送」（不中断兴头上的对话），同时提供「调试严格模式：增强槽报错时暂停发送等待排查」开关。

### 5.7 前端可视化工作台
保留纯原生 HTML/CSS/ESM 实现（零构建步骤即可直接放入酒馆 `scripts/extensions/third-party/st-arc-ledger` 运行，免编译门槛），提供 6 个主视图：
1. **总览与配置**：开关、读取模式切换（1/2/3）、前缀预算档位、**模型槽配置区（必填副 API [直连/Connection Profile/拉取 `/models`/测试连接/写入与查档分设] + 可选增强槽 A 决策模型 + 可选增强槽 B Embedding，均带独立开关、自定义 BaseURL、测试按钮与严格报错开关）**、酒馆正则兜底开关、水位线状态与补档/砍头重填快捷区、5 项宿主自检面板。
2. **观察与卷宗**：按楼层/分类/`frame`/知情者筛选观察流，展示 `verified` 原话徽章与双轨 `fact / claims`，支持新增、编辑、置顶、P0 锁定、按楼层触发「从本楼砍头重填」，以及 `Epoch` 卷宗查看/撤销折叠。
3. **人物与关系网**：按 `Core / Recurring / Transient / Dormant` 分组展示角色卡，支持手动调级、一键合并别名、查看每个角色的认知视界（`known_by`）；独立子视图展示 **`User ↔ NPC` 与 `NPC ↔ NPC` 有向关系边**（表面/真实态度、未解心结、隐瞒秘密、共享习惯）并支持直接手改锁死。
4. **伏笔与心结**：状态机看板（`open / armed / dormant / resolved / dropped`），支持手动添加伏笔、调整状态与触发线索。
5. **世界与自定义表**：内置沙箱表（当前场景/地点/势力/物品）+ MVU 只读镜像（含近期 delta）+ **自定义表区（AI 读卡生成向导 + 自由增删表/列 + 行编辑锁死 + 模板导出/导入）**。
6. **查档轨迹与注入预览**：每次发送的真实子代理/原生工具/决策模型/向量初筛调用轨迹、**显式错误诊断日志**，以及实际注入到主模型的 `arc_ledger_static`（含冻结楼层与缓存复用轮数）与 `arc_ledger_dynamic` 完整文本与实时 token 估算。

---

## 6. 与现有 `d:\str\st-arc-ledger` M0 代码的复用边界

当前 `d:\str\st-arc-ledger` 中已有通过 31 项结构/压力测试的 `v0.5.3` M0 代码，升级时按以下边界处理：
- **直接复用并升级**：
  - `src/mvu-bridge.js`（多源 MVU 探测、JSONPath 验证、delta 计算）；
  - `src/llm-agents.js` 中的底层通信、JSON 容错解析、重试/退避/超时取消与 `ConnectionManagerRequestService` 适配；
  - `src/message-key.js` 中的无后顾断言中英文分句器、原话逐字核验器与文本指纹函数；
  - `src/local-search.js` 中的 CJK bigram + ASCII 分词器与 token 估算器。
- **重构与新增模块**：
  - 新增 `src/regex-cleaner.js`（酒馆 `getRegexedString` 适配 + 薄兜底清洗）；
  - 新增 `src/storage-adapter.js`（`IndexedDB` + 酒馆 `/api/files/upload` ASCII 跨端同步 + Branch 写时复制 + 导入导出校验）；
  - 新增 `src/ledger-store.js`（取代旧的 `fold-engine.js` 复杂平行分支折叠，改为水位线 + 砍头重填 + P0 覆盖层 + 完整多 NPC 生命周期与有向关系网 + 自定义表数据引擎）；
  - 新增 `src/schema-bootstrap.js`（AI 读卡+世界书+MVU+用户需求生成自定义表 Schema）；
  - 新增 `src/read-tools.js`（4 把统一只读查档工具核心，含 `read_raw_floors` 清洗/原文双模式）；
  - 新增 `src/subagent-runner.js`（模式 2 隔离副 API Tool Calling 循环 + 单轮 JSON 自动降级 + 轨迹记录）；
  - 新增 `src/native-tools-bridge.js`（模式 3 酒馆原生 `registerFunctionTool` 适配器）；
  - 新增 `src/decision-router.js`（可选增强槽 A：Google `gemini-decision-1` 与自定义决策端点适配、并发门控/唤醒打分/写入质检/精排、显式报错与回退）；
  - 新增 `src/embedding-recall.js`（可选增强槽 B：`gemini-embedding-001` / OpenAI `/embeddings` 混合初筛插件、补档限速队列与向量存储）；
  - 重构 `src/compiler.js`（周期冻结快照静态前缀、三档预算分配、滑窗去重、`@D1` 增量区与简报区防背书渲染）与 `index.js` / `style.css`（6 页签可视化工作台）。

---

## 7. 验证与验收策略

区分**确定性结构验证**与**真实模型/宿主验证**（不以 Mock 测试冒充真实语义效果）：
1. **自动化单元测试与对抗测试（Node.js）**：覆盖水位线滞后 1 楼、删楼自动截断、旧楼改动标黄防误杀、砍头重填保留 P0 锁、Branch 写时复制、`known_by` 严格视界隔离、NPC 自动晋升/休眠/别名合并、自定义表 CRUD 与砍头回滚、安全拒答隔离、工具循环超时/跳过与单轮 JSON 降级、`/api/files/upload` ASCII 文件名校验。
2. **真实副 API 盲测评估（`tests/run-live-eval.mjs`）**：接真实副 API 跑多 NPC 长篇与沙箱测试集，实测四项硬指标——原话与事件召回率、未在场视角防穿帮率、克制心智推理质量（是否过度脑补或带网文腔）、自定义表填表准确率与真实延迟/token 消耗。
3. **本地真实 SillyTavern 宿主端到端验证**：直接装入用户本地酒馆 `scripts/extensions/third-party/st-arc-ledger`，在真实浏览器里核验正则清洗、`/api/files/upload` 读写、刷卡不写入、砍头重填、读卡建表、MVU 卡镜像、以及三种读取模式切换（含模式 3 的 `registerFunctionTool` 真实行为）。

---

## 8. 明确留给实施者的工程细节（Builder's Call）
以下细节无需再向用户反复确认，由实施阶段按最佳工程实践落地：
- `IndexedDB` 具体 Schema 版本迁移键名与防抖写入间隔毫秒数；
- `Observer` 批量补档时的单批楼层数默认值（建议 3～5 楼）与并发限流实现；
- `registerFunctionTool` 中 `stealth` 参数的最终取值（实施前直接查阅当前酒馆 `ToolManager` 实现确认只读工具返回结果后能继续驱动主模型生成正文）；
- 现有 `demo.html` 独立沙盒同步升级为支持模拟新工作台与三种读取模式的预览页；
- 具体 CSS 布局样式与响应式断点细节。
