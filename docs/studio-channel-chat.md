# Studio 双向 Chat 渠道

钉钉、飞书和 Slack 的应用机器人可以在私聊中访问指定项目的已发布 Agent。用户可以提问，也可以在钉钉和飞书发送 `/status`、`/report`，或在 Slack 发送 `status`、`report`。改动定时任务、触发生产投递及批准修订仍须从 Studio 操作。日报投递使用独立连接。

## 配置项目绑定

1. 在 Studio 确认测试项目授权了在线的 Moon，目标 Agent 已发布。需要自然语言问答时，为该项目启用此 Moon 的模型访问。为测试账号授予项目成员资格。
2. 在 Cloudflare 的 **SoyaOS Worker** 新增 `STUDIO_CHAT_BINDINGS` 类型为 Secret。值为 JSON 对象，以随机 UUID 为键，每个测试应用使用独立的 UUID。一条 Slack 绑定示例如下，值全部需要替换。

   ```json
   {
     "05bb2270-c677-4840-98df-828942bef615": {
       "platform": "slack",
       "project": "484fcea8-0453-475d-b378-0aed2ddbe58d",
       "moon": "e32f7456-2f51-4864-ba76-29ea2f94f24b",
       "agent": "daily-report",
       "tenant": "TEXAMPLE",
       "app": "AEXAMPLE",
       "secret": "replace-with-signing-secret",
       "token": "replace-with-bot-token",
       "members": {"UEXAMPLE": "github:123456"}
     }
   }
   ```

3. 将测试应用的事件 URL 设为 `https://developer.soyaos.ai/moon/v1/channels/<绑定 UUID>`。保持每个 UUID 对应同一个项目、应用和机器人。更新账号映射时核对平台用户 ID 和其 GitHub 数字 ID。删除映射或撤销 Studio 项目访问都可以取消授权。

| 平台 | 事件与权限 | `tenant`、`app` 和凭据 | `members` 的键 |
| --- | --- | --- | --- |
| 钉钉 | 企业内部机器人，HTTP 接收，应用可供测试成员使用 | `tenant` 为企业 Corp ID，`secret` 为 AppSecret。机器人身份二选一，配置 `robotCode` 使用后台的 RobotCode，或配置 `app` 使用回调中的加密 `chatbotUserId`。仅匹配所选字段 | 附有本企业 `senderCorpId` 及 `senderStaffId` 时使用 `senderStaffId`。普通私聊只有加密发送者 ID 时使用 `sender:<senderId>` |
| 飞书 | 自建应用启用机器人，选择 HTTP 回调并订阅 `im.message.receive_v1`，授予 `im:message.p2p_msg:readonly` 和 `im:message:send_as_bot` | Tenant Key、App ID、`secret` 为 Verification Token、`token` 为 App Secret。若启用加密，提供 `encryptKey` | `open_id` |
| Slack | 启用 App Home 的 Messages Tab 并允许用户发送消息，订阅 `message.im`，授予 `im:history`、`chat:write`。私聊输入普通文本 `status` 或 `report` | Team ID、App ID、`secret` 为 Signing Secret、`token` 为 Bot User OAuth Token | Slack 用户 ID |

## 验证范围

普通 Worker 测试使用本地 D1、模拟 Moon 响应和模拟平台接口，覆盖三套认证、重复回调、线程和账号隔离、回复及权限拒绝。可运行 `npm run test:worker -- tests/channel-chat.worker.test.ts`。

真实回环使用获授权的测试应用和脱敏 Agent。先发送一条包含验收编号的问题，再发送钉钉或飞书的 `/status`，或 Slack 的 `status`，确认回复在对应私聊或线程。仅在另有授权的对照账号时，用未映射账号在钉钉或飞书发送 `/report`，或在 Slack 发送 `report`，应只收到权限提示。仅授权本人私聊时，未映射账号和群聊只用普通测试覆盖，单独标注为模拟结果。验收记录保存渠道、测试时间、脱敏验收编号和结果。

回调确认后在后台回复。相同事件 24 小时内只尝试处理一次，避免平台重试导致重复回复。回复失败时可发送一条新消息重试。历史仅保留最近两轮且最多 24 小时，过期记录由后续已认证回调清理。完整结果可在 Studio 取得。飞书和钉钉的单聊默认沿用私聊会话，Slack 按线程保留上下文。

## 平台资料

- [钉钉企业内部机器人回复](https://open-dingtalk.github.io/developerpedia/docs/learn/bot/appbot/reply/)
- [飞书事件订阅](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case)
- [Slack 私聊事件](https://docs.slack.dev/reference/events/message.im)
- [Slack 斜杠命令](https://docs.slack.dev/interactivity/implementing-slash-commands/)
