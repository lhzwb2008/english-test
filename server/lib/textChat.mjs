/**
 * 文本 / 图片类 bot（学习计划、图片批改、知识点讲解、万能文本）的对话逻辑。
 * 对外协议与 Coze Chat v3 一致：
 *   - stream:true  → SSE
 *   - stream:false → POST /v3/chat 立即返回 in_progress，客户端轮询
 *                    /v3/chat/retrieve 与 /v3/chat/message/list（即 SDK 的 createAndPoll）
 */
import { streamQwenChat } from '../qwen/client.mjs';
import { getFile } from './fileStore.mjs';
import { genId, nowUnix } from './ids.mjs';
import { orientMessageImages } from './imageOrient.mjs';
import { parseJsonFromModel } from './jsonParse.mjs';
import { writeHomeworkSample } from './requestLog.mjs';

export class ChatInputError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {number} code Coze 风格业务码
   * @param {string} msg
   */
  constructor(status, code, msg) {
    super(msg);
    this.status = status;
    this.code = code;
  }
}

const IMAGE_EXT_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
};

function sniffImageMime(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return 'image/png';
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') {
    return 'image/webp';
  }
  if (buffer.length >= 4 && buffer.subarray(0, 3).toString() === 'GIF') return 'image/gif';
  if (buffer.length >= 2 && buffer.subarray(0, 2).toString() === 'BM') return 'image/bmp';
  return null;
}

function imageDataUrl(fileMeta) {
  const ext = (fileMeta.filename.split('.').pop() || '').toLowerCase();
  const mime =
    sniffImageMime(fileMeta.buffer) ||
    (fileMeta.mimetype?.startsWith('image/') ? fileMeta.mimetype : null) ||
    IMAGE_EXT_MIME[ext] ||
    'image/jpeg';
  return `data:${mime};base64,${fileMeta.buffer.toString('base64')}`;
}

/**
 * 把一条 additional_messages 的 content 转成 OpenAI 的 content。
 * @returns {{ content: string | object[], text: string, images: { filename: string, buffer: Buffer }[] }}
 */
function convertContent(msg) {
  const contentType = msg.content_type || 'text';
  if (contentType !== 'object_string') {
    const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
    return { content: text, text, images: [] };
  }
  let parts = msg.content;
  if (typeof parts === 'string') {
    try {
      parts = JSON.parse(parts);
    } catch {
      throw new ChatInputError(400, 4000, 'object_string content 不是合法 JSON 数组');
    }
  }
  if (!Array.isArray(parts)) {
    throw new ChatInputError(400, 4000, 'object_string content 必须是 JSON 数组');
  }
  const out = [];
  const images = [];
  const texts = [];
  for (const part of parts) {
    if (part?.type === 'text') {
      texts.push(part.text ?? '');
      out.push({ type: 'text', text: part.text ?? '' });
    } else if (part?.type === 'image' || part?.type === 'file') {
      if (part.file_id) {
        const meta = getFile(part.file_id);
        if (!meta) {
          throw new ChatInputError(
            404,
            4004,
            `file_id 不存在或已过期: ${part.file_id}`,
          );
        }
        const isImage =
          part.type === 'image' ||
          meta.mimetype?.startsWith('image/') ||
          sniffImageMime(meta.buffer);
        if (!isImage) {
          throw new ChatInputError(400, 4000, `file_id ${part.file_id} 不是图片，当前仅支持图片`);
        }
        images.push({ filename: meta.filename, buffer: meta.buffer });
        out.push({ type: 'image_url', image_url: { url: imageDataUrl(meta) } });
      } else if (part.file_url) {
        out.push({ type: 'image_url', image_url: { url: part.file_url } });
      } else {
        throw new ChatInputError(400, 4000, `${part.type} 缺少 file_id 或 file_url`);
      }
    } else if (part?.type === 'audio') {
      throw new ChatInputError(
        400,
        4000,
        '该 bot 不支持 audio 输入，请改用口语批改 / 万能音频 bot',
      );
    } else {
      throw new ChatInputError(400, 4000, `不支持的 object_string 类型: ${part?.type}`);
    }
  }
  return { content: out, text: texts.join('\n'), images };
}

/**
 * @param {object[]} additionalMessages
 * @param {string | null} systemPrompt
 * @returns {{ messages: object[], userText: string, images: { filename: string, buffer: Buffer }[] }}
 */
export function buildChatMessages(additionalMessages, systemPrompt) {
  if (!Array.isArray(additionalMessages) || additionalMessages.length === 0) {
    throw new ChatInputError(400, 4000, 'additional_messages 不能为空');
  }
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  let userText = '';
  const images = [];
  for (const msg of additionalMessages) {
    const role = msg?.role === 'assistant' ? 'assistant' : 'user';
    const converted = convertContent(msg);
    messages.push({ role, content: converted.content });
    if (role === 'user') {
      userText = converted.text;
      images.push(...converted.images);
    }
  }
  if (messages[messages.length - 1].role !== 'user') {
    throw new ChatInputError(400, 4000, '最后一条 additional_messages 必须是 user');
  }
  return { messages, userText, images };
}

/**
 * 固定 JSON 输出的 bot：去掉 Markdown 围栏 / 前后多余文字，保证 content 可直接 JSON.parse。
 * 解析不了则原样返回，便于排查。
 */
export function normalizeAnswer(bot, text) {
  if (bot.output !== 'json') return text;
  try {
    let parsed = parseJsonFromModel(text);
    // 部分模型（如 qwen4-max）会把顶层对象包成 [ {...} ]
    if (
      Array.isArray(parsed) &&
      parsed.length === 1 &&
      parsed[0] &&
      typeof parsed[0] === 'object' &&
      !Array.isArray(parsed[0]) &&
      !('id' in parsed[0])
    ) {
      parsed = parsed[0];
    }
    if (parsed && typeof parsed === 'object') return JSON.stringify(parsed);
  } catch {
    /* 保留原文 */
  }
  return text;
}

function isBlank(v) {
  return v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
}

function lastUserText(messages) {
  const msg = [...messages].reverse().find((m) => m.role === 'user');
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  return (msg.content || [])
    .filter((p) => p?.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

const NO_ANSWER = /^(未作答|空白|未填|没写|无|none|null|n\/a|[-—_]+)$/i;

function isUnanswered(v) {
  if (isBlank(v)) return true;
  const s = String(v).trim().replace(/^[（(]|[)）]$/g, '');
  return NO_ANSWER.test(s) || s.includes('未作答');
}

/**
 * 解析作业要求里的「选做」范围，如 `选做 P34： 第2题`、`选做：P28:第5题`、`选做：P7:11题`。
 * 只认带「题」字的大题号，避免把 `Unit11` 之类当成题号。
 * @returns {{ page: number | null, nums: Set<number> }[]}
 */
export function parseOptionalScope(userText) {
  const line = String(userText || '').match(/选做\s*[：:]?([^\n]*)/)?.[1];
  if (!line) return [];
  const seg = line.split('正确答案')[0];
  const scopes = [];
  const marks = [...seg.matchAll(/P\s*(\d+)/gi)];
  const parts = marks.length
    ? marks.map((m, i) => ({
        page: Number(m[1]),
        text: seg.slice(m.index + m[0].length, marks[i + 1]?.index ?? seg.length),
      }))
    : [{ page: null, text: seg }];
  for (const { page, text } of parts) {
    const nums = new Set();
    for (const g of text.matchAll(/第?\s*([\d\s、,，/\-–~～到至和及]+?)\s*题/g)) {
      for (const r of g[1].matchAll(/(\d+)(?:\s*[-–~～到至]\s*(\d+))?/g)) {
        const a = Number(r[1]);
        const b = r[2] ? Number(r[2]) : a;
        for (let n = a; n <= Math.min(b, a + 30); n += 1) nums.add(n);
      }
    }
    if (nums.size) scopes.push({ page, nums });
  }
  return scopes;
}

function isOptionalItem(id, scopes) {
  const m = String(id || '').match(/^P(\d+)-(\d+)(?:\D|$)/i);
  if (!m) return false;
  const page = Number(m[1]);
  const big = Number(m[2]);
  return scopes.some((s) => (s.page === null || s.page === page) && s.nums.has(big));
}

/**
 * 图片批改输出兜底：
 * - 去掉模型凭空多出的「空壳题」（标答、学生答案、讲解全空，例如把 7 个小题推测成 8、9 题）；
 * - 去掉「选做且学生未作答」的空（规则是选做不做不算错，模型偶尔仍判错输出）。
 * 必做空白题不受影响。
 */
export function cleanHomeworkItems(bot, content, userText = '') {
  if (!bot.prompt_file?.includes('image-homework')) return content;
  let obj;
  try {
    obj = JSON.parse(content);
  } catch {
    return content;
  }
  if (!obj || !Array.isArray(obj.items)) return content;
  const optional = parseOptionalScope(userText);
  let phantom = 0;
  let skipped = 0;
  const kept = obj.items.filter((it) => {
    if (!it || typeof it !== 'object') return true;
    if (isBlank(it.standard_answer) && isBlank(it.student_answer) && isBlank(it.explanation_zh)) {
      phantom += 1;
      return false;
    }
    if (it.is_correct !== true && isUnanswered(it.student_answer) && isOptionalItem(it.id, optional)) {
      skipped += 1;
      return false;
    }
    return true;
  });
  if (kept.length === obj.items.length) return content;
  console.warn(`[text-chat] ${bot.bot_id} 丢弃空壳题 ${phantom} 个、选做未作答 ${skipped} 个`);
  obj.items = kept;
  return JSON.stringify(obj);
}

/**
 * 检查固定 JSON 输出是否缺必填字段（模型偶发写完前半截就结束，如讲解漏掉 tts_script_zh）。
 * @returns {string | null} 缺失说明；通过返回 null
 */
function missingFields(bot, content) {
  const required = bot.required_fields;
  if (bot.output !== 'json' || !Array.isArray(required) || !required.length) return null;
  let obj;
  try {
    obj = JSON.parse(content);
  } catch {
    return '输出不是合法 JSON';
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '输出不是 JSON 对象';
  const missing = required.filter((k) => {
    const v = obj[k];
    return v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
  });
  return missing.length ? `缺少字段 ${missing.join(', ')}` : null;
}

/**
 * 调模型并返回规整后的答案。固定 JSON 的 bot 若缺必填字段，自动重试（最多 1 次），
 * 重试后仍缺则原样返回，由调用方按原有契约处理。流式场景只在首轮推送 delta。
 * @param {{
 *   bot: any,
 *   messages: object[],
 *   onDelta?: (t: string) => void,
 * }} p
 */
export async function runTextChat({ bot, messages: rawMessages, onDelta }) {
  const messages = bot.auto_orient ? await orientMessageImages(rawMessages) : rawMessages;
  let totalUsage = null;
  let last = null;
  const maxTry = Array.isArray(bot.required_fields) && bot.required_fields.length ? 2 : 1;
  for (let attempt = 1; attempt <= maxTry; attempt += 1) {
    const { fullText, usage } = await streamQwenChat({
      model: bot.model,
      messages,
      enableThinking: bot.enable_thinking === true,
      reasoningEffort: bot.reasoning_effort,
      jsonMode: bot.json_mode === true,
      temperature: bot.temperature,
      onDelta: attempt === 1 ? onDelta : undefined,
    });
    if (!fullText.trim()) throw new Error('模型返回为空');
    if (usage) {
      totalUsage = {
        prompt_tokens: (totalUsage?.prompt_tokens ?? 0) + (usage.prompt_tokens ?? 0),
        completion_tokens: (totalUsage?.completion_tokens ?? 0) + (usage.completion_tokens ?? 0),
        total_tokens: (totalUsage?.total_tokens ?? 0) + (usage.total_tokens ?? 0),
      };
    }
    const content = cleanHomeworkItems(bot, normalizeAnswer(bot, fullText), lastUserText(messages));
    last = content;
    const problem = missingFields(bot, content);
    if (!problem) return { content, usage: totalUsage };
    console.warn(`[text-chat] ${bot.bot_id} 第 ${attempt}/${maxTry} 次输出${problem}`);
  }
  return { content: last, usage: totalUsage };
}

export function mapUsage(usage) {
  return {
    token_count: usage?.total_tokens ?? 0,
    input_count: usage?.prompt_tokens ?? 0,
    output_count: usage?.completion_tokens ?? 0,
  };
}

/** 请求落盘（异步任务不在 HTTP 请求生命周期内，需单独写）。 */
export function logTextChat({ bot, botId, userText, images, answer, usage, error, startedAt }) {
  try {
    const parsed = (() => {
      try {
        return JSON.parse(answer);
      } catch {
        return answer;
      }
    })();
    writeHomeworkSample({
      kind: bot.prompt_file?.includes('image-homework')
        ? 'image_homework'
        : `text_chat_${bot.bot_id}`,
      bot_id: botId,
      user_text: userText,
      answer: error ? { error } : parsed,
      files: images,
      usage: mapUsage(usage),
      duration_ms: Date.now() - startedAt,
    });
  } catch (err) {
    console.warn('[text-chat] 落盘失败:', err?.message || err);
  }
}

// ---------- 异步任务（stream:false） ----------

const JOB_TTL_MS = Number(process.env.QWEN_CHAT_JOB_TTL_MS || 3_600_000);
/** @type {Map<string, any>} */
const jobs = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdMs > JOB_TTL_MS) jobs.delete(id);
  }
}, 60_000).unref?.();

export function getJob(chatId) {
  return jobs.get(chatId) || null;
}

/**
 * 创建并后台执行一次对话。
 * @param {{ bot: any, botId: string, conversationId: string, messages: object[], userText: string, images: any[] }} p
 */
export function startJob(p) {
  const chatId = genId('chat_');
  const job = {
    id: chatId,
    conversation_id: p.conversationId,
    bot_id: p.botId,
    created_at: nowUnix(),
    createdMs: Date.now(),
    status: 'in_progress',
    completed_at: null,
    usage: mapUsage(null),
    answer: null,
    messageId: genId('msg_'),
    last_error: null,
  };
  jobs.set(chatId, job);
  const startedAt = Date.now();
  runTextChat({ bot: p.bot, messages: p.messages })
    .then(({ content, usage }) => {
      job.answer = content;
      job.usage = mapUsage(usage);
      job.status = 'completed';
      job.completed_at = nowUnix();
      logTextChat({
        bot: p.bot,
        botId: p.botId,
        userText: p.userText,
        images: p.images,
        answer: content,
        usage,
        startedAt,
      });
    })
    .catch((err) => {
      console.error('[text-chat job error]', p.botId, err);
      job.status = 'failed';
      job.completed_at = nowUnix();
      job.last_error = { code: 5000, msg: err?.message || 'Qwen 调用失败' };
      logTextChat({
        bot: p.bot,
        botId: p.botId,
        userText: p.userText,
        images: p.images,
        answer: '',
        error: job.last_error.msg,
        startedAt,
      });
    });
  return job;
}

export function chatView(job) {
  const view = {
    id: job.id,
    conversation_id: job.conversation_id,
    bot_id: job.bot_id,
    created_at: job.created_at,
    status: job.status,
  };
  if (job.status === 'completed') {
    view.completed_at = job.completed_at;
    view.usage = job.usage;
  }
  if (job.status === 'failed') {
    view.failed_at = job.completed_at;
    view.last_error = job.last_error;
  }
  return view;
}

export function answerMessages(job) {
  if (job.status !== 'completed') return [];
  return [
    {
      id: job.messageId,
      conversation_id: job.conversation_id,
      bot_id: job.bot_id,
      chat_id: job.id,
      role: 'assistant',
      type: 'answer',
      content_type: 'text',
      content: job.answer,
      created_at: job.created_at,
      updated_at: job.completed_at,
    },
  ];
}
