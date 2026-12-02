/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP セッションへ更新（SessionUpdate）を送る各エミッター
// （MessageEmitter / PlanEmitter / ToolCallEmitter）の共通抽象基底クラスを定義する。
// 送信処理そのものは SessionEmitterContext.sendUpdate（../types.ts）に委譲しており、
// エミッターは「コアのイベント → ACP の更新メッセージ」への変換だけを担う。
// 実際のコンテキストは Session.ts（ライブセッション）や SubAgentTracker.ts（サブエージェント）が渡す。
import type { SessionEmitterContext } from '../types.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';

/**
 * Abstract base class for all session event emitters.
 * Provides common functionality and access to session context.
 *
 * 日本語
 * すべてのセッションイベントエミッターの抽象基底クラス。
 * 共通機能とセッションコンテキストへのアクセスを提供する。
 */
export abstract class BaseEmitter {
  // 【補足】TypeScript の「パラメータプロパティ」構文。コンストラクタ引数に
  // `protected readonly` を付けると、Java でいうフィールド宣言＋代入が自動で行われる。
  constructor(protected readonly ctx: SessionEmitterContext) {}

  /**
   * Converts an ISO timestamp string or epoch ms to epoch ms number.
   * Returns undefined if the input is not a valid timestamp.
   *
   * 日本語
   * ISO 形式のタイムスタンプ文字列またはエポックミリ秒を、エポックミリ秒の数値へ変換する。
   * 有効なタイムスタンプでなければ undefined を返す。
   * 【補足】NaN / Infinity は Number.isFinite で弾く（不正な日付文字列は getTime() が NaN になる）。
   */
  protected static toEpochMs(ts?: string | number): number | undefined {
    if (typeof ts === 'number') {
      return Number.isFinite(ts) ? ts : undefined;
    }
    if (typeof ts === 'string') {
      const ms = new Date(ts).getTime();
      return Number.isFinite(ms) ? ms : undefined;
    }
    return undefined;
  }

  /** Sends a session update to the ACP client. （ACP クライアントへセッション更新を送信する） */
  protected async sendUpdate(update: SessionUpdate): Promise<void> {
    return this.ctx.sendUpdate(update);
  }

  /**
   * Gets the session ID.
   *
   * 日本語
   * セッション ID を取得する（TypeScript の getter。呼び出し側は `this.sessionId` とプロパティとして参照する）。
   */
  protected get sessionId() {
    return this.ctx.sessionId;
  }
}
