/**
 * GLM 桌宠 · 冒烟测试
 *
 * 用模拟的 ctx 驱动真实的 extension/index.mjs（它再加载 pet-core.mjs），
 * 覆盖：激活、视图注册与资源清单、槽位写入的作用域、状态机动作、
 * 会话事件（快照/增量/授权被拒）、生成事件、设置持久化、停用。
 *
 * 运行（用 ZCode 自带的 Node）：
 *   set ELECTRON_RUN_AS_NODE=1&& "D:\zcode\ZCode.exe" test\smoke.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN_ROOT = new URL("../glm-pet/", import.meta.url);
const ROOT = new URL("../", import.meta.url);

let passed = 0;
let failed = 0;
const check = (name, ok, extra = "") => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !extra ? "" : `  — ${extra}`}`);
};
const uncaught = [];
process.on("uncaughtException", (e) => uncaught.push(e));
process.on("unhandledRejection", (e) => uncaught.push(e));

/** 构造一个模拟 ctx；denySessions 为 true 时 listSessions 抛 not-granted */
function mockCtx({ denySessions = false } = {}) {
  const dataPath = mkdtempSync(join(tmpdir(), "glm-pet-smoke-"));
  const state = {
    commands: new Map(),
    views: new Map(),
    slotCalls: [],
    settingsWrites: [],
    opened: [],
    listeners: { generate: [], sessionList: [], workbench: [], context: [], env: [] },
  };
  const disposable = () => ({ dispose() {} });
  const subscribe = (list) => (input, cb, onError) => {
    if (typeof input === "function") [input, cb] = [undefined, input]; // 兼容两种签名
    state.listeners[list].push(cb);
    return disposable();
  };
  const ctx = {
    extension: { id: "glm-pet", version: "0.1.0", path: PLUGIN_ROOT.pathname.slice(1), dataPath },
    log: { info() {}, warn() {}, error() {} },
    commands: {
      register(id, fn) { state.commands.set(id, fn); return disposable(); },
    },
    slots: {
      update(localId, patch, scope) { state.slotCalls.push({ localId, patch, scope }); },
    },
    views: {
      register(viewId, def) { state.views.set(viewId, def); },
      open(viewId, scope) { state.opened.push({ viewId, scope }); return Promise.resolve(); },
    },
    env: {
      get: () => Promise.resolve({ locale: "zh-CN" }),
      onDidChange: subscribe("env"),
    },
    models: { onDidGenerate: subscribe("generate") },
    context: {
      get: ({ sessionId }) => Promise.resolve({
        model: { providerId: "p", modelId: "m", contextWindow: 200000 },
        estimatedTokens: 42000,
        categories: [
          { name: "system", tokens: 1200 },
          { name: "messages", tokens: 40800 },
        ],
      }),
      onDidChange: subscribe("context"),
    },
    workbench: {
      visibleSessions: () => Promise.resolve([{ sessionId: "s1", workspace: { workspacePath: "D:\\w" }, isDraft: false, focused: true }]),
      onDidChange: subscribe("workbench"),
    },
    settings: {
      get: () => Promise.resolve({ values: {} }),
      update: (patch) => { state.settingsWrites.push(patch); return Promise.resolve(); },
    },
    sessions: {
      listSessions: () =>
        denySessions
          ? Promise.reject(Object.assign(new Error("needs consent"), { code: "not-granted" }))
          : Promise.resolve({
              sessions: [
                { session: { sessionId: "s1" }, title: "t1", status: "idle" },
                { session: { sessionId: "s2" }, title: "t2", status: "running" },
              ],
            }),
      onDidChangeList: subscribe("sessionList"),
    },
    grants: { request: () => Promise.resolve({ granted: ["sessions.read"] }) },
  };
  return { ctx, state, dataPath };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runDenied() {
  const { ctx, state, dataPath } = mockCtx({ denySessions: true });
  const mod = await import(pathToFileURL(join(ctx.extension.path, "extension", "index.mjs")));
  const t0 = Date.now();
  const pet = await mod.activate(ctx);
  check("activate（未授权）在 2s 内完成", Date.now() - t0 < 2000);

  const view = state.views.get("panel");
  check("视图 panel 已注册", !!view && view.entry === "views/pet.html");
  const uris = Object.keys(view?.resources ?? {});
  const wantedClips = ["sleep-in", "walk", "turn", "idle", "egg", "zsign", "smug", "doxy", "thunder"];
  check("资源逐个列出（状态 + 全部片段 + 海报）", uris.length >= 15 && wantedClips.every((id) => uris.includes(`pet://clip/${id}`)) && uris.includes("pet://poster/stand"), `实际 ${uris.length}: ${uris.join(", ")}`);
  const manifest = JSON.parse(await view.resources["pet://manifest"].read());
  check("pet://manifest 返回清单", manifest?.clips?.idle?.frames > 0 && manifest.clips.idle.loop === true);
  const stateRes = await view.resources["pet://state"].read();
  check("pet://state 返回字符串", typeof stateRes === "string" && JSON.parse(stateRes).mode === "idle");

  const s0 = await view.tools.get_state.run();
  check("get_state 默认待机", s0.structuredContent.mode === "idle" && s0.content[0].type === "text");
  check("授权探测失败后 granted=false", s0.structuredContent.granted === false);

  const reacted = await view.tools.react.run({ kind: "wave" });
  check("react(wave) 播放挥手并记一次互动", reacted.structuredContent.clip === "wave" && reacted.structuredContent.stats.reactions === 1);

  // GLM 梗表情：触发后进入一次性动作，结束后能回到待机
  for (const kind of ["egg", "zsign", "smug", "doxy", "thunder"]) {
    const r = await view.tools.react.run({ kind });
    check(`react(${kind}) 表情触发`, r.structuredContent.clip === kind && r.structuredContent.after === "idle");
  }

  const prefs = await view.tools.set_prefs.run({ autoSleepMinutes: 15, bubbles: false });
  check("set_prefs 生效并写入 settings", prefs.structuredContent.prefs.autoSleepMinutes === 15 && state.settingsWrites.length === 1);

  const navCalls = () => state.slotCalls.filter((c) => c.localId === "nav");
  const chipCalls = () => state.slotCalls.filter((c) => c.localId === "status");
  check("nav 槽位以 app 作用域更新", navCalls().some((c) => c.scope === "app" && typeof c.patch.tooltip === "string"));
  check("左上角导航入口直接显示桌宠状态文字", navCalls().some((c) => c.scope === "app" && typeof c.patch.text === "string" && c.patch.text.length > 0 && c.patch.text.length <= 40));
  check("应用级状态芯片已写入", chipCalls().some((c) => c.scope === "app" && typeof c.patch.text === "string" && c.patch.text.length <= 40));

  // 生成事件：streaming → working；槽位写入有 300ms 防抖，等它落地
  const gen = state.listeners.generate[0];
  gen({ sessionId: "s1", workspace: {}, requestId: "r1", model: { providerId: "p", modelId: "m" }, phase: "streaming", outputTokensPerSecond: 42.4, outputTokens: 100 });
  const s1 = await view.tools.get_state.run();
  check("streaming 事件进入干活状态并显示速度", s1.structuredContent.mode === "working" && s1.structuredContent.speed === 42);
  await sleep(450);
  check("干活时会话芯片按 sessionId 作用域写入", chipCalls().some((c) => c.scope?.sessionId === "s1"));
  check("干活时左侧导航角标显示速度数字", navCalls().some((c) => c.scope === "app" && typeof c.patch.badge === "number" && c.patch.badge === 42));
  state.listeners.context[0]?.({ sessionId: "s1", revision: 1 });
  await sleep(120);
  const s1b = await view.tools.get_state.run();
  check("上下文占用已获取", s1b.structuredContent.context?.total === 200000 && s1b.structuredContent.context.categories.length === 2);
  gen({ sessionId: "s1", phase: "final" });
  check("final 事件清空速度", (await view.tools.get_state.run()).structuredContent.speed === null);
  await sleep(8300);
  const s2 = await view.tools.get_state.run();
  check("静默 8s 后回到待机（未授权路径）", s2.structuredContent.mode === "idle");

  // 新版本提醒：宿主注入后进入状态，导航提示角标出现，忽略后清除
  await view.tools.set_prefs.run({ bubbles: true }); // 前面的 set_prefs 测试关掉了气泡
  pet.reportUpdate({ version: "99.0.0", url: "https://example.com" });
  await sleep(400);
  const upd = await view.tools.get_state.run();
  check("新版本提醒进入状态与气泡", upd.structuredContent.update?.version === "99.0.0" && String(upd.structuredContent.bubble?.text ?? "").includes("99.0.0"));
  check("有新版本时导航显示提醒角标", navCalls().some((c) => c.scope === "app" && c.patch.badge === "dot" && String(c.patch.tooltip ?? "").includes("99.0.0")));
  const dismissed = await view.tools.dismiss_update.run({ version: "99.0.0" });
  check("忽略新版本后提醒清除", dismissed.structuredContent.update === null && navCalls().some((c) => c.scope === "app" && c.patch.badge !== "dot"));

  await mod.deactivate();
  const before = state.slotCalls.length;
  gen({ sessionId: "s1", phase: "streaming", outputTokensPerSecond: 1 });
  await sleep(50);
  check("停用后不再响应事件", state.slotCalls.length === before && (await view.tools.get_state.run()).structuredContent.mode === "idle");
  rmSync(dataPath, { recursive: true, force: true });
}

async function runGranted() {
  const { ctx, state, dataPath } = mockCtx({ denySessions: false });
  const mod = await import(pathToFileURL(join(ctx.extension.path, "extension", "index.mjs")));
  await mod.activate(ctx);
  const view = state.views.get("panel");
  check("授权探测成功 granted=true", (await view.tools.get_state.run()).structuredContent.granted === true);

  const onList = state.listeners.sessionList[0];
  check("快照后 working（s2 running）", (await view.tools.get_state.run()).structuredContent.mode === "working");
  // s2 从 running → idle：庆祝一次，回到 idle
  onList({ kind: "delta", rev: 1, upserted: [{ session: { sessionId: "s2" }, title: "t2", status: "idle" }], removed: [] });
  const after = (await view.tools.get_state.run()).structuredContent;
  check("delta：s2 完成后庆祝并回待机", after.mode === "idle" && after.stats.turnsDone === 1 && after.clip === "happy");
  // needs_attention → waiting
  onList({ kind: "delta", rev: 2, upserted: [{ session: { sessionId: "s3" }, title: "t3", status: "needs_attention" }], removed: [] });
  const waiting = (await view.tools.get_state.run()).structuredContent;
  check("needs_attention 进入等你确认", waiting.mode === "waiting");
  await sleep(450); // nav 角标走 300ms 防抖
  check("等待时 nav 角标是小圆点", state.slotCalls.some((c) => c.localId === "nav" && c.patch.badge === "dot"));
  // removed
  onList({ kind: "delta", rev: 3, upserted: [], removed: [{ sessionId: "s3" }] });
  check("removed 会话从列表清除", (await view.tools.get_state.run()).structuredContent.sessions.every((x) => x.sessionId !== "s3"));

  // 睡 → 醒：醒来瞬间再戳不应覆盖起床动画
  await view.tools.react.run({ kind: "sleep" });
  const asleep = (await view.tools.get_state.run()).structuredContent;
  check("sleep 播放入睡过渡", asleep.asleep === true && asleep.clip === "sleep-in");
  await view.tools.react.run({ kind: "wake" });
  const waking = (await view.tools.get_state.run()).structuredContent;
  check("wake 播放起床动画", waking.asleep === false && waking.clip === "wake");
  await view.tools.react.run({ kind: "poke" });
  check("刚醒来时戳一戳不覆盖起床动画", (await view.tools.get_state.run()).structuredContent.clip === "wake");

  // 命令
  for (const id of ["open", "poke", "sleep", "wake", "connect"]) check(`命令 ${id} 已注册`, state.commands.has(id));
  await state.commands.get("open")();
  check("open 命令请求打开面板", state.opened.at(-1)?.viewId === "panel");

  await mod.deactivate();
  rmSync(dataPath, { recursive: true, force: true });
}

try {
  await runDenied();
  await runGranted();
} catch (e) {
  failed++;
  console.log("FAIL  测试执行抛错:", e?.stack ?? e);
}
for (const e of uncaught) {
  failed++;
  console.log("FAIL  未捕获异常:", e?.stack ?? e);
}
console.log(`\n${passed} 通过, ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
