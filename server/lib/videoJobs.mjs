import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildObjectUrl, ossConfigured } from './ossUpload.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data/video-jobs');
const WORK_ROOT =
  process.env.GRAMMAR_VIDEO_WORK_DIR ||
  path.join('/tmp', 'homework-video');

/** @typedef {'queued'|'running'|'succeeded'|'failed'} JobStatus */
/** @typedef {'queued'|'script'|'slides'|'tts'|'compose'|'upload'|'done'} JobProgress */

/**
 * @typedef {object} VideoJob
 * @property {string} job_id
 * @property {JobStatus} status
 * @property {JobProgress} progress
 * @property {string} title
 * @property {string} knowledge_point
 * @property {Record<string, unknown>} input
 * @property {string|null} video_url
 * @property {string|null} video_path
 * @property {string|null} expires_at
 * @property {string|null} error
 * @property {string} created_at
 * @property {string} updated_at
 * @property {string|null} started_at
 * @property {string|null} finished_at
 * @property {string} work_dir
 */


function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(WORK_ROOT, { recursive: true });
}

function jobPath(jobId) {
  return path.join(DATA_DIR, `${jobId}.json`);
}

/**
 * 原子写：先写临时文件再 rename，读方（API 进程轮询）不会读到写了一半的 JSON。
 * 任务状态只以磁盘为准（不再缓存在内存），因为 API 进程与视频 worker 进程会各自读写。
 * @param {VideoJob} job
 */
function persist(job) {
  ensureDirs();
  const dest = jobPath(job.job_id);
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
  fs.renameSync(tmp, dest);
}

/**
 * @param {string} jobId
 * @returns {VideoJob | null}
 */
export function getJob(jobId) {
  // job_id 由本服务生成（vid_ + 十六进制）；拒绝其它形态，避免被拼成目录外路径
  if (!/^vid_[a-f0-9]{8,40}$/.test(String(jobId))) return null;
  const p = jobPath(jobId);
  // 极小概率读到 rename 瞬间的空档，重试一次
  for (let i = 0; i < 2; i += 1) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
    }
  }
  return null;
}

/**
 * @param {Record<string, unknown>} input
 * @param {string} title
 * @returns {VideoJob}
 */
export function createJob(input, title) {
  ensureDirs();
  const jobId = `vid_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const now = new Date().toISOString();
  const workDir = path.join(WORK_ROOT, jobId);
  fs.mkdirSync(workDir, { recursive: true });
  const label = String(title || '错题讲解').trim() || '错题讲解';

  /** @type {VideoJob} */
  const job = {
    job_id: jobId,
    status: 'queued',
    progress: 'queued',
    title: label,
    knowledge_point: label,
    input,
    video_url: null,
    video_path: null,
    expires_at: null,
    error: null,
    created_at: now,
    updated_at: now,
    started_at: null,
    finished_at: null,
    work_dir: workDir,
  };
  persist(job);
  return job;
}

/**
 * @param {string} jobId
 * @param {Partial<VideoJob>} patch
 * @returns {VideoJob | null}
 */
export function updateJob(jobId, patch) {
  const job = getJob(jobId);
  if (!job) return null;
  Object.assign(job, patch, { updated_at: new Date().toISOString() });
  persist(job);
  return job;
}

/**
 * 对外查询视图（不含内部路径与完整 input）
 * @param {VideoJob} job
 */
export function publicJobView(job) {
  let videoUrl = job.video_url;
  let expiresAt = null;
  // 成片是固定公网地址，查询时去掉历史签名参数
  if (job.oss_key && ossConfigured()) {
    try {
      const built = buildObjectUrl(job.oss_key);
      videoUrl = built.url;
      expiresAt = built.expires_at;
    } catch {
      /* 保留落库 URL */
    }
  }
  return {
    ok: true,
    job_id: job.job_id,
    status: job.status,
    progress: job.progress,
    title: job.title || job.knowledge_point,
    knowledge_point: job.title || job.knowledge_point,
    video_url: videoUrl,
    expires_at: expiresAt,
    error: job.error,
    created_at: job.created_at,
    updated_at: job.updated_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
  };
}

/**
 * 已生成的成片和任务记录保留，不按签名有效期或 48 小时删除。
 */
export function cleanupExpiredJobs() {}

export function videoWorkRoot() {
  return WORK_ROOT;
}
