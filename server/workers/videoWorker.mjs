/**
 * 讲解视频 worker：在独立进程里跑完整流水线（分镜 → 画面 → TTS → ffmpeg → 上传）。
 * 流水线里有同步的 ffmpeg / SVG 渲染，放在 API 进程里会让所有接口卡住，所以单独进程。
 * 任务状态由流水线写盘，API 进程轮询磁盘读取。
 *
 * 由 grammarVideoPipeline.mjs 通过 child_process.fork 启动，参数走 IPC 消息。
 */
import 'dotenv/config';
import os from 'node:os';
import { runHomeworkVideoJob } from '../lib/grammarVideoPipeline.mjs';

// 降低优先级：CPU 紧张时让 API 进程先跑；子进程（ffmpeg）继承该优先级
try {
  os.setPriority(0, Number(process.env.VIDEO_WORKER_NICE ?? 10));
} catch {
  /* 无权限时忽略 */
}

process.once('message', async (msg) => {
  const { jobId, publicBaseUrl } = msg || {};
  if (!jobId) {
    process.exit(2);
  }
  try {
    await runHomeworkVideoJob(jobId, publicBaseUrl || '');
    process.exit(0);
  } catch (err) {
    // 把错误交给父进程统一落库
    process.send?.({ type: 'error', message: err?.message || String(err) }, () =>
      process.exit(1),
    );
  }
});

// 父进程消失（pm2 重启 / 崩溃）时自行退出，避免孤儿进程继续占 CPU
process.on('disconnect', () => process.exit(3));
