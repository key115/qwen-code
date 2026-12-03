/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - ACP（Agent Client Protocol: エディタと AI エージェントをつなぐ JSON-RPC ベースのプロトコル）の
//   標準仕様には無い、Qwen 独自の拡張型（通知のペイロード、_meta の中身など）を定義する。
// - packages/vscode-ide-companion/src/services/acpConnection.ts（CLI との ACP 接続）、
//   qwenSessionUpdateHandler.ts（_meta の解釈）、types/connectionTypes.ts などから参照される。
// - Webview（ブラウザ側バンドル）からも import されるため、Node.js 専用の core パッケージには依存しない。
import type { Usage } from '@agentclientprotocol/sdk';

import type { ApprovalModeValue } from './approvalModeValueTypes.js';

// ---------------------------------------------------------------------------
// Private / Qwen-specific types (not part of ACP spec)
// 非公開 / Qwen 固有の型（ACP 仕様には含まれない）
// ---------------------------------------------------------------------------

// Default auth method for ACP authenticate requests.
// Value matches AuthType.USE_OPENAI from @qwen-code/qwen-code-core.
// Cannot import directly because this file is used in the webview bundle
// where core (Node.js-only) is excluded as external.
//
// 日本語
// ACP の authenticate リクエストで使う既定の認証方式。
// 値は @qwen-code/qwen-code-core の AuthType.USE_OPENAI と一致させている。
// このファイルは Webview のバンドルでも使われ、そこでは core（Node.js 専用）が外部扱いで
// 除外されているため、直接 import できない。
export const authMethod = 'openai';

/**
 * Authenticate update notification (Qwen extension, not ACP spec).
 * Sent by agent during the OAuth flow.
 *
 * 日本語
 * 認証更新通知（Qwen の独自拡張で、ACP 仕様ではない）。
 * OAuth フローの途中でエージェントが送ってくる。
 * 【補足】_meta.authUri はユーザーがブラウザで開くべき認可 URL。
 */
export interface AuthenticateUpdateNotification {
  _meta: {
    authUri: string;
  };
}

// 【補足】スラッシュコマンド実行結果の通知（info / error メッセージ）。チャット UI に表示される。
export interface SlashCommandNotification {
  sessionId: string;
  command: string;
  messageType: 'info' | 'error';
  message: string;
}

// 【補足】session/update 通知の `_meta` に載る Qwen 独自の付加情報。
// - usage / durationMs: トークン使用量と所要時間（UI のトークン表示に使う）
// - timestamp: イベント発生時刻（ミリ秒）
// - availableSkills / availableSkillDetails: 利用可能なスキルの一覧
// - source / stopReason / qwenDiscreteMessage: 通知系メッセージの識別（例: 'background_notification'）
// - backgroundTask: バックグラウンドタスクの状態
// すべて optional かつ null 許容なのは、CLI のバージョン差や送信元により欠けることがあるため。
// 解釈は packages/vscode-ide-companion/src/services/qwenSessionUpdateHandler.ts で行う。
export interface SessionUpdateMeta {
  usage?: Usage | null;
  durationMs?: number | null;
  timestamp?: number | null;
  availableSkills?: string[] | null;
  availableSkillDetails?: Array<{
    name: string;
    description?: string;
    body?: string;
    filePath?: string;
    level?: string;
    modelInvocable?: boolean;
  }> | null;
  source?: string | null;
  stopReason?: string | null;
  qwenDiscreteMessage?: boolean | null;
  // Set on the summary that older CLIs' MessageRewriteMiddleware emitted, so
  // consumers can distinguish the rewritten copy from the original chunk
  // (which carries the same qwenDiscreteMessage flag) and avoid persisting
  // both. Current CLIs no longer emit it.
  // 日本語
  // 古い CLI の MessageRewriteMiddleware が出していた要約に付くフラグ。同じ qwenDiscreteMessage フラグを
  // 持つ元のチャンクと書き換え版とを受け手が区別し、両方を保存しないようにするためのもの。
  // 現在の CLI はもう出さない。
  rewritten?: boolean | null;
  backgroundTask?: {
    taskId?: string;
    status?: string;
    kind?: string;
    toolUseId?: string;
  } | null;
}

export {
  ApprovalMode,
  APPROVAL_MODE_MAP,
  APPROVAL_MODE_INFO,
  getApprovalModeInfoFromString,
} from './approvalModeTypes.js';

// 【補足】承認モードの切り替え順（モードボタンをクリックするたびに次へ進む）:
// plan → default → auto-edit → auto → yolo → plan …
// `{ [k in ApprovalModeValue]: ... }` はマップ型（mapped type）で、全モードについてキーの定義を強制する。
export const NEXT_APPROVAL_MODE: {
  [k in ApprovalModeValue]: ApprovalModeValue;
} = {
  plan: 'default',
  default: 'auto-edit',
  'auto-edit': 'auto',
  auto: 'yolo',
  yolo: 'plan',
};

// Ask User Question types
// 「ユーザーへの質問」機能の型
// 【補足】エージェントが作業途中でユーザーに選択肢付きの質問をする（ask_user_question ツール）ときの
// リクエスト形式。connectionTypes.ts の onAskUserQuestion で受け取り、UI に質問ダイアログを出す。
export interface QuestionOption {
  label: string;
  description: string;
}

export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface AskUserQuestionRequest {
  sessionId: string;
  questions: Question[];
  metadata?: {
    source?: string;
  };
}
