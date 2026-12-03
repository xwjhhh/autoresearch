export type IterationStatus = "draft" | "spec" | "implementing" | "verifying" | "review" | "approved" | "merging" | "merged" | "abandoned" | "anomaly";
export type IterationAction = "create" | "settings" | "sync" | "draft" | "confirm" | "implement" | "validate" | "approve" | "merge" | "abandon" | "preview" | "stopPreview" | "stop" | "feedback" | "revert" | "update" | "restore" | "packageUpdate" | "openInstaller" | "decideAgentApproval" | "trial" | "ask" | "forward" | "stopAsk";
export interface IterationVerification {
  id: number;
  sha: string;
  startedAt: string;
  result: "pending" | "success" | "failure" | "interrupted";
  steps: { name: string; command: string; durationMs: number; exitCode: number; logFile: string }[];
  screenshots: string[];
  error?: string;
  /** 在排队等其他任务的验证结束 */
  queued?: boolean;
}
export interface IterationTrial {
  sha: string;
  at: string;
  passed: boolean;
  items: { criterion: string; result: "pass" | "fail"; note: string }[];
  note: string;
  preview: { startedAt: string; realData: boolean };
}
export interface IterationMessage {
  id?: string;
  role: "user" | "agent" | "helper";
  text: string;
  at: string;
  attachments?: ChatAttachment[];
  /** "ask"：发给答疑 Agent 的消息，不直接进入主 Agent 的历史。 */
  channel?: "ask";
  /** 用户消息：转交主 Agent 的时间；答疑回答：本条已转交。 */
  forwarded?: string | boolean;
  /** 主 Agent 开始处理转交内容的时间。 */
  delivered?: string;
  replyTo?: string;
  /** 任务不再运行时，答疑 Agent 整理出的新任务需求。 */
  suggestion?: string;
  failed?: boolean;
}
export interface IterationTask {
  id: string;
  number?: number;
  title: string;
  description: string;
  criteria: string;
  status: IterationStatus;
  sha: string | null;
  base: string | null;
  branch?: string;
  issueUrl?: string;
  prUrl?: string;
  error?: string;
  pendingSync: number;
  freeze?: { hash: string; sha: string; at: string } | null;
  approval?: { sha: string; record: number; trial?: string } | null;
  trialItems: string[];
  previews?: { sha: string; startedAt: string; endedAt?: string; realData: boolean }[];
  trial?: IterationTrial | null;
  trials?: IterationTrial[];
  mergedSha?: string;
  installer?: { version: string; sha: string; checksum: string };
  revertTarget?: string;
  events?: { kind: "agent" | "verify"; text: string; at: string }[];
  attachments?: ChatAttachment[];
  pendingFeedback?: string[];
  messages: IterationMessage[];
  verifications: IterationVerification[];
  /** 其他任务合并后主线有更新，下一轮开始前会合入 */
  mainChanged?: { number?: number; title?: string; sha: string; at: string; conflict?: boolean } | null;
  /** 合入主线时的冲突，交给 Agent 在下一轮解决 */
  mergeConflict?: { mainHead: string; files: string[]; at: string } | null;
}
export interface IterationSnapshot {
  repository: { path: string; repository: string; head?: string; dirty?: boolean; main: string; mainHead?: string; updateMode?: "source" | "other" | "packaged"; commits?: { sha: string; title: string }[]; error?: string } | null;
  localUpdate?: { path: string; previous: string; target: string; backup: string } | null;
  updatePending?: boolean;
  installerVersion?: string;
  installerProgress?: string | null;
  updateError?: string | null;
  tasks: IterationTask[];
  retryLimit: number;
  runtime: "app-server" | "sdk";
  access?: "full" | "restricted";
  approvals: { id: string; taskId: string; kind: "command" | "patch" | "permissions"; title: string; detail: string }[];
  /** 各任务主 Agent 正在输出的内容 */
  streams: Record<string, string>;
  /** 绑定仓库、本地更新或恢复：独占操作 */
  active: IterationAction | null;
  /** 各任务正在运行的操作 */
  running: Record<string, IterationAction>;
  /** 正在排队的任务：等 Agent 名额或等验证 */
  waiting: Record<string, "agent" | "verify">;
  /** 同时运行的 Agent 上限 */
  parallel: number;
  asking?: string[];
  preview: { id: string; sha: string } | null;
}
import type { ChatAttachment } from "../../types";

