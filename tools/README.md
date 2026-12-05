# 素材管线（tools/）

把几段源素材变成插件 `glm-pet/assets/` 里可以直接用的透明动画。整条链路是：

```
首帧 PNG ──(generate_clip.py，可选)──▶ 绿幕 mp4 ──(chroma_key.py)──▶ 透明 webm
                                                          │
透明 webm 源素材 ──(build_assets.py，对齐/裁切/压缩)──▶   ▼
                                            glm-pet/assets/*.webm + manifest.json
```

## 环境准备

```bat
pip install -r tools/requirements.txt
```

不需要单独安装 ffmpeg：`imageio-ffmpeg` 会自带一个带 libvpx-vp9 编码器/解码器的
ffmpeg。注意解码 VP9 alpha 视频必须走 `libvpx-vp9`（脚本里已经写好），ffmpeg 默认
的 vp9 解码器会把 alpha 丢掉。

## 1. 生成新动作（可选）

已经有现成的透明 webm 源素材时跳过这一步。

准备一张角色首帧（透明 PNG 转成纯绿底，例如把绿底图垫在角色后面合成）和一段中文
提示词（见 `raw/generated/prompt.txt` 的写法：动作分镜 + 强调“纯亮绿背景、无阴影、
角色始终完整在画面内”），然后：

```bat
set XING_API_KEY=你的天翼开放平台密钥
python tools/generate_clip.py --image raw/generated/first-frame-green.png --prompt-file raw/generated/prompt.txt --out raw/generated/new-clip.mp4
```

密钥只从环境变量 `XING_API_KEY` 读取，**不要**把密钥写进任何文件。

## 2. 绿幕抠像

```bat
python tools/chroma_key.py raw/generated/new-clip.mp4 raw/new-clip.webm --scale 0.56
```

- `--scale`：中间片不需要全分辨率，建议缩到角色高度 450px 左右，编码明显更快；
- `--lo / --hi`：绿色度判断的过渡区间，默认 0.10/0.92，一般不用动。

## 3. 对齐与构建

编辑 `tools/clips.json`：把新片段加进 `clips`（`id`、`source`、是否 `loop`、标题；
躺/起类动作加 `pan` 配置描述镜头平移窗口），`posters` 里可以登记首帧/末帧海报。
然后：

```bat
python tools/build_assets.py            # 全量构建
python tools/build_assets.py --only new-clip   # 增量重建（派生片段要与来源一起）
python tools/build_assets.py --crf 36   # 体积不满意时提高 CRF（画质略降）
```

build_assets 会：

1. 逐片段探测尺寸/帧率，按 `range`/`step` 取帧解码 alpha；
2. `stabilize: "head"` 的片段做**头部锁定**：逐帧测头部重心（包围盒顶部 28% 的前景
   重心）并平移回首帧位置——生成的视频里角色会边做动作边整体漂移（转身段漂了约
   200px），锁住之后成品里角色不再滑动；
3. 取锚点（正面片段=首帧脚底中心；`anchorX: "hips"` 的侧面片段=胯部重心 + 脚底），
   把所有片段映射到参考片段（默认 idle）的坐标系里，各自裁成紧凑画布再编码
   （VP9 + `yuva420p`，重采样在预乘 alpha 空间做，避免半透明边缘发黑）；
4. `loopBlend` 对循环片段做首尾交叉淡化（要求 range 恰好一个整周期），
   `face` 记录播完朝向，`reverse` 派生倒放片段（起床 / 转回正面），
   按 `posters` 导出 WebP 海报；
5. 写出 `glm-pet/assets/manifest.json`（面板运行时按它摆放、镜像与衔接）。

## 自测

- 扩展冒烟测试（用 ZCode 自带的 Node，无需装 Node.js）：

  ```bat
  set ELECTRON_RUN_AS_NODE=1&& "C:\路径\ZCode.exe" "D:\路径\zcode-glm-pet\test\smoke.mjs"
  ```

  它用模拟的 ctx 驱动真实的 `extension/index.mjs`，覆盖激活、视图资源、槽位写入、
  生成/会话事件、授权被拒、设置持久化和停用。

- 面板预览台：在仓库根目录起一个静态服务器（`python -m http.server 8631`），浏览器
  打开 `dev/harness.html`。左侧是真实的 `views/pet.html`（注入模拟宿主），右侧可以
  模拟生成事件、会话状态、授权、主题、语言和面板宽度，驱动真实的
  `extension/pet-core.mjs` 状态机。

## 目录说明

| 文件 | 作用 |
| --- | --- |
| `clips.json` | 片段清单：来源、是否循环、镜头平移、海报配置 |
| `build_assets.py` | 对齐、裁切、压缩，产出 assets 与 manifest |
| `chroma_key.py` | 绿幕抠像 → VP9 alpha webm |
| `generate_clip.py` | 调天翼 Xing-Video2.1 生成绿幕视频（密钥走环境变量） |
| `requirements.txt` | Python 依赖 |
