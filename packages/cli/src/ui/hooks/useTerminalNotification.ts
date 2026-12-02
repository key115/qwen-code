/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * React hook and context for writing raw escape sequences to the terminal,
 * bypassing Ink's stdout interception.
 *
 * Provides per-protocol notification helpers (iTerm2 / Kitty / Ghostty / Bell)
 * and terminal progress reporting.
 *
 * 日本語
 * 生のエスケープシーケンス（escape sequence）を、Ink による stdout の横取り（interception）を
 * 迂回して端末へ書き込むための React フックとコンテキスト。
 * プロトコル別の通知ヘルパー（iTerm2 / Kitty / Ghostty / ベル）と端末の進捗表示を提供する。
 */

// 【補足】このファイルの役割: デスクトップ通知用の OSC エスケープシーケンスを端末へ書き出す
// TerminalNotification オブジェクトを組み立てるファクトリ。
// 呼び出し元: ui/AppContainer.tsx が buildTerminalNotification(writeRaw) で生成し、
// ui/hooks/useAttentionNotifications.ts などが応答完了・承認待ちの通知に利用する。
// シーケンス文字列の生成は utils/osc.ts、フック由来シーケンスの検証は utils/terminalSequence.ts。
// 【注意: 実装との差異】上の英語コメントは「React フックとコンテキスト」「端末の進捗表示」を提供すると
// 書いているが、現在このファイルにあるのはファクトリ関数のみで、フック/コンテキスト
// （TerminalWriteContext）は存在しない。進捗表示は useTerminalProgress.ts が担当している。

import {
  BEL,
  wrapForMultiplexer,
  oscITerm2Notify,
  oscKittyNotify,
  oscGhosttyNotify,
} from '../../utils/osc.js';
import { emitTerminalSequence } from '../../utils/terminalSequence.js';

// ── Types ──────────────────────────────────────────────────────────
// ── 型定義 ──

type WriteRaw = (data: string) => void;

// 【補足】端末の種類ごとの通知メソッド群。どれを使うかは呼び出し側（services/notificationService.ts の
// sendNotification()）が utils/osc.ts の detectTerminal() の結果で選ぶ。
export interface TerminalNotification {
  notifyITerm2: (opts: { message: string; title?: string }) => void;
  notifyKitty: (opts: { message: string; title: string; id: number }) => void;
  notifyGhostty: (opts: { message: string; title: string }) => void;
  notifyBell: () => void;
  /** Validate and emit a hook-provided terminal escape sequence. （フック（ユーザー設定の hooks）が返した端末エスケープシーケンスを検証して出力する。許可されない内容なら false。） */
  writeTerminalSequence: (sequence: string) => boolean;
}

// ── Factory (no React context needed) ──────────────────────────────
// ── ファクトリ（React コンテキスト不要） ──

/**
 * Build a TerminalNotification object from a raw write function.
 * Useful when the caller already has stdout.write and does not need
 * (or cannot use) TerminalWriteContext (e.g. in AppContainer's body
 * before the provider is mounted in the JSX tree).
 *
 * 日本語
 * 生の書き込み関数から TerminalNotification オブジェクトを組み立てる。
 * 呼び出し側がすでに stdout.write を持っていて、TerminalWriteContext を必要としない
 * （または使えない）場合に便利（例: JSX ツリーにプロバイダーがマウントされる前の AppContainer 本体）。
 *
 * 【補足】wrapForMultiplexer は tmux / screen などの端末多重化ソフト（multiplexer）の内側で
 * 動いている場合に、シーケンスを外側の端末まで素通しさせるパススルー形式で包む。
 */
export function buildTerminalNotification(
  writeRaw: WriteRaw,
): TerminalNotification {
  return {
    notifyITerm2({ message, title }) {
      writeRaw(wrapForMultiplexer(oscITerm2Notify(title ?? '', message)));
    },
    notifyKitty({ message, title, id }) {
      for (const seq of oscKittyNotify(title, message, id)) {
        writeRaw(wrapForMultiplexer(seq));
      }
    },
    notifyGhostty({ message, title }) {
      writeRaw(wrapForMultiplexer(oscGhosttyNotify(title, message)));
    },
    notifyBell() {
      // Raw BEL — inside tmux this triggers tmux's bell-action (window flag).
      // Wrapping would make it opaque DCS payload and lose that fallback.
      // 生の BEL（\x07）を送る。tmux の内側ではこれが tmux の bell-action（ウィンドウのフラグ表示）を起動する。
      // パススルー用に包むと中身の見えない DCS ペイロードになり、このフォールバックが失われる。
      writeRaw(BEL);
    },
    writeTerminalSequence(sequence: string) {
      return emitTerminalSequence(sequence, writeRaw);
    },
  };
}
