/**
 * 每种模型自己的参数（运行模型的统一管理，residency.ts）：在显卡上占多少、用完留多久再关。
 * 方法是同一套，参数各配各的：占用大小差得多（2.7 GB 对 1.2 GB），以后加的模型照这里加一项。
 *
 * 显存占用是实测的（2026-12-05，RTX 5070 Ti 16 GB，DirectML）：整块卡在用的显存（任务管理器同一个数，gpuMemory.ts）
 * 加载前、加载后、跑完一批 8 张后的差，取最大的；读数随别的程序上下浮动 0.3～0.5 GB。
 * - PixAI 识别（fp16，每批 8 张）：加载 3.4 秒，+2.69 GB，跑完一批不再长；一张图推理 0.18 秒
 * - WD EVA02 旧图识别（每批 8 张）：加载 3.1 秒，+3.20 GB，跑完一批 +3.23 GB；一张 0.53 秒
 * - 姿势（动漫人物检测 + DWPose-L）：加载 1.3 秒，+0.60 GB，跑完 8 张 +1.19 GB（按画面里有几个人长）
 * 用完留多久：识别一直是 60 秒（用户 2026-12-05：保留 60 秒合适，8 GB 显存带 2K 屏寸土寸金），姿势对齐它，不常驻。
 */
export interface ModelProfile {
  /** 给人看的名字（日志、「显存不够」的提示） */
  label: string;
  /** 在显卡上大约占多少（字节） */
  vramBytes: number;
  /** 用完留多久再关（毫秒） */
  idleMs: number;
}

const GB = 1024 ** 3;
export const IDLE_MS = 60_000;

/** 识别模型（识别角色、画师补跑、补充姿势标签都用它）：按模型分 */
export function taggerProfile(repo: string): ModelProfile {
  if (/wd-eva02/i.test(repo)) return { label: '旧图识别模型', vramBytes: 3.25 * GB, idleMs: IDLE_MS };
  // PixAI 和以后加的识别模型：按 PixAI 量的算
  return { label: '识别模型', vramBytes: 2.7 * GB, idleMs: IDLE_MS };
}

export const POSE_PROFILE: ModelProfile = { label: '姿势模型', vramBytes: 1.2 * GB, idleMs: IDLE_MS };
