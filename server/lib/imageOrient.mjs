import { spawn } from 'node:child_process';
import { streamQwenChat } from '../qwen/client.mjs';

/**
 * 作业照片自动转正：横拍/倒拍的照片会让批改模型把题号行对错位（例题 0 当成第 1 组），
 * 送批前先用快模型判断朝向，再用 ffmpeg 旋转。
 *
 * 实测快模型判断「是否正向」「是否倒置」很准，但横拍时分不清顺/逆时针，
 * 所以横拍时把两个候选方向都转出来，各问一次「是否正向」再选。
 */

const ORIENT_MODEL = () => process.env.QWEN_ORIENT_MODEL || 'qwen3.8-flash';
const PROBE_MAX_SIDE = 1280;

const DIRECTION_PROMPT =
  '这是一张作业照片，可能被横着或倒着拍。观察页面上印刷英文文字的方向：文字是正常从左到右横排可读，还是竖着/倒着？' +
  '只输出 JSON：{"text_direction":"upright|rotated_90_clockwise|upside_down|rotated_90_counterclockwise"}。' +
  '说明：rotated_90_clockwise 指整页被顺时针转了 90°（文字从上往下读）；rotated_90_counterclockwise 指整页被逆时针转了 90°（文字从下往上读）。';

/** 顺时针旋转对应的 ffmpeg 滤镜 */
const ROTATE_FILTER = {
  90: 'transpose=1',
  180: 'hflip,vflip',
  270: 'transpose=2',
};

function runFfmpeg(input, filter) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-vf', filter,
      '-frames:v', '1',
      '-q:v', '2',
      '-f', 'image2',
      '-c:v', 'mjpeg',
      'pipe:1',
    ]);
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => {
      err += d;
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0 && out.length) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg 旋转失败: ${err.slice(-300)}`));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

const shrinkFilter = `scale=w=${PROBE_MAX_SIDE}:h=${PROBE_MAX_SIDE}:force_original_aspect_ratio=decrease`;

async function askDirection(jpeg) {
  const { fullText } = await streamQwenChat({
    model: ORIENT_MODEL(),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
          { type: 'text', text: DIRECTION_PROMPT },
        ],
      },
    ],
    temperature: 0,
    maxTokens: 60,
    timeoutMs: 30_000,
  });
  const m = fullText.match(/upright|rotated_90_clockwise|upside_down|rotated_90_counterclockwise/);
  return m ? m[0] : 'unknown';
}

/**
 * @param {Buffer} buffer 原图
 * @returns {Promise<{ buffer: Buffer, rotated: number }>} rotated 为顺时针旋转角度，0 表示未动
 */
export async function autoOrient(buffer) {
  const probe = await runFfmpeg(buffer, shrinkFilter);
  const dir = await askDirection(probe);
  if (dir === 'upright' || dir === 'unknown') return { buffer, rotated: 0 };

  let deg;
  if (dir === 'upside_down') {
    deg = 180;
  } else {
    const [cw, ccw] = await Promise.all([
      runFfmpeg(probe, ROTATE_FILTER[90]).then(askDirection),
      runFfmpeg(probe, ROTATE_FILTER[270]).then(askDirection),
    ]);
    if (cw === 'upright' && ccw !== 'upright') deg = 90;
    else if (ccw === 'upright' && cw !== 'upright') deg = 270;
    else deg = dir === 'rotated_90_clockwise' ? 270 : 90;
  }
  return { buffer: await runFfmpeg(buffer, ROTATE_FILTER[deg]), rotated: deg };
}

async function loadImage(url) {
  const m = url.match(/^data:image\/[\w+.-]+;base64,(.+)$/);
  if (m) return Buffer.from(m[1], 'base64');
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`下载图片失败 HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * 把 messages 里的图片（data URL 或 http(s) 链接）逐张转正（并行）。
 * 需要旋转时改为 data URL；任何一步失败都保留原图。
 * @param {object[]} messages OpenAI 格式
 * @returns {Promise<object[]>}
 */
export async function orientMessageImages(messages) {
  const tasks = [];
  const next = messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const content = msg.content.map((part) => {
      const url = part?.type === 'image_url' ? part.image_url?.url : null;
      if (typeof url !== 'string' || !/^(data:image\/|https?:\/\/)/.test(url)) return part;
      const copy = { ...part, image_url: { ...part.image_url } };
      tasks.push(
        loadImage(url)
          .then(autoOrient)
          .then(({ buffer, rotated }) => {
            if (!rotated) return;
            copy.image_url.url = `data:image/jpeg;base64,${buffer.toString('base64')}`;
            console.log(`[image-orient] 已顺时针旋转 ${rotated}°`);
          })
          .catch((err) => console.warn('[image-orient] 跳过:', err?.message || err)),
      );
      return copy;
    });
    return { ...msg, content };
  });
  await Promise.all(tasks);
  return next;
}
