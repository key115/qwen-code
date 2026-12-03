/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'child_process';
import type {
  RequestPermissionRequest,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import type {
  AuthenticateUpdateNotification,
  AskUserQuestionRequest,
} from './acpTypes.js';

// 【補足】このファイルの役割:
// - CLI（エージェント）との ACP 接続層で使う型を定義する。
// - 利用箇所: packages/vscode-ide-companion/src/services/acpConnection.ts（CLI 子プロセスとの ACP 通信）、
//   qwenAgentManager.ts、daemonIdeConnection.ts（daemon 経由の接続）。

// 【補足】JSON-RPC で送信済み・応答待ちのリクエスト 1 件。応答が来たら resolve、エラーやタイムアウトで reject する。
// Promise の resolve/reject 関数を保存しておき、別のタイミング（応答受信時）に呼ぶための入れ物
// （Java の CompletableFuture を ID で管理するのに近い）。
export interface PendingRequest<T = unknown> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timeoutId?: NodeJS.Timeout;
  method: string;
}

// 【補足】プロンプト送信時の追加オプション。submittedPrompt はユーザーが実際に入力した文字列で、
// acpConnection.ts では `_meta['qwen.submittedPrompt']` として CLI に渡される
// （【推測】添付ファイル展開などで加工された本文とは別に、表示用の原文を残すため）。
export interface PromptSubmissionOptions {
  submittedPrompt?: string;
}

// 【補足】ACP 接続が CLI から受け取ったメッセージを上位層へ渡すためのコールバック。
// onPermissionRequest / onAskUserQuestion は Promise を返す点に注意: ユーザーが UI で
// 許可・選択するまで待ち、その結果（optionId など）を CLI への応答として返す。
export interface AcpConnectionCallbacks {
  onSessionUpdate: (data: SessionNotification) => void;
  onPermissionRequest: (data: RequestPermissionRequest) => Promise<{
    optionId: string;
  }>;
  onAuthenticateUpdate: (data: AuthenticateUpdateNotification) => void;
  onEndTurn: (reason?: string, source?: string) => void;
  onAskUserQuestion: (data: AskUserQuestionRequest) => Promise<{
    optionId: string;
    answers?: Record<string, string>;
  }>;
}

// 【補足】ACP 接続の状態。child は起動した CLI 子プロセス、pendingRequests はリクエスト ID → 応答待ち、
// nextRequestId は次に採番する JSON-RPC の ID、sessionId は現在の ACP セッション。
export interface AcpConnectionState {
  child: ChildProcess | null;
  pendingRequests: Map<number, PendingRequest<unknown>>;
  nextRequestId: number;
  sessionId: string | null;
  isInitialized: boolean;
}
