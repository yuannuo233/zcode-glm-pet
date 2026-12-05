# GLM 桌宠 · ZCode 插件

一只住在 ZCode 侧栏里的 Q 版狐耳少女。她跟着你的会话状态切换动作和表情：待机时轻轻
摇晃、干活时进入状态、会话需要你确认时挥手提醒、闲置久了会戴上眼罩蜷起来睡觉，完成
一轮任务还会开心地跳一下。

仓库本身就是一个 **ZCode 插件市场目录**：`glm-pet/` 是插件本体，直接把这个仓库目录
添加为本地市场即可安装。

> [English summary](#english) 在文末。

## 功能

- **左上角「新建任务」旁的状态栏**：通过插件槽位 `nav.primary` 注册，入口本身直接显示
  「🦊 待命中 / 干活中 · 52 tok/s / 等你确认 / 睡着了 😴」，点它打开桌宠面板；
  悬停有完整状态说明，干活时角标显示实时生成速度（tok/s），等你确认时亮小圆点。
- **输入框旁状态芯片**：通过 `composer.status` 注册，显示「🦊 待命中 / 干活中 ·
  52 tok/s / 等你确认 / 睡着了 😴」，每个会话独立一条。
- **面板动画**：16 段 VP9 透明动画——待机 / 挥手 / 开心 / 生气 / 入睡 / 起床，
  **走路 / 奔跑 / 转身**，以及 5 个 GLM 社区梗表情：**发鸡蛋（赛博鸡蛋）/ 举 Z 牌 /
  战术后仰（开源之光）/ 犯困打盹（Zzz）/ 雷霆思考（想了十分钟😡😡😡）**（Xing-Video2.1 生成 + 绿幕抠像 + 头部锁定
  稳定化）。表情从站立起、回站立收，跟待机无缝衔接。所有片段对齐到同一锚点，
  **机位固定，角色不会左右漂移**。
- **自己会散步**：空闲时小狐狸会在面板里左右走动，换方向前先原地转身（朝左的转身
  片段 + 镜像播放）；干活时更爱跑。做表情 / 睡觉时立刻停下、原地表演，位置纹丝不动。
- **状态感知**：不读任何对话内容。未授权时只用无需授权的生成事件（速度、token 数）、
  上下文占用和可见会话；授予 `sessions.read` 之后才读取会话状态枚举
  （idle / running / needs_attention），用于更准的状态切换和「完成庆祝」。
- **互动**：点小狐狸戳一戳，面板按钮打招呼 / 开心 / 生气 / **发鸡蛋 / 举 Z 牌 /
  战术后仰 / 犯困打盹 / 雷霆思考** / 睡觉 / 起床 / **散步 / 奔跑 / 转身**，台词气泡可关。
- **自动检查更新**：启动后延迟读取 GitHub 上的公开市场清单比对版本，每 6 小时复查；
  发现新版本时左上角入口亮小圆点并提示版本、桌宠说一句话、面板顶部出现更新横幅
  （带仓库链接和「知道了」）。检查失败静默，不影响桌宠。也可通过命令
  `glm-pet.check_update` 立即检查。
- **细节**：闲置自动入睡（可设时长）、中英双语、浅色 / 深色主题跟随宿主、面板宽
  320px 起不溢出。

## 安装（粘贴仓库网址，直接下载）

1. 打开 ZCode → **插件市场** → 右上 **添加** → **添加插件市场**；
2. 输入框粘贴仓库网址：`https://github.com/yuannuo233/zcode-glm-pet`，确认（也可以填本地目录）；
3. ZCode 会读取根目录的 `marketplace.json`，在 **个人** 分组里找到 `glm-pet-market` → 插件 **GLM 桌宠** → **安装**；
4. 之后可在 **设置 → 插件管理** 里启用 / 停用 / 卸载；
5. 左上角 **新建任务** 旁边会出现带状态文字的 **GLM 桌宠** 入口，点开就是面板。

安装后面板里会有一个「连接会话状态（需要授权）」按钮，点它并同意授权后，桌宠才能
感知会话运行状态（只读状态枚举，不读消息内容）。

## 工作原理

不修改 ZCode 本体（不碰 app.asar），全部走官方扩展接口：

| 部件 | 说明 |
| --- | --- |
| `.zcode-plugin/plugin.json` | 清单：声明扩展、三个槽位（导航入口 / 状态芯片 / 侧栏启动器）和视图 |
| `extension/index.mjs` | Node 入口：接文件系统、调试日志与定时版本检查 |
| `extension/pet-core.mjs` | 状态机：订阅生成 / 会话 / 上下文 / 工作台事件，写槽位，注册视图工具与资源 |
| `views/pet.html` | 面板页（MCP Apps 沙箱 iframe）：播放动画、自主散步（换向先转身）、渲染状态与更新横幅，与扩展走 JSON-RPC |
| `assets/` | 16 段 VP9 alpha webm + 两张 WebP 海报 + `manifest.json`，共约 21MB |

动画片段在离线管线里统一对齐到「脚底 / 胯部锚点」，并对生成视频做**头部锁定**（逐帧
把头部重心平移回首帧位置），所以生成素材里的整体漂移（转身段漂了约 200px）在成品里
被压到 3~10px。清单里带每段的朝向（`face`），面板据此决定镜像播放和转身衔接。动画素材
由天翼开放平台的 Xing-Video2.1 生成后绿幕抠像得到，生成脚本见 `tools/`（密钥只从
环境变量读取）。

## 从源码构建动画

见 [tools/README.md](tools/README.md)。一句话版：

```bat
pip install -r tools/requirements.txt
python tools/build_assets.py
```

## 自测

- **扩展冒烟测试**（用 ZCode 自带的 Node 运行，无需装 Node.js）：

  ```bat
  set ELECTRON_RUN_AS_NODE=1&& "C:\路径\ZCode.exe" test\smoke.mjs
  ```

  41 项断言：激活、视图资源、槽位作用域（含干活时导航角标显示速度）、4 个梗表情触发、
  新版本提醒与忽略、生成/会话事件、授权被拒、设置、停用。

- **面板预览台**：仓库根目录起 `python -m http.server 8631`，浏览器打开
  `dev/harness.html`。左侧是真实的 `views/pet.html`，右侧开关可以模拟生成事件、
  会话状态、授权、主题、语言与面板宽度，驱动真实的 `extension/pet-core.mjs`。

## 装上后没反应？

扩展会把按行 JSON 的调试日志写进插件数据目录：

```
设置 → 插件管理 → GLM 桌宠 → （插件数据目录）/debug.log
```

常见的几条：`activated`（激活完成与片段列表）、`granted / not granted`（授权探测
结果）。如果左侧没有入口，先看日志里有没有这两条；再确认插件已启用。

## 目录结构

```
zcode-glm-pet/
├─ marketplace.json      # 本地市场目录（插件市场直接添加本仓库）
├─ glm-pet/              # 插件本体
│  ├─ .zcode-plugin/plugin.json
│  ├─ extension/         # index.mjs（Node 入口）+ pet-core.mjs（状态机）
│  ├─ views/pet.html     # 面板页
│  └─ assets/            # 动画与清单
├─ tools/                # 素材管线（生成 / 抠像 / 稳定化对齐构建）
├─ raw/                  # 源素材与生成中间产物
├─ test/smoke.mjs        # 扩展冒烟测试
├─ dev/harness.html      # 面板开发预览台
```

## 隐私

- **不读取任何对话内容**，不上传任何数据，面板页运行在无网络的沙箱里（CSP
  `connect-src 'none'`）。
- 未经授权：只用生成速度、token 数、上下文占用、可见会话列表这些无需授权的信号。
- 授予 `sessions.read` 后：额外读取会话的状态枚举（idle / running /
  needs_attention），仅用于切换动作与提醒，不读消息。
- **唯一的对外网络请求是更新检查**：只向 GitHub 公开仓库读取 `marketplace.json` 的
  版本号（无需令牌、不上传任何数据）；检查失败即静默跳过。若你完全不希望联网，
  把 `extension/index.mjs` 里的 `UPDATE_URL` 置空即可。

## License

[MIT](LICENSE)。动画素材版权归项目贡献者所有，随仓库一同开源。

---

<a name="english"></a>
## English

**GLM Pet** is a chibi fox-eared companion for ZCode. It lives in a side panel, reacts
to your session activity with transparent VP9 animations, registers an entry in the
primary navigation (`nav.primary` slot, with live tooltip and attention dot) and a
status chip next to the composer (`composer.status` slot, per-session). It never reads
conversation content: without a grant it only uses grant-free signals (generation
speed/tokens, context usage, visible sessions); after you grant `sessions.read` it
additionally reads session status enums for accurate state transitions.

The repo root is a local plugin marketplace: in ZCode open **Plugin Marketplace →
Add → Add marketplace**, point it at this folder, then install **GLM Pet** from it.
No app files are patched; everything uses the official extension + slots + view APIs.

It also checks for updates on startup (and every 6 hours) by reading the public
`marketplace.json` from GitHub — the only outbound request; failures are silent. A new
version lights the nav dot, makes the pet say a line, and shows a banner in the panel.
Four community-meme clips are included: handing out "cyber eggs", holding a Z sign,
leaning back ("the light of open source"), and dozing off ("Zzz").

Animation clips are aligned to a common feet anchor offline (`tools/build_assets.py`),
chroma-keyed from green-screen generations (`tools/chroma_key.py`), and optionally
generated with the Tianyi Xing-Video2.1 model (`tools/generate_clip.py`; API key is
read from the `XING_API_KEY` environment variable only — never commit it).

Run the smoke test with ZCode's bundled Node
(`set ELECTRON_RUN_AS_NODE=1 && ZCode.exe test\smoke.mjs`), and the panel dev harness
via any static server (`python -m http.server 8631` → `dev/harness.html`).

Licensed under the [MIT License](LICENSE).
