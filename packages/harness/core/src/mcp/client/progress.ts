/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP ツール呼び出し中にサーバーから届く進捗通知
// （notifications/progress）を、どのツール呼び出しのものかに対応付けて UI へ流す。
// 仕組み:
// 1. tools/mcp-tool.ts の callTool() がツール呼び出しごとに progressToken（UUID）を作り、
//    registerProgressToken() / registerIdleActivity() で登録する。
// 2. サーバーは同じ token を付けて進捗を送る。client/mcpClient.ts が受信して handleProgress() を呼ぶ。
// 3. handleProgress() は coreEvents.emitMcpProgress() でイベントを発行し、UI が進捗表示する。
// あわせて「アイドルタイムアウト（無応答による打ち切り）」の監視タイマーを、進捗が来るたびに
// リセット（touch）する。McpProgressTracker は mcpManager.ts でサーバーごとに 1 つ生成される。
import { coreEvents } from '../../utils/events.js';

/**
 * Interface for reporting progress from MCP tool calls.
 *
 * 日本語
 * MCP ツール呼び出しの進捗を報告するためのインターフェース。
 *
 * 【補足】`?` 付きのメソッドは実装が任意（オプショナル）。呼び出し側は `reporter.method?.()` の
 * 形で「実装されていれば呼ぶ」。token は MCP 仕様上 string または number のどちらか。
 * - registerProgressToken: token と、どのツール呼び出し（callId）・セッションのものかを紐付ける
 * - registerIdleActivity: token に無応答監視タイマー（idle watchdog）を紐付ける
 * - pauseIdleTimeouts / resumeIdleTimeouts: ユーザー入力待ち（elicitation）の間は監視を止める。
 *   elicitation.ts から呼ばれる。止めないと、ユーザーが考えている間にツールがタイムアウトする。
 */
export interface McpProgressReporter {
  registerProgressToken(
    token: string | number,
    callId: string,
    sessionId: string,
  ): void;
  registerIdleActivity?(
    token: string | number,
    idleActivity?: {
      touch(): void;
      pause(): void;
      resume(): void;
    },
  ): void;
  unregisterProgressToken(token: string | number): void;
  pauseIdleTimeouts?(): void;
  resumeIdleTimeouts?(): void;
  /** Receives an inbound progress notification for a registered token. （登録済み token 宛てに届いた進捗通知を受け取る） */
  handleProgress?(notification: {
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }): void;
}

// 【補足】token ごとの登録情報。owner（呼び出し元の特定情報）と idleActivity（監視タイマー）は
// 別々のタイミングで登録されるため、どちらも任意項目になっている。
type McpProgressRegistration = {
  owner?: { callId: string; sessionId: string };
  idleActivity?: {
    touch(): void;
    pause(): void;
    resume(): void;
  };
};

// 【補足】McpProgressReporter の標準実装。1 つの MCP サーバー（serverName）につき 1 インスタンス。
// `constructor(private readonly serverName: string) {}` は、引数と同名の private フィールドを
// 宣言・代入する TypeScript の省略記法（パラメータプロパティ）。
export class McpProgressTracker implements McpProgressReporter {
  private readonly registrations = new Map<
    string | number,
    McpProgressRegistration
  >();

  constructor(private readonly serverName: string) {}

  registerProgressToken(
    token: string | number,
    callId: string,
    sessionId: string,
  ): void {
    // 【補足】スプレッド構文で既存の登録内容（idleActivity など）を残したまま owner だけを上書きする。
    // 登録が無ければ `...undefined` は何も展開しないので新規作成になる。
    this.registrations.set(token, {
      ...this.registrations.get(token),
      owner: { callId, sessionId },
    });
  }

  registerIdleActivity(
    token: string | number,
    idleActivity?: McpProgressRegistration['idleActivity'],
  ): void {
    this.registrations.set(token, {
      ...this.registrations.get(token),
      idleActivity,
    });
  }

  unregisterProgressToken(token: string | number): void {
    this.registrations.delete(token);
  }

  handleProgress(notification: {
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }): void {
    const { progressToken, progress, total, message } = notification.params;
    const registration = this.registrations.get(progressToken);
    // 【補足】未登録（既に終了したツール呼び出しなど）の token の通知は無視する。
    if (!registration) return;

    // 【補足】進捗が来た＝サーバーは生きているので、無応答タイマーをリセットする。
    // owner が無い（セッションやコール文脈が取れなかった）場合は UI への通知は行わない。
    registration.idleActivity?.touch();
    if (registration.owner) {
      coreEvents.emitMcpProgress({
        ...registration.owner,
        serverName: this.serverName,
        progressToken,
        progress,
        total,
        message,
      });
    }
  }

  pauseIdleTimeouts(): void {
    for (const { idleActivity } of this.registrations.values()) {
      idleActivity?.pause();
    }
  }

  resumeIdleTimeouts(): void {
    for (const { idleActivity } of this.registrations.values()) {
      idleActivity?.resume();
    }
  }
}
