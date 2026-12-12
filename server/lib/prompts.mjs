import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_DIR = path.join(__dirname, '../prompts');

const cache = new Map();

/**
 * @param {string} filename
 * @returns {string}
 */
export function loadPrompt(filename) {
  if (cache.has(filename)) return cache.get(filename);
  const full = path.join(PROMPT_DIR, filename);
  const text = readFileSync(full, 'utf8');
  cache.set(filename, text);
  return text;
}

/**
 * @returns {string}
 */
export function textModel() {
  return process.env.QWEN_TEXT_MODEL || 'qwen4-35b-a3b';
}

/**
 * 语法接口 / 视频分镜用的思考设置。实测 Qwen4 关思考时长 JSON 合格率只有约 1/3，
 * 开 low 后全部合格。QWEN_TEXT_REASONING_EFFORT=off 可关闭（换回不支持该参数的旧模型时用）。
 * @returns {{ enableThinking: boolean, reasoningEffort?: 'low' | 'high' | 'xhigh' }}
 */
export function textThinking() {
  const v = (process.env.QWEN_TEXT_REASONING_EFFORT || 'low').toLowerCase();
  if (v === 'off' || v === '0' || v === 'false') return { enableThinking: false };
  return { enableThinking: true, reasoningEffort: v };
}

/**
 * @param {Record<string, unknown>} fields
 * @returns {string}
 */
export function buildUserPayload(fields) {
  const lines = ['请根据以下 JSON 输入完成任务，只输出要求的 JSON 结果：', ''];
  lines.push(JSON.stringify(fields, null, 2));
  return lines.join('\n');
}
