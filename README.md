# 弧光账本 · ArcLedger (`v0.5.2-demo`)

面向 SillyTavern（酒馆）的全自动融合记忆原生扩展原型与分级压力测试工程。

## 1. 目录结构

- `manifest.json` / `index.js` / `style.css`：可直接导入 SillyTavern 的原生第三方扩展入口与 6 页签前端可视化工作台（含宿主 5 项底层能力真机自检器）。
- `src/`：零外部依赖同构核心引擎
  - `message-key.js`：`branchUid + contentHash` 防撞双键、15% 编辑距离容差门控、`[M0.S1]` 句标号逐字原话切取与打假器
  - `fold-engine.js`：操作日志（OpLog）沿可见路径实时派生折叠引擎、统一 `Thread`（伏笔/未完之事/情绪心结）、证据裁决更正与 `uncertain` 隔离、自动常驻与垃圾回收
  - `compiler.js`：双槽位（`arc_static` + `@D1 arc_dynamic`）编译器、按优先级截断的 Token 预算分配器、`known_by` 防开天眼约束、习惯二次证据与冷却门控
  - `mvu-bridge.js`：MVU (`stat_data`) 多路无侵入只读探测、路径校验、毫秒同步与数值差值（Delta）提取
  - `llm-agents.js`：双主通道（独立 OpenAI 兼容直连 `fetch` + 酒馆 `ConnectionManagerRequestService`）、`<think>` 容错 JSON 解析器、开局延迟引导 / 并行归档员 / 阻塞检索员 / 记忆探针评估器
  - `maintenance.js`：每 20 楼后台无感维护（相邻重叠去重、晚绑定角色别名归一、生成宏观 `Epoch` 卷宗、支持整批撤销）
- `demo.html`：免启动酒馆的独立可视化交互沙盒（通过任意本地静态服务器打开即可直观测试切 Swipe、删中间楼层实时折叠与前端查表手改）。
- `tests/run-stress-tests.mjs`：L1～L4 四级压力与混沌容错自动化验证套件。

## 2. 如何直接导入酒馆测试

1. 将整个 `st-arc-ledger` 文件夹复制到你的酒馆目录：
   `SillyTavern/public/scripts/extensions/third-party/st-arc-ledger/`
   （或推送到 Git 仓库后，在酒馆顶部 `扩展 -> 安装扩展` 粘贴仓库链接导入）。
2. 刷新酒馆网页，顶部栏与输入框旁「魔法棒」菜单内会出现 **「📖 弧光账本」** 入口。
3. 打开面板切到 **「⚙️ 副API · 备份 · 真机自检」**：
   - 点击 **「▶️ 运行真机环境自检」** 可一键验证规格书第六章列出的 5 项宿主技术点；
   - 填入独立副 API（URL + Key + 模型）或选择酒馆连接预设保存，即可全自动运行。

## 3. 运行 L1～L4 分级压力测试

```powershell
# 运行确定性全量 L1 ~ L4 压测（默认毫秒级跑完 21 项断言）
node d:\str\st-arc-ledger\tests\run-stress-tests.mjs

# 可选：挂载真实副 API 跑跨 300 楼潜台词记忆探针实测
$env:ARC_API_URL="https://你的副API地址/v1"
$env:ARC_API_KEY="sk-..."
$env:ARC_MODEL="你的模型名"
node d:\str\st-arc-ledger\tests\run-stress-tests.mjs
```
