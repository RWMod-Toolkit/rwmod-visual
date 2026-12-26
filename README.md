# @rwmod/visual

[RWMod Toolkit](https://github.com/RWMod-Toolkit/rwmod-toolkit) 的本地视觉扩展。模组作者和 Agent 可以预览完整单位、挂点、动画、贴花与特效，也可以逐帧绘制像素部件，在写入 INI 前检查装配。草稿独立保存，对模组源码和素材的修改交给工具包的 ChangePlan 预检和 `change apply` 写入。

## 先看一个单位

在已安装 Node.js 的工具包根目录运行以下示例。若工具包未内置视觉扩展，从[发布页](https://github.com/RWMod-Toolkit/rwmod-visual/releases)取得兼容的运行包，核验 SHA-256 后解压，将 `RWMOD_VISUAL_HOME` 指向含 `dist/worker.js` 的 `rwmod-visual` 目录。

```powershell
$project = ".\examples\tutorial-foundations"
node .\rwmod.mjs project visual capabilities --json
node .\rwmod.mjs project visual unit --project $project --path units/agent_tutorial_host.ini --output .rwmod/preview/unit.png --json
node .\rwmod.mjs project visual serve --project $project --json
```

用浏览器打开 `serve` 返回的本地地址。替换为自己的项目时，同时替换 `--path`，路径相对于项目配置的 `modRoot`。

| 想检查什么 | 对应入口 |
| --- | --- |
| 单位某一帧的装配、队伍色和挂点 | `unit`，并与独立素材对照 |
| 逐帧动作、移动和特效分镜 | `animate`、`motion-review` |
| 特效何时出现，后续又生成哪些效果 | `effect-preview`、`effect-trace` |
| 先绘制部件再试装 | `pixel-board` 的 `preview` 和 `assembly`，满意后 `export-parts` |
| 在游戏中是否真的触发 | 用[模拟器](https://github.com/RWMod-Toolkit/rwmod-simulator)验证实际条件和时刻，已有引擎截图可用 `frame-compare` 对照 |

功能以当前安装版本的 `capabilities` 为准。项目代码见 [LICENSE](LICENSE)，参考资料和第三方依赖见 [NOTICE](NOTICE)。

## Agent 像素画板

打开“贴图工作台 → 像素画板”，或调用 `visual_pixel_board` / `rwmod project visual pixel-board`。三端共享项目的 `.rwmod/pixel-boards/boards.sqlite` 草稿。需支持 `node:sqlite` 的 Node 运行环境。支持新建透明画板、导入静态 PNG、取色、像素笔、几何图形、填充、镜像复制、调色板字符图和撤销重做。画布宽高自定，单边上限 16384，所有层和帧合计不超过 16777216 像素，保留最近 32 步。

支持独立图层、可见性与不透明度、层排序、逐帧复制与播放、图集拆分和导出。`layer` 和 `frame` 从 0 起。`view=layer` 查看独立原层，`sheet=true` 输出图集。按层设置锚点，支持整数平移、最近邻旋转和扩边，默认阻止裁掉可见内容。MCP 查询局部时同时提供当前帧合成整图。已有单层历史首次打开时会在 SQLite 事务中校验迁移。

`list` 查草稿，`create` 用名称和宽高或项目内 PNG 路径创建。`read` 通过 `region`、`blockSize`、`zoom` 检查局部像素、非空块和最近邻预览。`draw` 提交整批 `operations`，与 `undo`、`redo` 一样需附上一次回执的 `expectedRevision`。`export` 生成原尺寸 PNG 候选。指令字段见 `rwmod project visual pixel-board --schema` 和主工具包的 `rwmod-visual/references/pixel-board.md`。

`preview` 支持 `sheet=true`，可在不改变历史的情况下预览整套帧。`layerCoverage` 按层报告可见、隐藏和被上层完全遮挡的像素数。工作台画布下方也会显示当前层统计。

### 局部差异、分件模板与并排试画

展开画板的差异面板，可选填 `x,y,宽,高`，对照上一步，或从同一份草稿并排试画 2 至 6 个方案。`preview` 传 `variants:[{label,operations,palette?},…]`，加 `diff:true` 返回每项的新增、移除、改色统计与三联图。装配对照首行原稿，此后每行一个方案。选中后才作为一次绘制保存。底层被遮挡时可切换单层检查。

`action:"template"` 配合画板 `name` 和模板名 `template`，可保存整板或指定 `layer` 的所有帧。在项目中用 `create` 加 `template` 独立克隆，或用 `{op:"insertTemplate",template,dx,dy}` 插入已有画板。单帧模板可以铺到所有帧，多帧模板需匹配目标帧数。

### 无 INI 装配与分件交付

在「像素画板 → 联动装配」选择「临时分件」，添加本体和需要的旋转、装饰部件。可在不同画板间切换并查看装配。批量导出时同时得到分件 PNG、视觉 INI 草稿和计划输入。正式项目文件仍由工具包的 ChangePlan 写入。

`visual_pixel_board` 的 `read`、`preview`、`draw` 以及 `export-parts` 共用 `assembly`。例如 `{"parts":[{"board":"外壳","role":"body","target":"art/body.png"},{"board":"上层","role":"turret","x":0,"y":3,"anchor":{"x":7,"y":20}}],"angles":[0,45,90]}`。只导图时省略各项的 `role`。导出用各画板当前版本，支持逐项 `expectedRevision`。`parts` 返回原尺寸、帧数、图集尺寸和哈希。`planInput` 可追加单位编辑操作后交给 `visual_create_plan`，`ini` 供编辑使用。导出过程不依赖某个预览角度，也不更改原稿。若非透明像素超出画幅，`clipped` 给出素材引用，此时 `complete` 为假。字节不变的素材仍导出 PNG，`changed` 为假，计划中不重复覆盖。

### 联动装配与洋葱皮

在「像素画板 → 联动装配」填入项目内单位路径，每行用 `图片引用=画板名` 绑定分件，设置炮台偏转角度。也可从 `.rwmod/pixel-boards/assembly.json` 读取 `{"unit":"unit.ini","bindings":{"body.png":"本体","turret.png":"旋转台"},"angles":[0,45,90]}`。试画和绘制时，视觉扩展将画板合成像素直接交给单位渲染器，保持原有帧格、缩放与挂点。配置中的车体帧数应与画板一致。未绑定图片仍从磁盘加载。

`onion=true` 用青、橙、紫标注前帧、后帧和重叠变化区域。只在单帧编辑视图显示，原色取样和导出不受影响。`compact=true` 可缩短连续试画的文字回执。

### 色板与试画

在画板中用「加入当前色」预设颜色，或在参考图库收集多张图片后点击「合并取色」。色板最多 256 个色键，保留精确 RGBA，跳过全透明像素。默认提示色板外的用色，也标出少量突出的高对比色。点击提示可定位到对应帧、图层和像素。严格模式限制新画笔颜色，自由模式关闭提醒。

设置 2 至 64 个聚类代表色后，界面分色系呈现，组内由暗到亮。单击颜色取色，点击「加入本组」仅加入该色系。Agent 用 `clusters` 指定代表色数量，用 `colorGroups` 选取 `groups` 返回的色系 ID。

Agent 在建画板前可用 `sample` 和 `referenceImages` 只读取色，按 `offset` 和 `limit` 翻页查找来源、可见像素占比及首个坐标。Agent 可在 `create` 或 `palette` 时提交 `palette` 和 `referenceImages`。`preview` 试画返回视觉结果但不会改动历史。正式 `draw` 可用 `savePalette:true` 同时加色。`swatches` 是持久色板，`paletteAudit` 记录检查结果，`palette` 回执仅对应当前字符图。接口示例见主工具包 `rwmod-visual/references/pixel-board.md`。

## 贴图工作台

在本地 GUI 中打开“贴图工作台”，读取项目内 PNG 或导入本地原稿。候选从同一原稿分别生成，按实际像素、最近邻放大或黑白底预览。可直接选原稿、下载候选，或将选中的候选送入现有替换计划审核。导入与候选写入 `.rwmod/visual-reviews/<id>/`，附带字节数和 SHA-256；正式写入仍由 ChangePlan 管理。

可选环境变量 `RWMOD_ART_REFERENCES` 指向只读单位或图片根目录，`RWMOD_PIXELFIXER` 指向已安装的 [pixel-art-fixer](https://github.com/Retro-Diffusion/pixel-art-fixer) Rust 可执行文件。路径均为绝对路径。也可在视觉扩展安装目录的 `.local/art.json` 中用同名 JSON 键配置，进程环境优先。只在受信任的安装目录配置，不从模组读取程序路径。程序不自动联网，不随项目分发本地资料或第三方二进制。缺少后端不影响透明统计、透明清理、参考图和原版帧对照。

| 操作 | 输入和用途 |
|---|---|
| `references` | `source=project` 或 `library`，可按 `kind=unit/image`、名称或相对路径搜索，`offset`、`limit` 分页。`inspect`、`unit` 和 `motion-review` 可用同一来源。 |
| `import-png` | 将原始 PNG 导入只读候选区。CLI 使用 `project visual import-png --file <图片> --project <项目>`，MCP 使用 `visual_import_png` 并提交 `projectId`、Base64 字段 `png` 和可选原名 `fileName`。 |
| `inspect` | `alpha=true` 返回透明、隐藏颜色、半透明、不透明像素与可见包围盒。`includeImage=true` 另含预览。 |
| `alpha-clean` | 只将完全透明的像素颜色清零，不裁边、不抠图。没有隐藏颜色时不生成文件。重编码可能改变附属数据，保留原件。 |
| `pixel-repair` | `grid={kind:"detect",mode:"full"}`、快速模式 fast 或显式给出 `{kind:"target",width,height}`。整张多帧图请先拆分。自动检测可能改变比例并损失软边，结果仅作候选。 |
| `frame-compare` | `path` 为原版实测 PNG，`preview` 为视觉扩展 PNG。异尺寸时按中心补边，在黑底上比较非黑区域交并比、差异像素数及并集内 RGB 平均绝对误差。GUI 可导入两列多帧 PNG，按文件名自然排序后逐帧切换。 |

导入、PNG 透明统计与帧对照拒绝 APNG 和高位深图，避免只读到首帧或丢失精度。清理与网格修复支持非隔行、静态 RGBA8 PNG。像素重建输入短边至少 16 像素，总计不超过 400 万像素。透明清理独立于重建。不要将法线、数据贴图或有意扩色的透明边缘当作普通贴图清理。已知的多帧引用由主项目索引检查，未登记帧格的导入素材需自行分帧。原版对照仅用于比较，复杂运动判定请以同时间、视角和缩放的引擎实测帧为准。

### 按图片特征查参考

在“贴图工作台 → 参考图库”选择“图片”。可按整图宽高、帧数、透明类型、主色和引用单位组合筛选。结果保留相对路径，点击可看原图、引用实例及许可记录。检索复用工具包当前项目索引，按需读取候选图片，不修改素材或下载外部文件。

Agent 可向 `references` 传入以下参数。省略筛选条件、`details` 和 `thumbnail` 时仍返回原来的轻量列表。

```json
{"source":"project","kind":"image","width":48,"height":32,"frames":3,"unit":"scout","transparency":"binary","dominantColor":"#506070","thumbnail":true,"limit":5}
```

- `details:true` 查询来源、内容 SHA-256、透明边距、队伍色候选像素数、帧数与最多五个引用实例。`unit` 精确匹配单位名或相对路径，忽略大小写。帧数采用有效引用的帧表，另报容器帧数。未引用时按图片容器计数。
- 按帧数筛选时，引用实例仅列出符合帧数的用法。按路径调用 `inspect` 或向画板传入 `referenceImages` 时，可将检索或取色结果的 `contentHash` 填入相应图片的 `expectedHash`。文件已变化时重新检索，避免把旧许可与新图混用。参考图库的预览、合并取色与“加入本组”会自动核对。
- `transparency` 支持 `opaque`、`binary`、`partial` 和 `empty`，分别表示不透明、同时有全透明与不透明像素、含半透明像素、完全透明。主色取可见像素最常用的 RGB，同票取数值最小者。超过 65536 色时返回未计算并提示。`thumbnail:true` 另附最长边不超过 96 像素的最近邻缩略图。动画容器的颜色、透明度及缩略图仅观察首帧。
- 在素材根目录的 `.rwmod/art-licenses.json` 可按相对路径记录授权，例如 `{"parts/scout.png":{"sha256":"填写该文件的 SHA-256","license":"许可证名称","source":"授权记录出处","attribution":"署名要求"}}`。仅返回与实际文件哈希一致的记录，缺失或过期时 `license` 为 `null`，授权需另核实。引用取色、导入画板、模板复用和导出回执保留来源记录。PNG 本身不嵌入许可文件。

## 目录

- `src/pixels.ts`：RGBA 像素、分割、提取、队伍色和变换。
- `src/animation.ts`、`src/renderer.ts`：动画文档解析、关键帧插值和视觉图层渲染。
- `src/effects.ts`：Effect INI 解析、原文/未知字段保留、固定 `1/60s` 生命周期和生成链模拟。
- `src/effect-editor.ts`：Effect 源码双向同步，输出 `setProperty/removeProperty` 操作。
- `src/unit.ts`：消费主工具包的有效配置和素材引用，加载单位图层、Effect 引用和官方素材回退。
- `src/worker.ts`：`visual/1.0` JSONL worker 和统一操作分发。
- `src/server.ts`：本地 HTTP/GraphQL/WebSocket 服务、项目扫描、GUI 活动流和截图收件箱。
- `ui/`：实际 GUI；效果页会从扫描结果列出 `.ini/.template`，选择后加载完整 Effect 目录。

## 从源码运行

在视觉扩展仓库根目录准备 Node.js 22.13 或更新的 22.x 版本，以直接使用 [`node:sqlite`](https://nodejs.org/api/sqlite.html)。下列命令以独立检出为例。

```powershell
npm install
npm run typecheck
npm test
npm run build
```

GUI 回归使用已安装的 Playwright 模块和本机 Edge，不安装浏览器，也不接管用户浏览器窗口：

```powershell
npm run build
# 项目可直接解析 playwright 时无需设置；否则指向已有模块的 index.mjs。
$env:RWMOD_PLAYWRIGHT_MODULE = '<已有 playwright 模块的绝对路径>/index.mjs'
node scripts/gui-editor-smoke.mjs
```

脚本检查 Effect 撤销/重做、跨文件历史、异步输入/选区/撤销、取消 Agent 镜像、raw 重命名、XSS、脏状态和默认隐藏单位图像的像素结果，并在 `output/playwright/` 输出桌面/移动窄栏分段截图。测试夹具只创建在此目录内并在结束时清除，原项目 INI 不被改写。

worker 握手示例：

```text
node dist/worker.js
{"protocolVersion":"visual/1.0","requestId":"1","type":"handshake","payload":{}}
```

在 PowerShell 中启动独立 GUI 服务。

```powershell
$env:RWMOD_VISUAL_PROJECT = "<项目根目录>"
$env:RWMOD_VISUAL_WATCH = "1"
node .\dist\server.js
```

服务只绑定 `127.0.0.1`，启动后访问输出的 `url`。使用 `rwmod project visual serve --project <项目>` 启动时自动连接主工具包核心，单位预览使用相同 ProjectIndex，审核调用核心预检。独立扩展缺少核心时可只读预览，计划审核需要主端。GUI 项目扫描会同时列出图片素材和配置文件；“效果编辑”页的“单位 INI”选择器使用同一份扫描结果。

## 单位贴花和动画预览

在单位时间轴勾选“隐藏贴花”，或输入不含 `decal_` 前缀的名称，多个名称用逗号分隔。CLI 和 MCP 的过滤只影响本次预览。全部隐藏用 `--hide-decals` 或 `hiddenDecals: true`，按名称隐藏用可重复的 `--hide-decal` 或 `hiddenDecals: ["士气显示","等级框"]`。适用于 unit、render 及 motion-review 的动画和移动采样，animate 只返回文档和姿态。

```text
rwmod project visual unit --project <项目> --path <单位.ini> --hide-decals --output .rwmod/body.png
rwmod project visual motion-review --project <项目> --path <单位.ini> --kind animation --hide-decal 士气显示 --hide-decal 等级框
```

贴花按帧裁切后计算 imageScale 与每轴倍率的乘积。支持宏展开后的数字和常量四则运算。依赖运行时生命、护盾、资源的表达式无法静态确定，未知可见条件保留图层并给出提示，未知缩放因子按 1 预览。完整故事板将画面适配到格子，动态缩放使用共同镜头。旧式 speed 为每帧逻辑 Tick 数，playbackRate 单独控制播放倍率。graphics 内联待机、移动和攻击可分别用 idle、moving 和 attack 采样。

## Effect 预览

`effect-preview`、`unit` 和 GUI 默认使用 `duration: "auto"`，按根 Effect、延迟、生命周期和生成/死亡/尾迹链的最终终点生成自然时间轴。显式传入秒数仍可覆盖时长；若截断自然终点，结果会包含 `RWMOD_VISUAL_EFFECT_DURATION_TRUNCATED` 诊断和 `naturalDuration`。

Effect 的 `life`、`delayedStartTimer` 和 `trailEffectRate` 支持原版 tick 及 `s/ms` 语法。LogicBoolean 保留原文并标记为动态未知，不在静态预览中猜测运行时结果。`frameIndexRandom` 和 `animateFrameStartRandomAdd` 使用 seed 做实例级确定性采样。

效果属性下的“原文条目 · 重复键 / 未知字段”支持逐项改值、改名、删除和追加字段，使用与 Agent 相同的 occurrence。主键及其别名共同编号，原始拼写、其它重复项和尾注释保留。普通属性面板会标明当前有效条目编号；同字段同时在两个面板修改时提示冲突，不自动覆盖输入。时间项同时显示 tick/秒，动态或无效表达式不换算。

## 共享草稿与事务

文件 Effect 编辑经本地服务共享，CLI 自动启动的后台服务不会打开浏览器，也不会阻止 CLI 退出。GUI 的预览、确认和 Agent 的 `effect-edit` 使用同一份源码与 revision；纯 source、无文件上下文的 worker 计算仍是无状态操作。

```text
rwmod project visual effect-edit --project <项目> --path unit.ini --action read --json
rwmod project visual effect-edit --project <项目> --path unit.ini --operations '[{"op":"set","name":"spark","key":"life","value":120}]' --json
rwmod project visual effect-edit --project <项目> --action commit --session-id <id> --expected-revision <revision> --preview-id <previewId> --json
```

实际 shell 中应将编辑 JSON 作为单个带引号的参数传递。默认带编辑内容是 `preview`，否则是 `read`。预览返回 `previewId`、`confirmation`、候选 `updatedSource` 和操作差异，但不改变共享草稿。`--operations` 也可接收返回的 `confirmation` 对象本身；确认需要正确的 sessionId/revision/previewId，可省略已经绑定的文件路径。

`undo/redo/reload/close` 也通过 `--action` 操作共享状态。`reload` 和 `close` 会丢弃共享修改，但不会写磁盘。重试应保留 requestId、previewId 和原 revision；旧预览不会被重新绑定到新版本。回执在当前会话内有效，关闭或重启服务后需重新读取。网络取消表示结果可能尚未确认，不能据此推断服务端没有执行。

GUI 未确认候选、未预览输入与已确认共享草稿分别标记；共享更新不会覆盖正在输入的原文。冲突后可载入共享版本，或基于最新草稿重新预览提交过的修改，检查差异后再确认。在计划审核页汇总当前项目各文件已确认的 Effect、动画局部操作和附件，核心预检返回实际文件差异及诊断。审核通过后导出完整 ChangePlan，草稿修订、磁盘基线或项目变化需要重新审核。素材附件按内容哈希复用。正式写入仍由 ChangePlan 与 `change apply` 完成。

## 共同契约

`src/operations.ts` 是操作映射和输入 schema 的统一来源，Effect 字段来自 `src/effect-fields.ts`。CLI `--schema/--fields`、`capabilities`、GraphQL `visualCapabilities` 和 MCP `visual_capabilities` 返回同一 `contractHash` 与定义。MCP 使用 SDK 原生 JSON Schema 校验，不另维护 Effect 字段列表。

MCP 的 `createRwmodMcpServer` 现在异步发现视觉契约，直接调用该工厂时应使用 `await`；stdio 工厂已支持 Promise。视觉扩展缺失不会阻断非视觉工具。

## 接口与安全边界

- CLI：`rwmod project visual effect-preview|effect-edit`。
- MCP/GraphQL：复用同一 worker 输入和结果信封。
- worker 返回 `updatedSource` 与 ChangePlan 操作，不提供绕过计划的写回接口。
- Windows GUI 截图优先由服务端读取真实窗口客户区并抓取桌面像素，agent 请求不会调整用户浏览器视口；`/window-metrics` 可只读查询当前窗口客户区。非 Windows 才回退到浏览器容器截图。
- 用户 GUI 应使用普通浏览器窗口打开服务 URL；不要让 Playwright/CLI 接管该窗口或调用 `resize`，agent 的观察通道使用 Windows 原生截图，截图按顺序追加到收件箱。

## CodeGraph

维护视觉扩展源码时可使用通用 CodeGraph 建立本地 `.codegraph` 索引。只使用预览或绘图功能时可跳过此节。已有索引请运行 `codegraph sync`。首次初始化使用以下命令。

```text
codegraph init .
codegraph status .
codegraph query captureGuiSnapshot --path .
codegraph node startVisualServer --path .
```

CodeGraph 用于源码结构和调用关系查询，不替代 Effect 运行时模拟或素材像素核验。
