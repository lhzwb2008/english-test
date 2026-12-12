# Coze → 自建代理 迁移说明（给调用方）

Coze 团队版已到期。原来走 `https://api.coze.cn` 的 4 个智能体，已迁到自建代理，**协议与 Coze Chat v3 一致**，请求体、响应体、`@coze/api` SDK 用法都不变。

## 一、你要改的只有 3 处

| 项 | 原来 | 现在 |
|---|---|---|
| `baseURL` | `https://api.coze.cn` | `http://101.201.237.149:8000` |
| `token` | `COZE_API_TOKEN` | **不校验**，SDK 要求非空，填任意字符串即可（如 `'unused'`） |
| `bot_id` | Coze 的数字 ID | **可以不改**，旧 ID 仍然有效；也可换成下表新 ID |

```javascript
import { CozeAPI } from '@coze/api';
const client = new CozeAPI({
  token: 'unused',
  baseURL: 'http://101.201.237.149:8000',
});
// 其余代码（files.upload / chat.createAndPoll / chat.stream）一行都不用改
```

### bot_id 对照

| 能力 | 旧 Coze ID（仍可用） | 新 ID | 调用方式 |
|---|---|---|---|
| 学习计划 | `7627028738093596712` | `qwen-plan-v1` | `createAndPoll` |
| 图片批改 | `7627028840921219091` | `qwen-image-homework-v1` | `files.upload` + `createAndPoll` |
| 知识点讲解 | `7638556864866795539` | `qwen-knowledge-v1` | `createAndPoll` |
| 万能模型（文本） | `7638850155068391439` | `qwen-universal-text-v1` | `createAndPoll` |
| 口语评测 | `7627028747031642150`（Coze 旧版） | `qwen-oral-v1` | `files.upload` + `chat.stream`（本来就在代理上） |
| 万能模型（音频） | 无 | `qwen-universal-audio-v1` | 同口语 |

口语评测和万能音频**本来就在这个代理上**，地址和调用方式不变，无需任何改动。

## 二、需要注意的行为差异

1. **耗时与超时。** 下表是线上实测。`createAndPoll` 是轮询，不受 HTTP 超时影响；如果你自己封装了总超时，请按下表放宽。

   | 能力 | 实测耗时 |
   |---|---|
   | 学习计划 | 约 30–60 秒（实测 44–50 秒；任务池很大或要求排很长时更久） |
   | 图片批改 | 约 15–30 秒 |
   | 知识点讲解 | 约 25–35 秒 |
   | 万能文本 | 1–20 秒（取决于任务复杂度） |
   | 口语评测 | 约 8–20 秒（PET 标准偏长） |

   建议总超时 ≥ **5 分钟**。

2. **`file_id` 只存在代理内存里，1 小时过期，服务重启后失效。** 先 `files.upload` 再立刻对话，不要缓存 `file_id` 跨天复用。Coze 的 `file_id` 是持久的，这是行为差异。

3. **`chat_id` 同样只保留 1 小时，且服务重启会丢。** 轮询到 `404`（`code 4000`）说明任务丢失，需要**整个请求重发**。重发是安全的（无副作用）。

4. **不保存会话历史。** 每次请求相互独立。传了 `conversation_id` 会原样回显，但不会带上之前的对话。原先都是单轮调用，不受影响。

5. **输出格式。** 固定 JSON 的三个智能体（学习计划、图片批改、知识点讲解）现在保证 `content` 是**不带 Markdown 围栏的纯 JSON**，直接 `JSON.parse` 即可。原来“截取首个 `{` 到末尾 `}`”的兜底代码可以保留，不会有副作用。

6. **模型换了，输出内容会有细微差别。** 字段结构（schema）不变，Prompt 没改。但同一份输入的措辞、学习计划的具体排法会和 Coze 时期不完全相同。**上线前请用你们的真实数据回归一遍。**
   - 学习计划：`sourceRef` 已验证全部落在 `system_task_pool` 内。若档案里写了“每周六上课”，模型有时按周六排 14 周，有时按连续 14 天排，两种都符合 Prompt。**如需连续排课，请在入参里写明“连续学习，不隔天”。**
   - 图片批改：`items[].id` 格式、`passages[]`、作文 `composition` 结构不变。

7. **并发。** 服务是单进程。讲解视频生成期间（约 2–3 分钟）会短暂占满进程，同机其他接口可能出现数秒延迟。**请不要在对延迟敏感的批改高峰期批量提交视频任务。**

## 三、调用方需要自查的事

- **调用方必须是服务端。** 代理没有 CORS 头，浏览器里直接调用会被拦截。如果现在有前端页面直接调 Coze，需要先让它经过你们自己的后端转发。
- **代理没有鉴权**，访问控制靠服务器安全组。请确认只放行你们后端的出口 IP，不要向公网开放。

## 四、验证你们是否迁移成功

1. 健康检查：`GET http://101.201.237.149:8000/health`，应返回 `status: ok`，并列出 6 个 bot 及其模型。
2. 用旧 `bot_id` 发一条最小请求：

```bash
curl -s -X POST http://101.201.237.149:8000/v3/chat \
  -H 'Content-Type: application/json' \
  -d '{"bot_id":"7638850155068391439","user_id":"u","stream":false,
       "additional_messages":[{"role":"user","content_type":"text","content":"仅输出 JSON {\"ok\":true}"}]}'
# → {"code":0,"data":{"id":"chat_…","conversation_id":"conv_…","status":"in_progress",…}}
# 之后轮询 POST /v3/chat/retrieve?conversation_id=…&chat_id=…  直到 status=completed
# 再 GET /v3/chat/message/list?conversation_id=…&chat_id=…  取 type=answer 的 content
```

## 五、其他接口（不受影响）

`/v1/grammar/assess`、`/v1/grammar/drill`、`/v1/grammar/video` 本来就在代理上，地址、入参、出参都不变。仅底层模型换了，详见 `GRAMMAR_API.md`。

## 六、回滚

Coze 已到期，没有回滚路径。代理侧如需回退模型，改服务器 `.env` 里的 `QWEN_*_MODEL` 后 `pm2 restart qwen-oral-proxy --update-env` 即可，调用方无感。
