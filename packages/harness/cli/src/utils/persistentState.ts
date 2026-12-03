/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage, runLogger } from '@qwen-code/core';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lockSync } from 'proper-lockfile';

// 【補足】このファイルの役割: ユーザーごとの小さな永続状態（~/.qwen/state.json）を読み書きする。
// 「ヒントを何回表示したか」「端末設定の案内を出したか」など、settings.json に置くほどではない
// UI の記憶を保存する。主な利用箇所: ui/hooks/useTips.ts、usePromptStash.ts、useVisibilityToggle.ts、
// useStartupWarningHistory.ts。
// 複数の qwen プロセスが同時に動いても値を壊さないよう、更新時は proper-lockfile でファイルロックを取る。
const STATE_FILENAME = 'state.json';

interface PersistentStateData {
  terminalSetupPromptShown?: boolean;
  shiftEnterKeyBindingInstalled?: boolean;
  optionAsMetaKeyInstalled?: boolean;
  tipsShown?: number;
  /** Times /btw was asked with a question; hides the /btw spinner tip once non-zero. */
  // 質問付きで /btw が呼ばれた回数。１回でもあれば /btw のスピナーのヒントを隠す。
  btwUseCount?: number;
  /** Set once the user has stashed a prompt or been shown the ctrl+s hint. */
  // ユーザーがプロンプトを一時保存したか、ctrl+s のヒントを表示した時点で設定する。
  promptStashHintShown?: boolean;
  focusUiEnabled?: boolean;
  startupWarningCounts?: Record<string, number>;
  // Add other persistent state keys here as needed
  // 必要に応じて他の永続状態のキーをここに追加する。
}

interface PersistentStateUpdate<T, R> {
  value: T;
  result: R;
}

// 【補足】読み込みは初回だけディスクから行い、以後はメモリのキャッシュを返す（遅延ロード）。
// 書き込みはロックを取って最新のディスク内容を読み直し、1 キーだけ差し替えて書き戻す。
export class PersistentState {
  private cache: PersistentStateData | null = null;
  private filePath: string | null = null;

  private getPath(): string {
    if (!this.filePath) {
      this.filePath = path.join(Storage.getGlobalConfigDir(), STATE_FILENAME);
    }
    return this.filePath;
  }

  private readFromDisk(): PersistentStateData {
    try {
      const filePath = this.getPath();
      if (fs.existsSync(filePath)) {
        const content = fs.readFileSync(filePath, 'utf-8');
        const parsed: unknown = JSON.parse(content);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as PersistentStateData)
          : {};
      }
    } catch (error) {
      runLogger.warn('Failed to load persistent state:', error);
    }
    return {};
  }

  private load(): PersistentStateData {
    if (!this.cache) {
      this.cache = this.readFromDisk();
    }
    return this.cache;
  }

  // 【補足】`K extends keyof PersistentStateData` は「K は状態のキー名のどれか」という制約付きジェネリクス。
  // 戻り値型 PersistentStateData[K] により、例えば get('tipsShown') の戻り値は number | undefined と推論される。
  get<K extends keyof PersistentStateData>(
    key: K,
  ): PersistentStateData[K] | undefined {
    return this.load()[key];
  }

  // 【補足】値を設定する。現在値と同じなら updater が undefined を返し、ファイル書き込みを省略する。
  set<K extends keyof PersistentStateData>(
    key: K,
    value: PersistentStateData[K],
  ): void {
    this.update(key, (current) =>
      current === value ? undefined : { value, result: true },
    );
  }

  /**
   * Atomically update one key against the latest state written by any CLI
   * process. The callback and disk write run under the same cross-process lock.
   * Lock contention and I/O failures are best-effort: no mutation is applied
   * and `undefined` is returned.
   */
  // どの CLI プロセスが書いた場合でもその最新状態を基に、１つのキーを
  // 不可分に更新する。コールバックとディスク書き込みを同じプロセス間ロックの下で行う。
  // ロック競合や入出力の失敗時は変更を適用せず、
  // `undefined` を返す。
  // 【補足】手順:
  //  1. state.json のディレクトリを用意し、lockSync() でロックを取る（retries: 0 なので取れなければ即諦める。
  //     stale: 10 秒以上更新の無いロックはクラッシュした残骸とみなして奪える）。
  //  2. ロック下でディスクから最新内容を読み、updater に現在値を渡す。undefined が返れば変更なし。
  //  3. 変更があれば JSON を書き戻してキャッシュも更新し、updater が返した result を呼び出し元に返す。
  //  4. 最後に必ずロックを解放（finally）。
  // 例: 回数のインクリメントを update('tipsShown', (n) => ({ value: (n ?? 0) + 1, result: ... })) のように書くと、
  // 他プロセスの加算を上書きで失うこと（lost update）を防げる。
  update<K extends keyof PersistentStateData, R>(
    key: K,
    updater: (
      current: PersistentStateData[K] | undefined,
    ) => PersistentStateUpdate<PersistentStateData[K], R> | undefined,
  ): R | undefined {
    const filePath = this.getPath();
    const dir = path.dirname(filePath);
    let release: (() => void) | undefined;

    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      release = lockSync(filePath, {
        realpath: false,
        retries: 0,
        stale: 10_000,
      });
    } catch (error) {
      runLogger.warn('Failed to lock persistent state:', error);
      return undefined;
    }

    try {
      const latest = this.readFromDisk();
      const update = updater(latest[key]);
      if (!update) {
        this.cache = latest;
        return undefined;
      }

      const next = { ...latest, [key]: update.value };
      fs.writeFileSync(filePath, JSON.stringify(next, null, 2));
      this.cache = next;
      return update.result;
    } catch (error) {
      runLogger.warn('Failed to update persistent state:', error);
      return undefined;
    } finally {
      try {
        release();
      } catch (error) {
        runLogger.warn('Failed to unlock persistent state:', error);
      }
    }
  }
}

// 【補足】プロセス内で共有するシングルトン。
export const persistentState = new PersistentState();
