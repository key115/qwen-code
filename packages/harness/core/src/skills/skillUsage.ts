/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill ごとの使用回数と最終使用時刻をユーザーのグローバル設定
// ディレクトリの skill-usage.json に保存し、「よく・最近使う skill」のスコアを計算する。
// skillManager.ts の SkillManager（recordUsage() とスコア取得メソッド）から遅延生成されて使われ、skill 一覧の
// 並び順（ランキング）に影響する。

import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { Storage } from '../config/storage.js';
import { writeFileAtomic } from '../utils/fileWriteUtils.js';
import { runLogger } from '../utils/runLogger.js';

interface SkillUsageEntry {
  usageCount: number;
  lastUsedAt: number;
}

/** Local discovery history; lazy I/O, with at most one increment per skill/minute. （ローカルの使用履歴。I/O は必要になるまで行わず（遅延）、加算は skill ごとに 1 分あたり最大 1 回） */
export class SkillUsage {
  private entries?: Record<string, SkillUsageEntry>;
  private readonly lastRecordedAt = new Map<string, number>();

  constructor(
    private readonly filePath = path.join(
      Storage.getGlobalConfigDir(),
      'skill-usage.json',
    ),
  ) {}

  // 【補足】JSON ファイルを読み、形式が正しいエントリだけを残す。ファイルが無い（ENOENT）のは
  // 初回なので正常扱い、それ以外のエラーもデバッグログに出して空として扱う。
  private read(): Record<string, SkillUsageEntry> {
    try {
      const data: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
      return Object.fromEntries(
        Object.entries(data).filter(
          ([, entry]) =>
            entry &&
            Number.isFinite(entry.usageCount) &&
            entry.usageCount >= 0 &&
            Number.isFinite(entry.lastUsedAt),
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        runLogger.debug('[skills] Could not read usage history', error);
      }
      return {};
    }
  }

  // 【補足】スコア = 使用回数 × 減衰係数。減衰係数は半減期 7 日（7 日で 0.5 倍、14 日で 0.25 倍）、
  // ただし下限 0.1。例: 10 回使って最後が 7 日前ならスコア 5。
  // `??=` は「左辺が null/undefined のときだけ代入する」演算子で、初回呼び出し時にだけファイルを読む。
  // Object.hasOwn() は "__proto__" 等のプロトタイプ由来キーを誤って拾わないための判定。
  getScore(name: string, now = Date.now()): number {
    const entries = (this.entries ??= this.read());
    const entry = Object.hasOwn(entries, name) ? entries[name] : undefined;
    if (!entry) return 0;
    const days = (now - entry.lastUsedAt) / 86_400_000;
    return entry.usageCount * Math.max(0.5 ** (days / 7), 0.1);
  }

  // 【補足】使用を 1 回記録する。手順:
  //  1. 同じ skill を 1 分以内に記録済みならスキップ（連打による水増し防止）
  //  2. proper-lockfile でファイルロックを取る（複数の qwen プロセスが同時に書いても壊れないように）
  //  3. ロック中に最新内容を読み直して加算し、writeFileAtomic で原子的に書き込む
  //  4. finally で必ずロックを解放
  async record(name: string, now = Date.now()): Promise<void> {
    const last = this.lastRecordedAt.get(name);
    if (last !== undefined && now - last < 60_000) return;
    this.lastRecordedAt.set(name, now);
    try {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const release = await lockfile.lock(this.filePath, {
        realpath: false,
        retries: { retries: 3, minTimeout: 10, maxTimeout: 50 },
      });
      try {
        const entries = this.read();
        this.entries = {
          ...entries,
          [name]: {
            usageCount:
              (Object.hasOwn(entries, name) ? entries[name].usageCount : 0) + 1,
            lastUsedAt: now,
          },
        };
        await writeFileAtomic(this.filePath, JSON.stringify(this.entries));
      } finally {
        await release();
      }
    } catch (error) {
      // Ranking is advisory; a read-only config directory cannot block a skill.
      // ランキングは参考情報にすぎない。設定ディレクトリが読み取り専用でも skill の起動を妨げてはならない。
      runLogger.debug('[skills] Could not record usage history', error);
    }
  }
}
