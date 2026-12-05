/**
 * GLM 桌宠 · ZCode 扩展入口（在 ZCode 的扩展宿主里运行，Node 环境）。
 *
 * 状态机、槽位和视图都在 pet-core.mjs 里；这里只负责把 Node 的文件系统、调试日志接进去。
 */
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createPet } from "./pet-core.mjs";

const DEBUG_MAX_BYTES = 256 * 1024; // 调试日志上限，超过后清空重来
let active = null;

export async function activate(ctx) {
  const root = ctx.extension.path;
  const pet = createPet(ctx, {
    readText: (rel) => readFile(join(root, rel), "utf8"),
    readAssetBase64: async (file) => (await readFile(join(root, "assets", file))).toString("base64"),
    debugLog: createDebugLog(ctx.extension.dataPath),
  });
  await pet.start();
  active = pet;
}

export async function deactivate() {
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
