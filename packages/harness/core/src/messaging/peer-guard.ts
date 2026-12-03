/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Drop reporting with rate limiting.
 *
 * A misbehaving or looping peer can generate drops as fast as it can write to a
 * socket. Logging each one unbounded would bury the log and cost more than the
 * drop itself, so identical (sender, reason) pairs are collapsed inside a time
 * window and the total number of reports per window is capped.
 *
 * 日本語
 * レート制限付きの「破棄（drop）」の報告。
 *
 * 不正動作やループに陥ったピアは、ソケットに書き込める速さで破棄を発生させうる。
 * 1 件ずつ無制限にログを出すとログが埋もれ、破棄そのものより高くつく。そこで同じ
 * （送信者, 理由）の組は時間窓（time window）の中でまとめ、窓あたりの報告総数にも上限を設ける。
 *
 * 【補足】このファイルの役割: 受信経路（inbound-policy.ts / uds-server.ts など）で
 * メッセージを捨てたときのデバッグログを、2 段階で間引くレポーター。
 *   1. 同じ（送信者, 理由）は 60 秒以内なら抑制して件数だけ数える
 *   2. 60 秒の窓ごとに最大 20 件まで。超えた分は次の窓の開始時にまとめて件数を出す
 */

import { runLogger } from '../utils/runLogger.js';

/** Suppression window for repeated reports. （繰り返しの報告を抑制する時間窓） */
export const DROP_REPORT_WINDOW_MS = 60_000;

/** Maximum distinct reports emitted per window. （1 つの窓で出力する、異なる報告の最大件数） */
export const MAX_DROP_REPORTS_PER_WINDOW = 20;

/** Bound on remembered (sender, reason) pairs. （記憶しておく（送信者, 理由）の組の上限。メモリの無制限な増加を防ぐ） */
export const MAX_TRACKED_DROP_KEYS = 256;

// 【補足】破棄の理由。loop-detected: 転送ループ、self-echo: 自分自身からのメッセージ、
// invalid-envelope / invalid-frame: 形式不正、refused: 受信ポリシーで拒否、oversized: サイズ超過、
// unknown-session: 宛先セッション不明。
export type PeerDropReason =
  | 'loop-detected'
  | 'self-echo'
  | 'invalid-envelope'
  | 'invalid-frame'
  | 'refused'
  | 'oversized'
  | 'unknown-session';

export interface PeerDrop {
  from: string;
  reason: PeerDropReason;
}

interface TrackedDrop {
  lastReportedAt: number;
  suppressed: number;
}

export interface PeerDropReporter {
  /**
   * @returns whether this drop was reported, or swallowed by the window.
   * （この破棄が報告されたか、時間窓によって握りつぶされたか）
   *
   * Callers use it to hang their own per-drop work off the same suppression —
   * reporting, in particular, which a looping peer could otherwise emit as fast
   * as it can write to a socket.
   *
   * 日本語
   * 呼び出し側はこの戻り値を使い、破棄ごとの自前の処理（特に報告）を同じ抑制にぶら下げる。
   * そうしないと、ループしているピアがソケットに書き込める速さでそれらを発生させてしまう。
   */
  report(drop: PeerDrop, now?: number): boolean;
  reset(): void;
}

// 【補足】クロージャ（closure）で状態（seen / windowStart 等）を隠蔽したオブジェクトを返すファクトリ。
// Java でいえば private フィールドを持つ匿名クラスのインスタンスを返すのに相当する。
// テストでは独立したインスタンスを作れるよう、関数として公開している。
export function createPeerDropReporter(): PeerDropReporter {
  const seen = new Map<string, TrackedDrop>();
  let windowStart = 0;
  let reportsInWindow = 0;
  let globallySuppressed = 0;

  return {
    report(drop: PeerDrop, now: number = Date.now()): boolean {
      // U+0000 as an escape, not as a literal byte: a literal one makes git treat
      // this whole source file as binary, so it stops appearing in diffs, in blame
      // and in `git add -p`. The key itself is byte-for-byte unchanged.
      // U+0000 はリテラルのバイトではなくエスケープで書く。リテラルの NUL を書くと git がこの
      // ソースファイル全体をバイナリ扱いし、diff・blame・`git add -p` に表示されなくなるため。
      // キーの値自体はバイト単位で同じ。
      // 【補足】NUL を区切りにするのは、送信者アドレスにも理由にも現れない文字で連結して衝突を避けるため。
      const key = `${drop.from}\u0000${drop.reason}`;
      const previous = seen.get(key);
      if (previous && now - previous.lastReportedAt < DROP_REPORT_WINDOW_MS) {
        previous.suppressed += 1;
        return false;
      }

      // 【補足】窓が切り替わったら、前の窓で抑制した件数をまとめて 1 行出してからカウンターをリセットする。
      if (now - windowStart >= DROP_REPORT_WINDOW_MS) {
        if (globallySuppressed > 0) {
          runLogger.debug(
            `[peer-guard] ${globallySuppressed} further drop(s) suppressed in the previous window`,
          );
        }
        windowStart = now;
        reportsInWindow = 0;
        globallySuppressed = 0;
      }

      if (reportsInWindow >= MAX_DROP_REPORTS_PER_WINDOW) {
        globallySuppressed += 1;
        return false;
      }
      reportsInWindow += 1;

      // Cheap LRU: Map preserves insertion order, so the first key is oldest.
      // 安価な LRU: Map は挿入順を保持するので、先頭のキーが最も古い。
      // 【補足】JavaScript の Map は Java の LinkedHashMap（挿入順）と同じ順序保証を持つ。
      if (seen.size >= MAX_TRACKED_DROP_KEYS) {
        const oldest = seen.keys().next();
        if (!oldest.done) seen.delete(oldest.value);
      }
      const suppressed = previous?.suppressed ?? 0;
      seen.set(key, { lastReportedAt: now, suppressed: 0 });

      const tail =
        suppressed > 0 ? ` (${suppressed} similar suppressed)` : '';
      runLogger.debug(
        `[peer-guard] Dropped message from ${drop.from}: ${drop.reason}${tail}`,
      );
      return true;
    },

    reset(): void {
      seen.clear();
      windowStart = 0;
      reportsInWindow = 0;
      globallySuppressed = 0;
    },
  };
}

/** Process-wide reporter used by the inbound path. （受信経路で使う、プロセス全体で共有のレポーター） */
export const peerDropReporter = createPeerDropReporter();
