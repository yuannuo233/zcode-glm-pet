/**
 * GLM 桌宠 · 核心逻辑（与运行环境无关）
 *
 * 由 extension/index.mjs 在 ZCode 扩展宿主里调用；开发预览台（dev/）则在浏览器里用模拟的
 * ctx 和 io 驱动同一份代码，所以这里不能 import 任何 Node 模块。
 *
 * 做三件事：
 *   1. 维护桌宠状态机（idle / working / waiting / asleep + 一次性动作），根据 ZCode 的
 *      生成事件、会话状态和上下文占用自动切换动作、台词；
 *   2. 把状态写进两个“槽位”：左侧主导航入口（nav.primary，工具提示 + 角标）和
 *      输入框旁的状态芯片（composer.status，文字 + 工具提示）；
 *   3. 注册面板视图，给面板页面（views/pet.html）提供工具和资源（动画、状态、设置）。
 *
 * 隐私：不读取任何对话内容。未授权时只用无需授权的 models.onDidGenerate / context.get /
 * workbench.* 信号；用户授予 sessions.read 之后，才会额外用 sessions.listSessions /
 * onDidChangeList 读取会话的运行状态（只有状态枚举，不读消息）。
 */
const VIEW_ID = "panel";
const SLOT_NAV = "nav";
const SLOT_STATUS = "status";
const REACTIONS = ["wave", "happy", "angry", "egg", "zsign", "smug", "doxy", "thunder"];
const TICK_MS = 20_000; // 自动睡觉的巡检间隔
const SILENCE_MS = 8_000; // 未授权时，生成停顿多久算“这一轮结束了”
const SPEED_STALE_MS = 5_000; // 生成速度多久没刷新就不再显示

const LINES = {
  "zh-CN": {
    poke: ["戳我干嘛呀～", "再戳一下试试？", "嘿嘿，好痒呀～", "哼，戳我生气了！"],
    wave: ["嗨～我在呢！", "需要我帮忙吗？", "今天也要加油鸭！"],
    happy: ["完成啦！", "搞定～", "收工！"],
    angry: ["哼！", "气鼓鼓！", "不理你了…"],
    egg: ["发鸡蛋啦，接好！", "赛博鸡蛋管够～", "免费额度，拿去拿去！"],
    zsign: ["Z 牌在手，天下我有！", "看我这枚 Z！", "认准这个 Z～"],
    smug: ["什么叫开源之光啊～", "战术后仰，懂的都懂", "这波我在大气层"],
    doxy: ["困了困了…", "Zzz……别吵", "我就眯一小会儿…"],
    thunder: ["想了十分钟了！！😡😡😡", "到底想好没有啊！", "再想想就要暴走了！"],
    sleep: ["困了……先眯一会儿", "Zzz……", "打个盹，有事叫我"],
    wake: ["啊！醒了醒了！", "嗯？什么事？", "我醒了～"],
    working: ["努力干活中…", "让我想想…", "敲敲敲…"],
    waiting: ["轮到你确认啦～", "在等你哦！"],
    update: {
      bubble: "发现新版本 v{version} 啦，去插件市场更新一下吧～",
      nav: "发现新版本 v{version}，去插件市场更新一下吧～",
      chip: "🦊 发现新版本 🆕",
    },
    status: {
      idle: { nav: "GLM 桌宠 · 待命中", chip: "🦊 待命中" },
      working: { nav: "GLM 桌宠 · 正在干活", chip: "🦊 干活中", chipSpeed: "🦊 干活中 · {speed} tok/s" },
      waiting: { nav: "GLM 桌宠 · 等你确认", chip: "🦊 等你确认" },
      asleep: { nav: "GLM 桌宠 · 睡着了", chip: "🦊 睡着了 😴" },
    },
  },
  en: {
    poke: ["Hey, stop poking me~", "Poke me again, I dare you", "Hehe, that tickles!", "Hmph, now I'm angry!"],
    wave: ["Hi~ I'm here!", "Need a hand?", "Let's make today count!"],
    happy: ["All done!", "Finished~", "Nice work!"],
    angry: ["Hmph!", "Grrr!", "I'm not talking to you…"],
    egg: ["Free eggs for everyone!", "Cyber eggs, all you can eat~", "Here, take my eggs!"],
    zsign: ["Z power!", "Behold the Z!", "Recognize this Z~"],
    smug: ["The light of open source~", "Lean back and bask", "I'm on another level"],
    doxy: ["So sleepy…", "Zzz… shh", "Just a tiny nap…"],
    thunder: ["Ten minutes of thinking!! 😡😡😡", "Have you decided yet?!", "One more minute and I'll explode!"],

    sleep: ["So sleepy… just a nap", "Zzz……", "Napping, wake me if you need me"],
    wake: ["Ah! I'm up, I'm up!", "Hm? What is it?", "I'm awake~"],
    working: ["Hard at work…", "Let me think…", "Clickety-clack…"],
    waiting: ["Your turn to confirm~", "Waiting for you!"],
    update: {
      bubble: "New version v{version} is out~ update me in the plugin market!",
      nav: "New version v{version} is out! Update it in the plugin market~",
      chip: "🦊 new version 🆕",
    },
    status: {
      idle: { nav: "GLM Pet · ready", chip: "🦊 ready" },
      working: { nav: "GLM Pet · working", chip: "🦊 working", chipSpeed: "🦊 working · {speed} tok/s" },
      waiting: { nav: "GLM Pet · needs you", chip: "🦊 needs you" },
      asleep: { nav: "GLM Pet · asleep", chip: "🦊 asleep 😴" },
    },
  },
};

export function errText(e) {
  return e && typeof e === "object" && "code" in e ? `${e.code}: ${e.message}` : String(e);
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * @param ctx   ZCode 扩展上下文（ctx.slots / ctx.views / ctx.sessions …）
 * @param io    { readText(relativePath), readAssetBase64(fileName), debugLog(event, data) }
 */
export function createPet(ctx, io = {}) {
  const now = () => Date.now();
  const timers = new Set();
  const openViews = new Set();
  const assetCache = new Map();
  const contextRefreshAt = new Map();
  const lastChip = new Map(); // 作用域 -> 上次写入的芯片文案
  let lastNavPatch = null;
  let disposed = false;
  let locale = "zh-CN";
  let sessionListSub = null;
  let flushTimer = null;

  const lines = (section) => (LINES[locale] ?? LINES["zh-CN"])[section];
  const statusLine = (state, key) =>
    (LINES[locale] ?? LINES["zh-CN"]).status[state]?.[key] ?? LINES["zh-CN"].status[state][key];

  function later(ms, fn) {
    const timer = setTimeout(async () => {
      timers.delete(timer);
      if (disposed) return;
      try {
        await fn();
      } catch (e) {
        warn("timer failed", e);
      }
    }, ms);
    timers.add(timer);
    return timer;
  }

  function warn(message, e) {
    ctx.log.warn(`${message}: ${errText(e)}`);
    void io.debugLog?.("warn", { message, error: errText(e) });
  }

  /** 每个能力都单独兜底：缺了哪个信号，桌宠都还能当个普通宠物 */
  function safe(name, fn) {
    try {
      return fn();
    } catch (e) {
      warn(`${name} unavailable`, e);
      return null;
    }
  }

  // ---------- 资源清单 ----------
  let manifest = null;
  const clipDuration = (id) => {
    const clip = manifest?.clips?.[id];
    return clip && clip.fps > 0 ? clip.frames / clip.fps : 5;
  };

  // ---------- 状态 ----------
  const S = {
    mode: "idle", // idle | working | waiting
    asleep: false,
    action: null, // { clip, at, endsAt, after }：一次性动作，结束后回到 after
    loopAt: now(), // 当前循环片段（idle / wave）开始的时间
    bubble: null, // { text, at, ttl }
    sessions: new Map(), // sessionId -> { sessionId, status, speed, speedAt, lastAt }
    context: new Map(), // sessionId -> { used, total, categories }
    focused: null,
    granted: null, // null 未知；true / false
    prefs: { autoSleepMinutes: 5, bubbles: true },
    stats: { turnsDone: 0, tokens: 0, reactions: 0, since: now() },
    lastActivityAt: now(),
    update: null, // { version, url, checkedAt }：远端发现新版本时由宿主填入
    dismissedUpdate: null, // 用户点“知道了”后记下的版本，避免反复提醒
    rev: 0,
  };
  let wakeGuardUntil = 0; // 刚醒后的短暂保护期：期间的其他动作不覆盖起床动画

  const modeClip = () => (S.asleep ? null : S.mode === "waiting" ? "wave" : "idle");
  const sessionState = (s) =>
    S.asleep && s?.status !== "running" && s?.status !== "needs_attention"
      ? "asleep"
      : s?.status === "running"
        ? "working"
        : s?.status === "needs_attention"
          ? "waiting"
          : "idle";
  const liveSpeed = (s) =>
    s && s.speed != null && now() - s.speedAt < SPEED_STALE_MS ? Math.round(s.speed) : null;

  function contextForDisplay() {
    const id = S.focused && S.context.has(S.focused) ? S.focused : [...S.context.keys()].pop();
    const c = id ? S.context.get(id) : null;
    return c ? { sessionId: id, ...c } : null;
  }

  function bump() {
    S.rev++;
    for (const view of openViews) {
      try {
        view.notify("pet://state");
      } catch {
        /* 视图刚关闭 */
      }
    }
    if (!flushTimer) flushTimer = later(300, () => { flushTimer = null; return flushSlots(); });
  }

  function snapshot() {
    const running = [...S.sessions.values()].find((s) => s.status === "running");
    return {
      v: S.rev,
      version: ctx.extension?.version ?? null,
      now: now(),
      locale,
      mode: S.mode,
      asleep: S.asleep,
      clip: S.action ? S.action.clip : modeClip(),
      clipAt: S.action ? S.action.at : S.loopAt,
      clipEndsAt: S.action ? S.action.endsAt : null,
      after: S.action ? S.action.after : null,
      bubble: S.bubble && now() - S.bubble.at < S.bubble.ttl ? S.bubble : null,
      speed: liveSpeed(running),
      context: contextForDisplay(),
      focused: S.focused,
      sessions: [...S.sessions.values()]
        .filter((s) => s.status !== "idle")
        .slice(0, 12)
        .map((s) => ({ sessionId: s.sessionId, status: s.status, speed: liveSpeed(s) })),
      granted: S.granted,
      prefs: { ...S.prefs },
      stats: { ...S.stats },
      update: S.update && S.update.version !== S.dismissedUpdate ? S.update : null,
      manifest,
    };
  }

  // ---------- 动作 ----------
  function say(text, ttl = 3500) {
    if (!S.prefs.bubbles || !text) return;
    S.bubble = { text, at: now(), ttl };
  }

  function play(clip, after) {
    const at = now();
    const action = { clip, at, endsAt: at + clipDuration(clip) * 1000, after };
    S.action = action;
    later(action.endsAt - at + 60, () => {
      if (disposed || S.action !== action) return;
      S.action = null;
      S.loopAt = now();
      bump();
    });
  }

  function touch() {
    S.lastActivityAt = now();
    if (S.asleep) wake();
  }

  function sleep() {
    if (S.asleep) return;
    S.asleep = true;
    play("sleep-in", null);
    say(pick(lines("sleep")));
    bump();
  }

  function wake() {
    if (!S.asleep) return;
    S.asleep = false;
    S.lastActivityAt = now();
    wakeGuardUntil = now() + clipDuration("wake") * 1000 + 100;
    play("wake", modeClip());
    say(pick(lines("wake")));
    bump();
  }

  function react(kind) {
    const wasAsleep = S.asleep;
    touch();
    if (kind === "sleep") return sleep();
    if (wasAsleep) return; // 刚被叫醒，先让它把起床动画看完
    if (kind === "wake") return;
    if (now() < wakeGuardUntil) return; // 起床动画播完前，别的动作不插队
    if (!REACTIONS.includes(kind)) kind = pick(REACTIONS);
    play(kind, modeClip());
    say(pick(lines(kind === "poke" ? "poke" : kind)));
    S.stats.reactions++;
    bump();
  }

  /** 宿主检查到新版本时调用：更新导航提示并让桌宠说一句话；失败/无更新时静默。 */
  function reportUpdate(info) {
    if (disposed || !info?.version) return;
    const version = String(info.version);
    if (version === ctx.extension?.version || version === S.dismissedUpdate) return;
    const changed = !S.update || S.update.version !== version;
    S.update = { version, url: info.url || null, checkedAt: now() };
    if (changed) {
      const line = (LINES[locale] ?? LINES["zh-CN"]).update.bubble.replace("{version}", version);
      say(line, 8000);
    }
    bump();
  }

  function dismissUpdate(version) {
    if (!version || (S.update && S.update.version !== version)) return;
    S.dismissedUpdate = version;
    bump();
  }

  function setMode(mode) {
    if (S.mode === mode) return;
    S.mode = mode;
    if (!S.action) S.loopAt = now();
  }

  /** 有会话从“运行”变为“空闲”：庆祝一下 */
  function celebrate() {
    if (S.asleep) return;
    play("happy", modeClip());
    say(pick(lines("happy")));
    S.stats.turnsDone++;
  }

  function recomputeMode() {
    const list = [...S.sessions.values()];
    if (list.some((s) => s.status === "running")) setMode("working");
    else if (list.some((s) => s.status === "needs_attention")) setMode("waiting");
    else setMode("idle");
  }

  // ---------- 槽位（左侧导航入口 + 输入框状态芯片） ----------
  function chipText(state, speed) {
    return state === "working" && speed != null
      ? statusLine(state, "chipSpeed").replace("{speed}", String(speed))
      : statusLine(state, "chip");
  }

  function flushSlots() {
    const petState = S.asleep ? "asleep" : S.mode;
    const speed = liveSpeed([...S.sessions.values()].find((s) => s.status === "running"));
    // 左侧导航：工具提示写状态；角标干活时显示实时速度（tok/s），需要用户时亮小圆点
    const hasUpdate = !!(S.update && S.update.version !== S.dismissedUpdate);
    const updateTip = hasUpdate
      ? (LINES[locale] ?? LINES["zh-CN"]).update.nav.replace("{version}", S.update.version)
      : "";
    const navPatch = {
      // 左上角主导航入口直接显示状态文字（新建任务旁边），不再只藏在 tooltip 里
      text: hasUpdate ? (LINES[locale] ?? LINES["zh-CN"]).update.chip : chipText(petState, speed),
      // 有新版本时悬停直接说"发现新版本"，不再拼上"待命中"之类的状态
      tooltip: hasUpdate ? updateTip : statusLine(petState, "nav"),
      // 角标优先级：等你确认 > 新版本提醒 > 干活速度
      badge: S.mode === "waiting" ? "dot" : hasUpdate ? "dot" : S.mode === "working" && speed != null ? Math.max(1, Math.min(9999, Math.round(speed))) : null,
    };
    const navKey = JSON.stringify(navPatch);
    if (navKey !== lastNavPatch) {
      safe("nav slot", () => {
        ctx.slots.update(SLOT_NAV, navPatch, "app");
        lastNavPatch = navKey;
      });
    }
    // 输入框状态芯片：每个有动静的会话一条；应用级默认值给草稿框和其它会话用
    const wanted = new Map();
    for (const [id, s] of S.sessions) {
      if (s.status === "running" || s.status === "needs_attention") {
        wanted.set(`session:${id}`, chipText(sessionState(s), liveSpeed(s)));
      }
    }
    wanted.set("app", chipText(petState, speed));
    for (const key of lastChip.keys()) if (!wanted.has(key)) wanted.set(key, null); // 上次写过、这次不需要的要清掉
    for (const [key, text] of wanted) {
      if (lastChip.get(key) === text) continue;
      const scope = key.startsWith("session:") ? { sessionId: key.slice(8) } : "app";
      safe("status slot", () => {
        ctx.slots.update(SLOT_STATUS, text == null ? { text: null, tooltip: null } : { text, tooltip: statusLine(petState, "nav") }, scope);
      });
      if (text == null) lastChip.delete(key);
      else lastChip.set(key, text);
    }
  }

  // ---------- 信号：无需授权 ----------
  function onGenerate(ev) {
    if (disposed || !ev || !ev.sessionId) return;
    let s = S.sessions.get(ev.sessionId);
    if (!s) {
      s = { sessionId: ev.sessionId, status: "idle", speed: null, speedAt: 0, lastAt: 0 };
      S.sessions.set(ev.sessionId, s);
    }
    s.lastAt = now();
    if (ev.phase === "streaming") {
      const wasIdle = s.status !== "running";
      s.status = "running";
      if (typeof ev.outputTokensPerSecond === "number") {
        s.speed = ev.outputTokensPerSecond;
        s.speedAt = now();
      }
      if (typeof ev.outputTokens === "number") S.stats.tokens += ev.outputTokens;
      touch();
      setMode("working");
      if (wasIdle) say(pick(lines("working")), 4000);
    } else if (ev.phase === "final") {
      s.speed = null;
      // 授权后以会话列表的状态为准；没授权就只能靠“安静了一会儿”判断这一轮结束
      const at = s.lastAt;
      later(SILENCE_MS + 50, () => {
        if (S.granted === true || disposed) return;
        if (s.status === "running" && now() - at >= SILENCE_MS) {
          s.status = "idle";
          recomputeMode();
          // 没有 sessions.read 授权时，也靠“生成停顿”判断一轮结束并庆祝一下
          celebrate();
          bump();
        }
      });
    }
    bump();
  }

  async function refreshContext(sessionId) {
    if (!sessionId || disposed) return;
    if (now() - (contextRefreshAt.get(sessionId) ?? 0) < 1500) return; // 生成过程中变化很频繁，限限频
    contextRefreshAt.set(sessionId, now());
    try {
      const res = await ctx.context.get({ sessionId });
      const composition = res && typeof res === "object" && "composition" in res ? res.composition : res;
      if (!composition) return;
      const categories = (Array.isArray(composition.categories) ? composition.categories : [])
        .filter((x) => x && typeof x === "object")
        .map((x) => ({ name: String(x.name ?? x.id ?? x.category ?? "?"), tokens: Number(x.tokens ?? x.estimatedTokens ?? 0) || 0 }))
        .sort((a, b) => b.tokens - a.tokens)
        .slice(0, 5);
      S.context.set(sessionId, {
        used: composition.providerContextTokens ?? composition.estimatedTokens ?? null,
        total: composition.model?.contextWindow ?? null,
        categories,
      });
      while (S.context.size > 20) S.context.delete(S.context.keys().next().value);
      bump();
    } catch {
      /* 上下文信息拿不到不影响桌宠 */
    }
  }

  function onFocus(ev) {
    if (disposed) return;
    const focused = Array.isArray(ev?.sessions) ? ev.sessions.find((s) => s && s.focused) : null;
    const id = focused ? focused.sessionId : null;
    if (id === S.focused) return;
    S.focused = id;
    bump();
  }

  // ---------- 信号：需要 sessions.read 授权 ----------
  function applySession(item) {
    const id = item?.session?.sessionId ?? item?.sessionId;
    if (!id) return;
    if (item.status === undefined) {
      S.sessions.delete(id);
      return;
    }
    let s = S.sessions.get(id);
    if (!s) {
      S.sessions.set(id, { sessionId: id, status: item.status, speed: null, speedAt: 0, lastAt: 0 });
    } else if (s.status !== item.status) {
      const wasRunning = s.status === "running";
      s.status = item.status;
      s.speed = null;
      if (wasRunning && item.status === "idle") celebrate();
      else if (item.status === "needs_attention") {
        touch();
        say(pick(lines("waiting")));
      }
    }
    if (item.status === "running") touch();
  }

  function onSessionList(ev) {
    if (disposed || !ev) return;
    if (ev.kind === "snapshot" && Array.isArray(ev.sessions)) ev.sessions.forEach(applySession);
    else {
      if (Array.isArray(ev.upserted)) ev.upserted.forEach(applySession);
      if (Array.isArray(ev.removed)) ev.removed.forEach((r) => applySession({ session: r }));
    }
    recomputeMode();
    bump();
  }

  async function detectGrant(reason) {
    try {
      const res = await ctx.sessions.listSessions({});
      S.granted = true;
      if (Array.isArray(res?.sessions)) res.sessions.forEach((item) => applySession({ ...item, status: item.status ?? "idle" }));
      if (!sessionListSub) {
        sessionListSub = ctx.sessions.onDidChangeList(undefined, onSessionList, (e) => warn("session list stream failed", e));
      }
      void io.debugLog?.("granted", { reason, sessions: res?.sessions?.length ?? 0 });
    } catch (e) {
      S.granted = false;
      void io.debugLog?.("not granted", { reason, error: errText(e) });
    }
    recomputeMode();
    bump();
  }

  // ---------- 设置 ----------
  function applyPrefs(patch) {
    const minutes = Number(patch?.autoSleepMinutes);
    if (Number.isFinite(minutes)) S.prefs.autoSleepMinutes = Math.min(180, Math.max(0, Math.round(minutes)));
    if (typeof patch?.bubbles === "boolean") S.prefs.bubbles = patch.bubbles;
  }

  // ---------- 视图：工具与资源 ----------
  const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
  const fail = (e) => ({ isError: true, content: [{ type: "text", text: errText(e) }] });

  /** 动画 / 海报以 base64 文本资源的形式送进沙箱页面（视图资源只能返回字符串） */
  async function asset(file) {
    if (!/^[A-Za-z0-9_.-]+$/.test(file ?? "")) throw new Error(`invalid asset name: ${file}`);
    if (!assetCache.has(file)) assetCache.set(file, await io.readAssetBase64(file));
    return assetCache.get(file);
  }

  function registerView() {
    // 视图资源按完整 URI 精确匹配，所以要逐个列出来
    const resources = {
      "pet://manifest": { mimeType: "application/json", read: async () => JSON.stringify(manifest) },
      "pet://state": { mimeType: "application/json", read: async () => JSON.stringify(snapshot()) },
    };
    for (const [id, clip] of Object.entries(manifest?.clips ?? {})) {
      resources[`pet://clip/${id}`] = { mimeType: "video/webm", read: async () => asset(clip.file) };
    }
    for (const [name, poster] of Object.entries(manifest?.posters ?? {})) {
      resources[`pet://poster/${name}`] = { mimeType: "image/webp", read: async () => asset(poster.file) };
    }

    ctx.views.register(VIEW_ID, {
      entry: "views/pet.html",
      tools: {
        get_state: {
          description: "桌宠当前的状态（动作、台词、会话状态、上下文占用、设置）",
          run: async () => ok(snapshot()),
        },
        react: {
          description: "让桌宠做一个动作",
          inputSchema: {
            type: "object",
            properties: { kind: { type: "string", enum: ["wave", "happy", "angry", "poke", "sleep", "wake", "egg", "zsign", "smug", "doxy", "thunder"] } },
            required: ["kind"],
          },
          run: async (args) => {
            react(args?.kind);
            return ok(snapshot());
          },
        },
        set_prefs: {
          description: "修改设置：autoSleepMinutes（分钟，0 表示不自动睡）、bubbles（是否显示台词）",
          inputSchema: {
            type: "object",
            properties: { autoSleepMinutes: { type: "number" }, bubbles: { type: "boolean" } },
          },
          run: async (args) => {
            applyPrefs(args);
            try {
              await ctx.settings.update({ values: { ...S.prefs } });
            } catch (e) {
              warn("settings.update failed", e);
            }
            bump();
            return ok(snapshot());
          },
        },
        request_access: {
          description: "向用户申请读取会话状态的授权",
          run: async () => {
            try {
              const res = await ctx.grants.request();
              await detectGrant("request_access");
              return ok({ granted: res?.granted ?? [] });
            } catch (e) {
              return fail(e);
            }
          },
        },
        check_update: {
          description: "立即检查插件是否有新版本（从 GitHub 公开发布清单读取）",
          run: async () => {
            const found = await io.checkUpdate?.();
            return ok({ update: snapshot().update, found: found || null });
          },
        },
        dismiss_update: {
          description: "忽略当前的新版本提醒",
          inputSchema: { type: "object", properties: { version: { type: "string" } } },
          run: async (args) => {
            dismissUpdate(args?.version);
            return ok({ update: snapshot().update });
          },
        },
      },
      resources,
      onDidOpen(view) {
        openViews.add(view);
        view.onDidClose(() => openViews.delete(view));
      },
    });
  }

  // ---------- 生命周期 ----------
  async function start() {
    try {
      manifest = JSON.parse(await io.readText("assets/manifest.json"));
    } catch (e) {
      ctx.log.error(`assets/manifest.json 读取失败: ${errText(e)}`);
      manifest = null;
    }

    registerView();
    ctx.commands.register("open", () => ctx.views.open(VIEW_ID));
    ctx.commands.register("poke", () => react("poke"));
    ctx.commands.register("sleep", () => sleep());
    ctx.commands.register("wake", () => wake());
    ctx.commands.register("check_update", async () => {
      const found = await io.checkUpdate?.();
      return found || { update: snapshot().update };
    });
    ctx.commands.register("connect", async () => {
      try {
        const res = await ctx.grants.request();
        await detectGrant("command:connect");
        return { granted: res?.granted ?? [] };
      } catch (e) {
        warn("grants.request failed", e);
        return { error: errText(e) };
      }
    });

    safe("env", () => {
      const applyLocale = (res) => {
        const next = String(res?.locale ?? "").toLowerCase().startsWith("en") ? "en" : "zh-CN";
        if (next === locale) return;
        locale = next;
        lastNavPatch = null;
        lastChip.clear();
        bump();
      };
      ctx.env.onDidChange(undefined, applyLocale, (e) => warn("env stream failed", e));
      ctx.env.get().then(applyLocale, (e) => warn("env.get failed", e));
    });

    safe("models", () => ctx.models.onDidGenerate(undefined, onGenerate, (e) => warn("generation stream failed", e)));
    safe("context", () =>
      ctx.context.onDidChange(undefined, (ev) => void refreshContext(ev?.sessionId), (e) => warn("context stream failed", e)),
    );
    safe("workbench", () => {
      ctx.workbench.onDidChange(undefined, onFocus, (e) => warn("workbench stream failed", e));
      ctx.workbench.visibleSessions().then(onFocus, (e) => warn("visibleSessions failed", e));
    });

    try {
      const values = (await ctx.settings.get())?.values ?? {};
      applyPrefs({ autoSleepMinutes: values.autoSleepMinutes, bubbles: values.bubbles });
    } catch (e) {
      warn("settings.get failed", e);
    }
    void detectGrant("startup");
    flushSlots();

    later(TICK_MS, function tick() {
      const minutes = S.prefs.autoSleepMinutes;
      if (!S.asleep && S.mode === "idle" && minutes > 0 && now() - S.lastActivityAt > minutes * 60_000) sleep();
      later(TICK_MS, tick);
    });

    void io.debugLog?.("activated", { version: ctx.extension.version, clips: manifest ? Object.keys(manifest.clips) : [] });
    ctx.log.info(`GLM 桌宠已启动（${manifest ? Object.keys(manifest.clips).length : 0} 个动画片段）`);
  }

  async function dispose() {
    disposed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    openViews.clear();
    assetCache.clear();
  }

  return { start, dispose, reportUpdate };
}
