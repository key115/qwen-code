/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tip history tracking — in-session cooldown and cross-session persistence.
 *
 * 日本語
 * ヒント（tip）表示履歴の管理 — セッション内のクールダウンと、セッションをまたいだ永続化。
 */

// 【補足】このファイルの役割: どのヒントをいつ表示したかを記録するクラス TipHistory を定義する。
// - セッション内: tipId → 最後に表示したときのプロンプト回数（メモリ上の Map）でクールダウン判定。
// - セッション横断: ~/.qwen/tip_history.json（Storage.getGlobalQwenDir() 配下）に
//   起動回数・ヒントごとの表示回数・最終表示時刻・/btw 使用回数を保存する。
// 利用元: tips/tipScheduler.ts の selectTip()（isCooledDown / getLastShown / recordShown）、
// tips/index.ts の getTipHistory() シングルトン。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/storage';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/atomicFileWrite';

// 【補足】永続化される 1 ヒント分の記録。totalShown = 累計表示回数、
// lastSessionTimestamp = 最後に表示した時刻（エポックミリ秒）。
interface TipHistoryEntry {
  totalShown: number;
  lastSessionTimestamp: number;
}

// 【補足】tip_history.json の全体構造。sessionCount = 起動回数、tips = tipId ごとの記録、
// btwUseCount = /btw の使用回数（`?` 付きなので省略可能なプロパティ。未使用なら JSON に出力しない）。
interface TipHistoryData {
  sessionCount: number;
  tips: Record<string, TipHistoryEntry>;
  btwUseCount?: number;
}

export class TipHistory {
  /** In-session tracking: tipId → prompt count when last shown （セッション内の追跡: tipId → 最後に表示したときのプロンプト回数） */
  private sessionShown: Map<string, number> = new Map();
  private data: TipHistoryData;
  private filePath: string;

  constructor(data: TipHistoryData, filePath: string) {
    this.data = data;
    this.filePath = filePath;
  }

  get sessionCount(): number {
    return this.data.sessionCount;
  }

  get btwUseCount(): number {
    return this.data.btwUseCount ?? 0;
  }

  // 【補足】/btw 使用回数を 1 増やして即座にディスクへ保存する（tips/index.ts の recordBtwUse() から呼ばれる）。
  recordBtwUse(): void {
    this.data.btwUseCount = this.btwUseCount + 1;
    this.persist();
  }

  /**
   * Check if a tip has cooled down enough to be shown again.
   *
   * 日本語
   * ヒントが再表示できるだけ十分にクールダウン（冷却期間）を経たかを判定する。
   * 【補足】このセッションで一度も表示していなければ常に true。表示済みなら
   * 「現在のプロンプト回数 − 最後に表示した回数」が cooldownPrompts 以上で true。
   * セッション横断の履歴はここでは見ない（再起動すればクールダウンはリセットされる）。
   */
  isCooledDown(
    tipId: string,
    cooldownPrompts: number,
    currentPromptCount: number,
  ): boolean {
    const lastShown = this.sessionShown.get(tipId);
    if (lastShown === undefined) return true;
    return currentPromptCount - lastShown >= cooldownPrompts;
  }

  /**
   * Get a recency score for LRU sorting. Lower = shown longer ago (or never).
   * Tips shown in this session get a high score (shown recently).
   * Tips never shown in this session fall back to cross-session
   * lastSessionTimestamp for true recency-based rotation.
   *
   * 日本語
   * LRU（Least Recently Used: 最も長く使われていないもの優先）ソート用の「最近度スコア」を返す。
   * 値が小さいほど表示されたのが古い（または一度も表示されていない）。
   * このセッションで表示されたヒントは高いスコア（最近表示された）になる。
   * このセッションで未表示のヒントは、セッション横断の lastSessionTimestamp にフォールバックし、
   * 本当の意味での最近度に基づくローテーションを実現する。
   */
  getLastShown(tipId: string): number {
    if (this.sessionShown.has(tipId)) {
      // Use a base larger than persisted epoch-millisecond timestamps so any
      // session-shown tip sorts after cross-session-only tips, while still
      // preserving prompt-count ordering within the current session.
      //
      // 日本語
      // 永続化されたエポックミリ秒のタイムスタンプより大きい基準値を使い、セッション内で表示済みの
      // ヒントが、過去セッションでのみ表示されたヒントより必ず後ろに並ぶようにする。
      // 同時に、現在のセッション内ではプロンプト回数の順序も保たれる。
      // 【補足】例: Number.MAX_SAFE_INTEGER (約 9e15) − 1,000,000 + プロンプト回数。
      // 現在時刻のエポックミリ秒は約 1.7e12 なので必ずこちらの方が大きい。
      return (
        Number.MAX_SAFE_INTEGER -
        1_000_000 +
        (this.sessionShown.get(tipId) ?? 0)
      );
    }
    // Use the persisted last-shown timestamp for cross-session recency
    // セッション横断の最近度として、永続化された最終表示タイムスタンプを使う
    return this.normalizeEntry(this.data.tips[tipId]).lastSessionTimestamp;
  }

  /**
   * Normalize a persisted tip entry so corrupted values cannot crash mutations.
   *
   * 日本語
   * 永続化されたヒント記録を正規化し、壊れた値があっても更新処理がクラッシュしないようにする。
   * 【補足】JSON はユーザーが手で編集できるため型が保証されない。引数を `unknown` で受け、
   * typeof などの実行時チェックで数値かつ有限（NaN/Infinity でない）な値だけを採用し、
   * それ以外は 0 に置き換える。`raw as Partial<...>` は型アサーション（Java のキャストに近いが
   * 実行時チェックは行われない）で、Partial は全プロパティを省略可能にするユーティリティ型。
   */
  private normalizeEntry(raw: unknown): TipHistoryEntry {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { totalShown: 0, lastSessionTimestamp: 0 };
    }
    const candidate = raw as Partial<TipHistoryEntry>;
    return {
      totalShown:
        typeof candidate.totalShown === 'number' &&
        Number.isFinite(candidate.totalShown)
          ? candidate.totalShown
          : 0,
      lastSessionTimestamp:
        typeof candidate.lastSessionTimestamp === 'number' &&
        Number.isFinite(candidate.lastSessionTimestamp)
          ? candidate.lastSessionTimestamp
          : 0,
    };
  }

  /**
   * Record that a tip was shown at the given prompt count.
   *
   * 日本語
   * 指定したプロンプト回数の時点でヒントを表示したことを記録する。
   * 【補足】セッション内 Map を更新し、永続データの累計表示回数と最終表示時刻を更新して即保存する。
   */
  recordShown(tipId: string, currentPromptCount: number): void {
    this.sessionShown.set(tipId, currentPromptCount);
    const entry = this.normalizeEntry(this.data.tips[tipId]);
    entry.totalShown++;
    entry.lastSessionTimestamp = Date.now();
    this.data.tips[tipId] = entry;
    this.persist();
  }

  /**
   * Persist history to disk.
   *
   * 日本語
   * 履歴をディスクに保存する。
   * 【補足】atomicWriteFileSync（packages/core の原子的書き込みユーティリティ）で一時ファイル経由で
   * 書き込み、書き込み途中のクラッシュでもファイルが壊れないようにしている。mode: 0o600 は所有者のみ
   * 読み書き可能、noFollow: true はシンボリックリンクを辿らずリンク自体を置き換える（リンク経由で別ファイルを
   * 上書きされる攻撃を防ぐ）指定。forceMode: true は既存ファイルの権限を引き継がず mode を強制適用する指定。
   */
  private persist(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      atomicWriteFileSync(this.filePath, JSON.stringify(this.data, null, 2), {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
    } catch {
      // Silently ignore write errors — tips are non-critical
      // 書き込みエラーは黙って無視する — ヒントは重要機能ではないため
    }
  }

  /**
   * Load history from disk, incrementing session count.
   *
   * 日本語
   * ディスクから履歴を読み込み、セッション回数をインクリメントする。
   * 【補足】処理の流れ:
   * 1. tip_history.json が存在すれば読み込んで JSON.parse する。
   * 2. sessionCount が数値のときだけ採用し、負数・非有限値は 0、小数は切り捨てる。
   *    btwUseCount は正の有限数のときだけスプレッド構文（`...`）でプロパティを追加する。
   * 3. 読み込み・パース失敗時は空の初期データから始める。
   * 4. sessionCount を +1 し、tips がオブジェクトでなければ空オブジェクトに置き換える。
   * 5. 直ちに persist() して、今回の起動を記録する。
   * 呼び出し元は tips/index.ts の getTipHistory()（1 セッションに 1 回だけ）。
   */
  static load(): TipHistory {
    const filePath = path.join(Storage.getGlobalQwenDir(), 'tip_history.json');
    let data: TipHistoryData = { sessionCount: 0, tips: {} };
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          typeof parsed.sessionCount === 'number'
        ) {
          data = {
            sessionCount:
              Number.isFinite(parsed.sessionCount) && parsed.sessionCount >= 0
                ? Math.floor(parsed.sessionCount)
                : 0,
            tips: parsed.tips ?? {},
            ...(typeof parsed.btwUseCount === 'number' &&
            Number.isFinite(parsed.btwUseCount) &&
            parsed.btwUseCount > 0
              ? { btwUseCount: Math.floor(parsed.btwUseCount) }
              : {}),
          };
        }
      }
    } catch {
      // Ignore read/parse errors — start fresh
      // 読み込み・パースのエラーは無視する — 新規状態から開始する
    }

    // Increment session count for this startup
    // 今回の起動の分だけセッション回数を増やす
    data.sessionCount++;
    data.tips =
      typeof data.tips === 'object' &&
      data.tips !== null &&
      !Array.isArray(data.tips)
        ? data.tips
        : {};

    const history = new TipHistory(data, filePath);
    history.persist();
    return history;
  }
}
