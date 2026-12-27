// FORK 2026-12-24 — Simplified Chinese for texts the page builds with numbers, times and names.
// Every language has one module like this one (ui-patterns-<code>.ts) with THE SAME English patterns in THE SAME
// order (ui-lang.test.ts checks it) and its own words. A pattern a language leaves out keeps the English.
import type { UiPattern } from "./ui-translate.js";

/** Chinese uses a measure word with no singular/plural distinction. */
export const count = (n: string, unit: string): string => `${n} ${unit}`;

/** The effort levels a worker card names (EEG_STOPS labels). */
const EFFORT_LEVEL: Record<string, string> = {
  Auto: "自动",
  Min: "最低",
  Low: "低",
  Medium: "中",
  High: "高",
  xHigh: "极高",
  Max: "最高",
  "not reported": "未报告",
};

/** The senders system-notice.ts names on its badge, in Simplified Chinese. */
const SENDERS: Record<string, string> = {
  "the gateway": "网关",
  "the gateway · restart recovery": "网关 · 重启后恢复",
  "the gateway · subagent recovery": "网关 · 子代理恢复",
  "the gateway-restart skill": "gateway-restart 技能",
  "prefrontal · restart resume": "prefrontal · 重启后继续",
};

/**
 * Texts the page builds with numbers, times or names, which a dictionary key cannot hold (plurals, several
 * numbers). Tried after the exact dictionary and its {n}/{x} entries. The captured parts (names, model ids, times)
 * are kept as they are.
 */
export const PATTERNS_ZH_CN: readonly UiPattern[] = [
  {
    re: /^Reasoning \((\d+) steps?, (\d+) tool calls?\)$/,
    to: (m) => `推理（${count(m[1], "步")}，${count(m[2], "次工具调用")}）`,
  },
  { re: /^(\d+) items?$/, to: (m) => count(m[1], "项") },
  { re: /^Updated (\d{1,2}:\d{2}(?::\d{2})?)$/, to: (m) => `更新于 ${m[1]}` },
  { re: /^(\d+) thinking$/, to: (m) => `思考中：${m[1]} 个` },
  { re: /^(\d+) chats?$/, to: (m) => count(m[1], "个聊天") },
  { re: /^(\d+) calls?$/, to: (m) => count(m[1], "次调用") },
  { re: /^(\d+) tasks?$/, to: (m) => count(m[1], "项任务") },
  // The subject bars and folds (subject-groups.ts earlierWords, messagesWords, unreadWords and the focus line).
  { re: /^(\d+) messages?$/, to: (m) => count(m[1], "条消息") },
  {
    re: /^(\d+) earlier messages?$/,
    to: (m) => `更早的 ${count(m[1], "条消息")}`,
  },
  { re: /^(\d+) unread$/, to: (m) => `${m[1]} 条未读` },
  {
    re: /^dismissed · (\d+) messages?$/,
    to: (m) => `已搁置 · ${count(m[1], "条消息")}`,
  },
  {
    re: /^(\d+) interim messages?$/,
    to: (m) => count(m[1], "条过程消息"),
  },
  {
    // The composer's placeholder (area-tabs.ts composerPlaceholder): the agent's name, then the area's.
    re: /^Tell (.+?) what you need in (.+?)(…|\.\.\.)$/,
    to: (m) => `告诉${m[1] === "the agent" ? "代理" : ` ${m[1]}`}，你在 ${m[2]} 需要什么${m[3]}`,
  },
  {
    re: /^(\d+) models? worked on this turn$/,
    to: (m) => `本轮有 ${m[1]} 个模型参与`,
  },
  { re: /^Configured primary: (.+)$/, to: (m) => `主模型：${m[1]}` },
  {
    // The system-notice badge (app.ts, system-notice.ts KNOWN_SENDERS): a known sender is translated, any other kept.
    re: /^Automated message from (.+)$/,
    to: (m) => {
      const sender = Object.hasOwn(SENDERS, m[1]) ? SENDERS[m[1]] : m[1];
      return `自动消息 · 来自${/^[A-Za-z]/.test(sender) ? " " : ""}${sender}`;
    },
  },
  { re: /^(?:WORKERS|Workers) · (.+)$/, to: (m) => `执行代理 · ${m[1]}` },
  { re: /^and (\d+) more$/, to: (m) => `另有 ${m[1]} 项` },
  { re: /^(\d+) open · (\d+) asleep$/, to: (m) => `已打开 ${m[1]} 个 · 休眠中 ${m[2]} 个` },
  // Round 4: the docket (tasks-panel.ts folds, cardTime, "Show N more") and the subject count (subject-groups.ts).
  { re: /^Other open topics \((\d+)\)$/, to: (m) => `其他未结束的话题（${m[1]}）` },
  { re: /^(\d+) quiet topics?$/, to: (m) => `暂无动态的话题（${m[1]}）` },
  { re: /^Done earlier \((\d+)\)$/, to: (m) => `此前已完成（${m[1]}）` },
  { re: /^Cleared for you \((\d+)\)$/, to: (m) => `已自动清理（${m[1]}）` },
  { re: /^Dismissed \((\d+)\)$/, to: (m) => `已搁置（${m[1]}）` },
  { re: /^since (\d{1,2}:\d{2})$/, to: (m) => `${m[1]} 起` },
  { re: /^Show (\d+) more$/, to: (m) => `再显示 ${m[1]} 项` },
  { re: /^(\d+) more tasks?$/, to: (m) => `另有 ${count(m[1], "项任务")}` },
  {
    // "6 tasks · 2 open · 1 needs you" / "1 task · all open"; a part it does not know stays as it is.
    re: /^(\d+) tasks? · (.+)$/,
    to: (m) =>
      [
        count(m[1], "项任务"),
        ...m[2].split(" · ").map((p) => {
          if (p === "all open") return m[1] === "1" ? "未完成" : "全部未完成";
          const n = /^(\d+) (open|needs you)$/.exec(p);
          if (!n) return p;
          return n[2] === "open" ? count(n[1], "项未完成") : count(n[1], "项需你处理");
        }),
      ].join(" · "),
  },
  {
    // The worker card's effort words (tickets-rail.ts effortWords): "effort High", "last effort Medium".
    re: /^(last )?effort (Auto|Min|Low|Medium|High|xHigh|Max|not reported)$/,
    to: (m) => `${m[1] ? "上次思考强度" : "思考强度"}：${EFFORT_LEVEL[m[2]]}`,
  },
];
