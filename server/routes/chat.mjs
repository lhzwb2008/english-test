import { Router } from 'express';
import { getBot } from '../qwen/botRegistry.mjs';
import { streamQwenText } from '../qwen/client.mjs';
import { detectAudioFormat, getFile } from '../lib/fileStore.mjs';
import { genId, nowUnix } from '../lib/ids.mjs';
import { initSse, writeSseEvent } from '../lib/sse.mjs';
import {
  detectOralExamStandard,
  enrichOralExamRubricText,
  examStandardForcePrompt,
} from '../lib/oralExamEnrich.mjs';
import { setRequestLogExtra } from '../lib/requestLog.mjs';
import {
  ChatInputError,
  answerMessages,
  buildChatMessages,
  chatView,
  getJob,
  logTextChat,
  mapUsage as mapTextUsage,
  runTextChat,
  startJob,
} from '../lib/textChat.mjs';

const VERBATIM_TRANSCRIPT_RULE = `

---
# 转写铁律（最高优先级）
\`transcript\` 必须是**逐字听写**：学生说了什么就写什么，**包括所有语法错误、单复数错误、时态错误、用词错误和重复**。严禁把错误句子改成正确句子（例如学生说 "We plays football" 必须写 "We plays football"，不得写成 "We play football"）。你是在做**听写记录**，不是在润色。语法问题只能写进 \`language.grammar_issues\`，绝不能体现在 \`transcript\` 里。`;

const router = Router();

/**
 * 解析 additional_messages 中的 object_string
 * @returns {{ userText: string, audioFileId: string | null, hasAudio: boolean }}
 */
function parseObjectString(additionalMessages = []) {
  const userMsg =
    [...additionalMessages].reverse().find((m) => m.role === 'user') ||
    additionalMessages[additionalMessages.length - 1];

  if (!userMsg) {
    return { userText: '', audioFileId: null, hasAudio: false };
  }

  if (userMsg.content_type !== 'object_string') {
    return {
      userText: typeof userMsg.content === 'string' ? userMsg.content : '',
      audioFileId: null,
      hasAudio: false,
    };
  }

  let parts = [];
  try {
    parts = JSON.parse(userMsg.content);
  } catch {
    throw new Error('object_string content 不是合法 JSON 数组');
  }

  const textPart = parts.find((p) => p.type === 'text');
  const audioPart = parts.find((p) => p.type === 'audio');
  return {
    userText: textPart?.text ?? '',
    audioFileId: audioPart?.file_id ?? null,
    hasAudio: Boolean(audioPart),
  };
}

function mapUsage(usage) {
  if (!usage) {
    return {
      token_count: 0,
      input_count: 0,
      output_count: 0,
    };
  }
  return {
    token_count: usage.total_tokens ?? 0,
    input_count: usage.prompt_tokens ?? 0,
    output_count: usage.completion_tokens ?? 0,
  };
}

async function handleStreamChat(req, res, body) {
  const bot = getBot(body.bot_id);
  if (!bot) {
    return res.status(404).json({
      code: 4200,
      msg: `未知 bot_id: ${body.bot_id}`,
    });
  }

  let parsed;
  try {
    parsed = parseObjectString(body.additional_messages);
  } catch (err) {
    return res.status(400).json({
      code: 4000,
      msg: err.message,
    });
  }

  if (!parsed.hasAudio || !parsed.audioFileId) {
    return res.status(400).json({
      code: 4000,
      msg: '当前 Qwen 代理仅支持含 audio 的 object_string 请求',
    });
  }

  const fileMeta = getFile(parsed.audioFileId);
  if (!fileMeta) {
    return res.status(404).json({
      code: 4004,
      msg: `file_id 不存在或已过期: ${parsed.audioFileId}`,
    });
  }

  const conversationId =
    req.query.conversation_id || body.conversation_id || genId('conv_');
  const chatId = genId('chat_');
  const messageId = genId('msg_');
  const botId = body.bot_id;
  const createdAt = nowUnix();

  initSse(res);

  const chatBase = {
    id: chatId,
    conversation_id: conversationId,
    bot_id: botId,
    created_at: createdAt,
  };

  writeSseEvent(res, 'conversation.chat.created', {
    ...chatBase,
    status: 'created',
  });
  writeSseEvent(res, 'conversation.chat.in_progress', {
    ...chatBase,
    status: 'in_progress',
  });

  try {
    const audioFormat = detectAudioFormat(fileMeta.filename);
    const examHint = detectOralExamStandard(parsed.userText);
    const base = examHint
      ? `${bot.systemPrompt || ''}${examStandardForcePrompt(examHint)}`
      : bot.systemPrompt;
    // 实测：无此条时约 5% 的请求会把学生语法错误“订正”进转写，加上后 40/40 如实保留
    const systemPrompt = base ? `${base}${VERBATIM_TRANSCRIPT_RULE}` : base;

    const { fullText, usage } = await streamQwenText({
      model: bot.model,
      systemPrompt,
      userText: parsed.userText,
      audioBuffer: fileMeta.buffer,
      audioFormat,
      onDelta: (delta) => {
        writeSseEvent(res, 'conversation.message.delta', {
          id: messageId,
          conversation_id: conversationId,
          bot_id: botId,
          chat_id: chatId,
          role: 'assistant',
          type: 'answer',
          content_type: 'text',
          content: delta,
          created_at: createdAt,
          updated_at: nowUnix(),
        });
      },
    });

    const content = enrichOralExamRubricText(fullText, examHint);
    let answerJson = content;
    try {
      answerJson = JSON.parse(content);
    } catch {
      /* 保留原文 */
    }
    setRequestLogExtra(req, {
      kind: 'oral_chat',
      bot_id: botId,
      exam_hint: examHint,
      audio_file_id: parsed.audioFileId,
      audio_bytes: fileMeta.buffer?.length ?? 0,
      user_text: parsed.userText,
      usage: mapUsage(usage),
      answer: answerJson,
    });

    writeSseEvent(res, 'conversation.message.completed', {
      id: messageId,
      conversation_id: conversationId,
      bot_id: botId,
      chat_id: chatId,
      role: 'assistant',
      type: 'answer',
      content_type: 'text',
      content,
      created_at: createdAt,
      updated_at: nowUnix(),
    });

    writeSseEvent(res, 'conversation.chat.completed', {
      ...chatBase,
      status: 'completed',
      completed_at: nowUnix(),
      usage: mapUsage(usage),
    });
    writeSseEvent(res, 'done', '[DONE]');
    res.end();
  } catch (err) {
    console.error('[chat stream error]', err);
    setRequestLogExtra(req, {
      kind: 'oral_chat',
      bot_id: botId,
      error: err.message || 'Qwen 调用失败',
    });
    writeSseEvent(res, 'conversation.chat.failed', {
      ...chatBase,
      status: 'failed',
      last_error: {
        code: 5000,
        msg: err.message || 'Qwen 调用失败',
      },
    });
    writeSseEvent(res, 'error', {
      code: 5000,
      msg: err.message || 'Qwen 调用失败',
    });
    writeSseEvent(res, 'done', '[DONE]');
    res.end();
  }
}

function sendChatError(res, err) {
  if (err instanceof ChatInputError) {
    return res.status(err.status).json({ code: err.code, msg: err.message });
  }
  return res.status(500).json({ code: 5000, msg: err?.message || '内部错误' });
}

/** 文本 / 图片 bot：stream:true 走 SSE，stream:false 走异步任务 + 轮询。 */
async function handleTextChat(req, res, body, bot) {
  let built;
  try {
    built = buildChatMessages(body.additional_messages, bot.systemPrompt);
  } catch (err) {
    return sendChatError(res, err);
  }
  const conversationId =
    req.query.conversation_id || body.conversation_id || genId('conv_');
  const botId = body.bot_id;

  if (body.stream !== true) {
    const job = startJob({
      bot,
      botId,
      conversationId,
      messages: built.messages,
      userText: built.userText,
      images: built.images,
    });
    setRequestLogExtra(req, { kind: 'text_chat_create', bot_id: botId, chat_id: job.id });
    return res.json({ code: 0, msg: '', data: chatView(job) });
  }

  const chatId = genId('chat_');
  const messageId = genId('msg_');
  const createdAt = nowUnix();
  const startedAt = Date.now();
  const chatBase = {
    id: chatId,
    conversation_id: conversationId,
    bot_id: botId,
    created_at: createdAt,
  };
  initSse(res);
  writeSseEvent(res, 'conversation.chat.created', { ...chatBase, status: 'created' });
  writeSseEvent(res, 'conversation.chat.in_progress', { ...chatBase, status: 'in_progress' });
  const msgBase = {
    id: messageId,
    conversation_id: conversationId,
    bot_id: botId,
    chat_id: chatId,
    role: 'assistant',
    type: 'answer',
    content_type: 'text',
    created_at: createdAt,
  };
  try {
    const { content, usage } = await runTextChat({
      bot,
      messages: built.messages,
      onDelta: (delta) => {
        writeSseEvent(res, 'conversation.message.delta', {
          ...msgBase,
          content: delta,
          updated_at: nowUnix(),
        });
      },
    });
    logTextChat({
      bot,
      botId,
      userText: built.userText,
      images: built.images,
      answer: content,
      usage,
      startedAt,
    });
    writeSseEvent(res, 'conversation.message.completed', {
      ...msgBase,
      content,
      updated_at: nowUnix(),
    });
    writeSseEvent(res, 'conversation.chat.completed', {
      ...chatBase,
      status: 'completed',
      completed_at: nowUnix(),
      usage: mapTextUsage(usage),
    });
    writeSseEvent(res, 'done', '[DONE]');
    res.end();
  } catch (err) {
    console.error('[text-chat stream error]', botId, err);
    const msg = err?.message || 'Qwen 调用失败';
    logTextChat({
      bot,
      botId,
      userText: built.userText,
      images: built.images,
      answer: '',
      error: msg,
      startedAt,
    });
    writeSseEvent(res, 'conversation.chat.failed', {
      ...chatBase,
      status: 'failed',
      last_error: { code: 5000, msg },
    });
    writeSseEvent(res, 'error', { code: 5000, msg });
    writeSseEvent(res, 'done', '[DONE]');
    res.end();
  }
}

function findJob(req, res) {
  const job = getJob(String(req.query.chat_id || ''));
  if (!job) {
    res.status(404).json({
      code: 4000,
      msg: 'chat_id 不存在或已过期（代理重启或超过保留时间）',
    });
    return null;
  }
  return job;
}

// SDK createAndPoll 轮询用：POST /v3/chat/retrieve、GET /v3/chat/message/list
router.all('/retrieve', (req, res) => {
  const job = findJob(req, res);
  if (job) res.json({ code: 0, msg: '', data: chatView(job) });
});
router.get('/message/list', (req, res) => {
  const job = findJob(req, res);
  if (job) res.json({ code: 0, msg: '', data: answerMessages(job) });
});

router.post('/', async (req, res) => {
  const body = req.body || {};
  const { stream, additional_messages: additionalMessages } = body;

  const matched = getBot(body.bot_id);
  if (!matched) {
    return res.status(404).json({ code: 4200, msg: `未知 bot_id: ${body.bot_id}` });
  }
  if (matched.runtime === 'text') {
    return handleTextChat(req, res, body, matched);
  }

  let hasAudio = false;
  try {
    hasAudio = parseObjectString(additionalMessages).hasAudio;
  } catch (err) {
    return res.status(400).json({ code: 4000, msg: err.message });
  }

  if (hasAudio && stream !== true) {
    return res.status(400).json({
      code: 4000,
      msg: '含 audio 的消息必须使用 stream: true',
    });
  }

  if (stream === true) {
    return handleStreamChat(req, res, body);
  }

  return res.status(501).json({
    code: 5010,
    msg: '当前 Qwen 代理仅实现 stream: true 的音频对话',
  });
});

export default router;
