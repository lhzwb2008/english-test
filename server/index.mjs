import 'dotenv/config';
import express from 'express';
import { getBot, listBots } from './qwen/botRegistry.mjs';
import { textModel } from './lib/prompts.mjs';
import filesRouter from './routes/files.mjs';
import chatRouter from './routes/chat.mjs';
import grammarRouter from './routes/grammar.mjs';
import requestLogsRouter from './routes/requestLogs.mjs';
import { killVideoWorkers, resumeInterruptedJobs } from './lib/grammarVideoPipeline.mjs';
import { requestLogMiddleware, pruneOldLogs } from './lib/requestLog.mjs';

const app = express();
const port = Number(process.env.QWEN_PROXY_PORT || 8787);

// 业务侧无需传 token：鉴权由服务器侧维护（内网/安全组限制访问来源），
// DASHSCOPE_API_KEY 也只在服务端持有，不对外暴露。
app.use(express.json({ limit: '2mb' }));
app.set('trust proxy', true);
app.use(requestLogMiddleware());

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    provider: 'qwen-omni-proxy',
    bots: listBots().map((b) => ({
      name: b.name,
      bot_id: b.bot_id,
      model: getBot(b.bot_id)?.model,
    })),
    endpoints: [
      'POST /v1/files/upload',
      'POST /v3/chat',
      'POST /v1/grammar/assess',
      'POST /v1/grammar/drill',
      'POST /v1/grammar/video  (knowledge | homework)',
      'GET /v1/grammar/video/:jobId',
      'GET /v1/grammar/video/:jobId/file',
      'POST /v1/request-logs/ingest  (图片批改等 Coze 请求副本)',
    ],
    text_model: textModel(),
  });
});

app.use('/v1/files', filesRouter);
app.use('/v3/chat', chatRouter);
app.use('/v1/grammar', grammarRouter);
app.use('/v1/request-logs', requestLogsRouter);

app.use((_req, res) => {
  res.status(404).json({ code: 4040, msg: 'not found' });
});

app.listen(port, () => {
  console.log(`[qwen-proxy] listening on http://127.0.0.1:${port}`);
  console.log('[qwen-proxy] bots:', listBots().map((b) => b.bot_id).join(', '));
  console.log('[qwen-proxy] text model:', textModel());
  for (const b of listBots()) {
    console.log(`[qwen-proxy] ${b.bot_id} -> ${getBot(b.bot_id)?.model}`);
  }
  pruneOldLogs();
  const base =
    process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${port}`;
  resumeInterruptedJobs(base);
});

// pm2 restart / 部署时会发 SIGINT/SIGTERM：先清掉视频 worker 再退出，避免孤儿进程
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    killVideoWorkers();
    process.exit(0);
  });
}
process.on('exit', killVideoWorkers);
