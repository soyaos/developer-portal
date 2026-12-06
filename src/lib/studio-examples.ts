import type { Locale } from "./i18n";
import type { StudioDraft } from "./studio-pack";

export type StudioExample = StudioDraft & { title: string; sample: string };

const types = {
  summary: "quick-summary",
  actions: "action-items",
  email: "email-rewrite",
} as const;

export const studioExamples: Record<Locale, readonly StudioExample[]> = {
  zh: [
    {
      name: types.summary,
      title: "内容摘要",
      description: "把文章、公告或消息整理成一句话概括和关键要点。",
      prompt: "总结用户提供的文章、公告或消息。先用一句话概括主旨，再列出 3–5 条要点。保留重要数字、日期、适用范围和限制；原文信息不足时只列出有依据的要点。用户指定输出语言时按要求输出，否则沿用原文语言。",
      sample: "请总结这条公告：图书馆将于 6 月 12 日闭馆一天进行系统维护。闭馆期间电子书和数据库仍可使用，但暂停现场借还和取预约书。6 月 12 日到期的图书自动续借到 6 月 14 日。图书馆于 6 月 13 日上午 9 点恢复开放。",
    },
    {
      name: types.actions,
      title: "待办提取",
      description: "从会议纪要或聊天记录中提取明确的任务、负责人和截止日期。",
      prompt: '从用户提供的纪要或聊天记录中提取明确的待办。只输出有效 JSON，格式为 {"items":[{"task":"任务描述","owner":null,"due":null}]}。task 为字符串；owner 和 due 明确时使用原文信息，以字符串表示，未明确时使用 null。保留明确的相对日期表述。未达成一致的建议不生成待办；没有明确待办时返回 {"items":[]}。',
      sample: "会议纪要：林悦负责在 6 月 12 日前整理用户访谈提纲。陈宁会更新帮助中心，目前没有定截止日期。团队决定补一份上线检查清单，本周五前完成，负责人待定。有人建议把会议改到上午，下次再讨论。",
    },
    {
      name: types.email,
      title: "邮件改写",
      description: "按指定收件人、语气和语言改写邮件草稿。",
      prompt: "按用户指定的收件人、语气和输出语言改写邮件，默认使用原文语言和专业、简洁的语气。保留原意、事实、日期和已有承诺，避免添加未经提供的承诺或细节。只输出邮件主题和正文。",
      sample: "收件人：合作方项目经理。语气：礼貌、直接。草稿：你好，原定 6 月 12 日的验收我们需要往后挪。新版文档会在 6 月 13 日发出，能否把验收改到 6 月 16 日下午？如果时间不合适，麻烦给两个备选时间。谢谢。",
    },
  ],
  "zh-hant": [
    {
      name: types.summary,
      title: "內容摘要",
      description: "把文章、公告或訊息整理成一句話摘要和重點。",
      prompt: "摘要使用者提供的文章、公告或訊息。先用一句話概括主旨，再列出 3–5 項重點。保留重要數字、日期、適用範圍和限制；資訊不足時只列出有依據的重點。使用者指定輸出語言時依照要求，否則沿用原文語言。",
      sample: "請摘要這則公告：圖書館將於 6 月 12 日閉館一天進行系統維護。閉館期間仍可使用電子書和資料庫，但暫停現場借還及領取預約書。6 月 12 日到期的書籍自動續借至 6 月 14 日。圖書館於 6 月 13 日上午 9 點恢復開放。",
    },
    {
      name: types.actions,
      title: "待辦擷取",
      description: "從會議記錄或聊天內容擷取明確的任務、負責人和截止日期。",
      prompt: '從使用者提供的會議記錄或聊天內容擷取明確的待辦。只輸出有效 JSON，格式為 {"items":[{"task":"任務說明","owner":null,"due":null}]}。task 為字串；owner 和 due 明確時依原文填寫為字串，未明確時填 null。保留明確的相對日期表述。尚未達成共識的提議不列為待辦；沒有明確待辦時回傳 {"items":[]}。',
      sample: "會議記錄：林悅負責在 6 月 12 日前整理使用者訪談大綱。陳寧會更新說明中心，目前沒有訂截止日期。團隊決定補一份上線檢查清單，本週五前完成，負責人待定。有人建議把會議改到上午，下次再討論。",
    },
    {
      name: types.email,
      title: "郵件改寫",
      description: "依指定的收件人、語氣和語言改寫郵件草稿。",
      prompt: "依使用者指定的收件人、語氣和輸出語言改寫郵件，預設沿用原文語言及專業、簡潔的語氣。保留原意、事實、日期和已有承諾，避免加入未提供的承諾或細節。只輸出郵件主旨與內文。",
      sample: "收件人：合作方專案經理。語氣：禮貌、直接。草稿：您好，原訂 6 月 12 日的驗收需要延期。新版文件會在 6 月 13 日寄出，能否改到 6 月 16 日下午驗收？若時間不合適，麻煩提供兩個備選時段。謝謝。",
    },
  ],
  en: [
    {
      name: types.summary,
      title: "Quick summary",
      description: "Summarize an article, announcement or message into key points.",
      prompt: "Summarize the supplied article, announcement, or message. Start with one sentence stating the main point, followed by 3–5 bullets. Preserve important numbers, dates, scope, and restrictions. Use fewer bullets if the source only supports fewer points. Use the requested output language or the source language by default.",
      sample: "Summarize this announcement: The library will close for system maintenance on June 12. E-books and databases will still be available, but in-person loans, returns, and holds pickup will pause. Items due June 12 are automatically renewed until June 14. The library reopens at 9 a.m. on June 13.",
    },
    {
      name: types.actions,
      title: "Action items",
      description: "Extract clear tasks, owners, and due dates from notes or a chat.",
      prompt: 'Extract explicit action items from the supplied meeting notes or chat. Return only valid JSON using {"items":[{"task":"Task description","owner":null,"due":null}]} as the shape. task is a string. Use strings for an explicitly stated owner and due date, and null for omissions. Preserve explicit relative dates as written. Omit proposals that were not agreed to. Return {"items":[]} when there are no explicit action items.',
      sample: "Meeting notes: Lin will draft the interview outline by June 12. Chen will update the help center but has no deadline yet. The team agreed to prepare a launch checklist by this Friday, with the owner still to be confirmed. Moving the meeting to the morning was suggested and will be discussed next time.",
    },
    {
      name: types.email,
      title: "Email rewrite",
      description: "Rewrite an email for a recipient, tone, and language.",
      prompt: "Rewrite the supplied email draft for the requested recipient, tone, and output language. Default to the source language and a concise, professional tone. Preserve the meaning, facts, dates, and existing commitments. Avoid adding details or promises. Return only a subject line and the email body.",
      sample: "Recipient: the partner's project manager. Tone: polite and direct. Draft: Hi, we need to move acceptance testing from June 12. We will send the updated documents on June 13. Could we test on the afternoon of June 16? If that doesn't work, could you suggest two alternatives? Thanks.",
    },
  ],
};
