/**
 * GLM 桌宠 · ZCode 扩展入口（在 ZCode 的扩展宿主里运行，Node 环境）。
 *
 * 状态机、槽位和视图都在 pet-core.mjs 里；这里只负责把 Node 的文件系统、调试日志接进去。
 */
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createPet } from "./pet-core.mjs";

const DEBUG_MAX_BYTES = 256 * 1024; // 调试日志上限，超过后清空重来
// 版本检查：只从公开的 GitHub 发布清单读取，不需要令牌；检查失败一律静默，绝不影响桌宠本身
const UPDATE_URL = "https://raw.githubusercontent.com/yuannuo233/zcode-glm-pet/main/marketplace.json";
const UPDATE_DELAY_MS = 60_000; // 启动后延迟检查，避免拖慢激活
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 每 6 小时复查
let active = null;
let updateTimer = null;

/** 比较 a > b（点分数字版本号），只认纯数字段，异常输入一律返回 false。 */
function newer(a, b) {
  const na = String(a ?? "").split(".").map((x) => Number.parseInt(x, 10));
  const nb = String(b ?? "").split(".").map((x) => Number.parseInt(x, 10));
  if (na.some((n) => !Number.isFinite(n)) || nb.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const x = na[i] || 0, y = nb[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

export async function activate(ctx) {
  const root = ctx.extension.path;
  const current = ctx.extension?.version;
  let checkInFlight = null;
  const debug = createDebugLog(ctx.extension.dataPath);

  async function checkUpdate() {
    if (checkInFlight) return checkInFlight;
    checkInFlight = (async () => {
      try {
        const res = await fetch(`${UPDATE_URL}?t=${Date.now()}`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        const list = await res.json();
        const remote = list?.plugins?.find((p) => p?.source === "./glm-pet" || String(p?.name ?? "").includes("glm"));
        const version = remote?.version ?? list?.plugins?.[0]?.version;
        if (!version || !newer(version, current)) return null;
        active?.reportUpdate?.({ version, url: "https://github.com/yuannuo233/zcode-glm-pet" });
        await debug?.("update_available", { current, version });
        return { version, url: "https://github.com/yuannuo233/zcode-glm-pet" };
      } catch (e) {
        await debug?.("update_check_failed", { error: String(e?.message ?? e) });
        return null;
      } finally {
        checkInFlight = null;
      }
    })();
    return checkInFlight;
  }

  const pet = createPet(ctx, {
    readText: (rel) => readFile(join(root, rel), "utf8"),
    readAssetBase64: async (file) => (await readFile(join(root, "assets", file))).toString("base64"),
    debugLog: debug,
    checkUpdate,
  });
  await pet.start();
  active = pet;

  // 延迟首检 + 定期复查；用 setInterval 而不是递归 timer，dispose 时统一清掉
  updateTimer = setTimeout(() => {
    void checkUpdate();
    const interval = setInterval(() => void checkUpdate(), UPDATE_INTERVAL_MS);
    updateTimer = interval;
  }, UPDATE_DELAY_MS);

  return pet;
}

export async function deactivate() {
  if (updateTimer) { clearTimeout(updateTimer); clearInterval(updateTimer); updateTimer = null; }
  const pet = active;
  active = null;
  if (pet) await pet.dispose();
}

/** 调试日志写到插件数据目录（按行 JSON）。装好之后排查“为什么没反应”全靠它。 */
function createDebugLog(dataPath) {
  if (!dataPath) return null;
  const file = join(dataPath, "debug.log");
  let bytes = -1;
  let queue = Promise.resolve();
  return (event, data = {}) => {
    const line = `${JSON.stringify({ t: new Date().toISOString(), event, ...data })}\n`;
    queue = queue.then(async () => {
      try {
        await mkdir(dataPath, { recursive: true });
        if (bytes < 0) bytes = await stat(file).then((s) => s.size, () => 0);
        if (bytes > DEBUG_MAX_BYTES) {
          await writeFile(file, "");
          bytes = 0;
        }
        await appendFile(file, line);
        bytes += line.length;
      } catch {
        /* 调试日志写不进去就算了 */
      }
    });
    return queue;
  };
}
