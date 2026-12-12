import OpenAI from 'openai';

let client = null;

function getClient() {
  if (client) return client;
  const apiKey = process.env.DASHSCOPE_API_KEY;
  if (!apiKey) {
    throw new Error('DASHSCOPE_API_KEY 未配置');
  }
  client = new OpenAI({
    apiKey,
    baseURL:
      process.env.DASHSCOPE_BASE_URL ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    timeout: Number(process.env.QWEN_TIMEOUT_MS || 180_000),
    maxRetries: 0,
  });
  return client;
}

/**
 * 调用 Qwen-Omni，仅输出文本
 * @param {{
 *   model: string,
 *   systemPrompt?: string | null,
 *   userText: string,
 *   audioBuffer: Buffer,
 *   audioFormat: string,
 *   onDelta?: (text: string) => void,
 * }} params
 */
export async function streamQwenText(params) {
  const openai = getClient();
  const base64 = params.audioBuffer.toString('base64');

  /** @type {import('openai').ChatCompletionMessageParam[]} */
  const messages = [];
  if (params.systemPrompt) {
    messages.push({ role: 'system', content: params.systemPrompt });
  }
  messages.push({
    role: 'user',
    content: [
      {
        type: 'input_audio',
        input_audio: {
          data: `data:;base64,${base64}`,
          format: params.audioFormat,
        },
      },
      { type: 'text', text: params.userText || '请根据音频内容完成任务。' },
    ],
  });

  const stream = await openai.chat.completions.create({
    model: params.model,
    messages,
    modalities: ['text'],
    stream: true,
    stream_options: { include_usage: true },
    // qwen3.8-omni 默认开思考：实测评分无提升、耗时翻倍，显式关闭
    enable_thinking: false,
    // 默认温度下约 25% 的请求会把学生的语法错误“订正”进转写（We plays → We play），
    // 低温后 8/8 如实保留。口语评测必须如实转写。
    temperature: Number(process.env.QWEN_AUDIO_TEMPERATURE ?? 0.2),
  });

  let fullText = '';
  /** @type {import('openai').CompletionUsage | null} */
  let usage = null;

  for await (const chunk of stream) {
    const delta = chunk.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta) {
      fullText += delta;
      params.onDelta?.(delta);
    }
    if (chunk.usage) usage = chunk.usage;
  }

  return { fullText, usage };
}

/**
 * 调用文本 Qwen（非 Omni），一次性返回完整文本。内部走流式（带重试），
 * 避免思考模式下长时间无响应。
 * @param {{
 *   model: string,
 *   systemPrompt?: string | null,
 *   userText: string,
 *   json?: boolean,
 *   temperature?: number,
 *   maxTokens?: number,
 *   timeoutMs?: number,
 *   enableThinking?: boolean,
 *   reasoningEffort?: 'low' | 'high' | 'xhigh',
 * }} params
 */
export async function completeQwenText(params) {
  /** @type {import('openai').ChatCompletionMessageParam[]} */
  const messages = [];
  if (params.systemPrompt) {
    messages.push({ role: 'system', content: params.systemPrompt });
  }
  messages.push({ role: 'user', content: params.userText });
  return streamQwenChat({
    model: params.model,
    messages,
    temperature: params.temperature ?? 0.4,
    jsonMode: params.json,
    enableThinking: params.enableThinking,
    reasoningEffort: params.reasoningEffort,
    maxTokens: params.maxTokens || 16_384,
    timeoutMs: params.timeoutMs || Number(process.env.QWEN_TIMEOUT_MS || 300_000),
  });
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * 通用文本/图片对话（Qwen4 等），内部始终流式取回，避免思考模式下非流式长时间无响应。
 * 只返回 content，不返回 reasoning_content。尚未产出任何内容时遇 429/5xx/网络错误重试 1 次。
 * @param {{
 *   model: string,
 *   messages: import('openai').ChatCompletionMessageParam[],
 *   enableThinking?: boolean,
 *   reasoningEffort?: 'low' | 'high' | 'xhigh',
 *   jsonMode?: boolean,
 *   temperature?: number,
 *   maxTokens?: number,
 *   timeoutMs?: number,
 *   onDelta?: (text: string) => void,
 * }} params
 */
export async function streamQwenChat(params) {
  const openai = getClient();
  const timeoutMs = Number(
    params.timeoutMs || process.env.QWEN_TEXT_TIMEOUT_MS || 600_000,
  );
  const body = {
    model: params.model,
    messages: params.messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: params.maxTokens || Number(process.env.QWEN_MAX_OUTPUT_TOKENS || 65_536),
    enable_thinking: params.enableThinking === true,
  };
  if (typeof params.temperature === 'number') body.temperature = params.temperature;
  if (params.enableThinking && params.reasoningEffort) {
    body.reasoning_effort = params.reasoningEffort;
  }
  if (params.jsonMode) body.response_format = { type: 'json_object' };

  for (let attempt = 0; ; attempt += 1) {
    let fullText = '';
    /** @type {import('openai').CompletionUsage | null} */
    let usage = null;
    try {
      const stream = await openai.chat.completions.create(body, {
        timeout: timeoutMs,
        maxRetries: 0,
        signal: AbortSignal.timeout(timeoutMs),
      });
      for await (const chunk of stream) {
        const delta = chunk.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) {
          fullText += delta;
          params.onDelta?.(delta);
        }
        if (chunk.usage) usage = chunk.usage;
      }
      return { fullText, usage };
    } catch (err) {
      const retryable =
        !fullText &&
        attempt === 0 &&
        (err?.status === undefined || RETRYABLE_STATUS.has(err.status)) &&
        err?.name !== 'TimeoutError';
      if (!retryable) throw err;
      console.warn('[qwen chat] 重试:', err?.message || err);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}
