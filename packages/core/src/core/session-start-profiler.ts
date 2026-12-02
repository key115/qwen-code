/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Storage } from '../config/storage.js';
import type { SessionStartSource } from '../hooks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isNodeError } from '../utils/errors.js';

// 【補足】このファイルの役割: セッション開始処理（チャットの起動・再開・圧縮後の再構築など）の各段階に
// かかった時間を計測し、環境変数 QWEN_CODE_PROFILE_SESSION_START=1 のときだけ JSONL ファイルに追記する
// 開発・診断用のプロファイラー。
// - 呼び出し元: packages/core/src/core/client.ts の startChat()（createSessionStartProfiler で生成し、
//   time()/timeSync() で各段階を包み、最後に finish() で記録を書き出す）。
// - 出力先: <ランタイム基底ディレクトリ>/session-start-perf/session-start-YYYY-MM-DD.jsonl
// - 無効時は何もしない disabledProfiler を返すため、呼び出し側は有効/無効を意識せず同じコードで書ける
//   （Null Object パターン）。
// - 計測や書き込みの失敗がセッション開始を妨げないよう、エラーはすべて握りつぶす設計。
// - シンボリックリンクを使ったファイル差し替え攻撃を防ぐため、ディレクトリ・ファイルの実体を検査し、
//   O_NOFOLLOW で開く。

// 【補足】プロファイラーを有効にする環境変数名（値が '1' のとき有効）。
export const SESSION_START_PROFILE_ENV = 'QWEN_CODE_PROFILE_SESSION_START';

const debugLogger = createDebugLogger('SESSION_START_PROFILER');

// 【補足】JSONL の 1 行として書き出される計測記録。stages は「段階名 → 合計ミリ秒」。
export interface SessionStartProfileRecord {
  timestamp: string;
  source: SessionStartSource;
  ok: boolean;
  sessionId?: string;
  /**
   * Wall-clock session start duration. The sum of `stages` can differ from
   * `totalMs` because some stages overlap and unmeasured code runs between
   * stages.
   *
   * 日本語
   * セッション開始にかかった実時間（wall-clock）。一部の段階は重なり合い、また段階と段階の間に
   * 計測されないコードも実行されるため、`stages` の合計は `totalMs` と一致しないことがある。
   */
  totalMs: number;
  stages: Record<string, number>;
  extraHistoryLength?: number;
  historyLength?: number;
  snapshotEntryCount?: number;
  deferredReminderCount?: number;
  failedStage?: string;
}

// 【補足】finish() に渡す結果情報（成功したか、履歴の件数などの付帯情報）。
export interface SessionStartProfileFinishAttrs {
  ok: boolean;
  extraHistoryLength?: number;
  historyLength?: number;
  snapshotEntryCount?: number;
  deferredReminderCount?: number;
}

// 【補足】プロファイラーの公開インターフェース。
//   time()    : 非同期（または同期）処理 fn を段階名 stage として計測し、その結果を Promise で返す
//   timeSync(): 同期処理版
//   finish()  : 計測を締めくくり記録を書き出す（2 回目以降は無視）
// `<T>` はジェネリクス。fn の戻り値型がそのまま time() の戻り値型になる（Java のジェネリックメソッドと同様）。
export interface SessionStartProfiler {
  readonly enabled: boolean;
  time<T>(stage: string, fn: () => T | Promise<T>): Promise<T>;
  timeSync<T>(stage: string, fn: () => T): T;
  finish(attrs: SessionStartProfileFinishAttrs): void;
}

// 【補足】生成オプション。now / getTimestamp / writeRecord はテストで差し替えるための注入点
// （依存性注入。省略時は performance.now()、new Date()、writeProfileRecord が使われる）。
interface SessionStartProfilerOptions {
  enabled?: boolean;
  sessionId?: string;
  now?: () => number;
  getTimestamp?: () => Date;
  writeRecord?: (record: SessionStartProfileRecord) => void;
}

// 【補足】ミリ秒を小数第 2 位に丸める。
function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

// 【補足】プロファイル JSONL を開くときの open(2) フラグ: 追記（O_APPEND）・無ければ作成（O_CREAT）・
// 書き込み専用（O_WRONLY）・シンボリックリンクを辿らない（O_NOFOLLOW）をビット OR で組み合わせる。
function getAppendProfileOpenFlags(): number {
  const constants = fs.constants;
  // Windows does not expose O_NOFOLLOW, so there the JSONL profile is opened
  // WITHOUT symlink protection — the lstat pre-check in
  // assertSafeExistingProfileFile is the guard that still rejects a planted link
  // before the open. That is a deliberate trade, not a no-loss fallback: the
  // previous behaviour threw here, refusing to profile on Windows at all, and
  // append-only startup diagnostics are not worth that. Key the trade on the
  // platform, not on the flag's presence: every other platform Node runs on
  // exposes O_NOFOLLOW, and `?? 0` alone would silently drop the hardening on
  // any future platform that lacked it for an unrelated reason.
  //
  // 日本語
  // Windows には O_NOFOLLOW が無いため、Windows ではプロファイル JSONL をシンボリックリンク保護
  // なしで開く。その場合でも、assertSafeExistingProfileFile の lstat による事前チェックが、
  // 仕掛けられたリンクを open の前に拒否するガードとして機能する。これは意図的なトレードオフであり、
  // 何も失わないフォールバックではない: 以前の挙動ではここで例外を投げ、Windows ではプロファイル
  // 自体を拒否していたが、追記するだけの起動診断にそこまでする価値は無い。判定はフラグの有無ではなく
  // プラットフォームで行う: Node が動く他のすべてのプラットフォームは O_NOFOLLOW を持っており、
  // `?? 0` だけで判定すると、将来無関係な理由でフラグを欠くプラットフォームが現れたときに
  // 防御が黙って外れてしまうため。
  const noFollow =
    process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0);
  return (
    (constants.O_APPEND ?? 0) |
    (constants.O_CREAT ?? 0) |
    (constants.O_WRONLY ?? 0) |
    noFollow
  );
}

// 【補足】出力ディレクトリが（シンボリックリンクではない）実ディレクトリであることを確認する。
// lstat はリンク自体の情報を返す（stat はリンク先を辿る）ので、リンクの検出に使える。
function assertSafeProfileDirectory(dir: string): void {
  const dirStat = fs.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('session-start profiler path must be a real directory');
  }
}

// 【補足】既存の出力ファイルが通常ファイル（シンボリックリンクではない）であることを確認する。
// ファイルがまだ無い（ENOENT）場合は問題なしとして戻り、他のエラーは呼び出し元へ再送出する。
function assertSafeExistingProfileFile(filePath: string): void {
  try {
    const fileStat = fs.lstatSync(filePath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error('session-start profiler path must be a real file');
    }
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return;
    }
    throw error;
  }
}

// 【補足】計測記録を JSONL ファイルに 1 行追記する既定の書き込み処理（同期 I/O）。
// 手順: 1) ディレクトリを所有者のみ（0o700）で作成し実ディレクトリか確認
//       2) 日付ごとのファイル名を決め、既存ファイルがリンクでないか確認
//       3) O_NOFOLLOW 付きで開き、開いた fd が通常ファイルか再確認（確認と使用の間の差し替え対策）
//       4) 権限を 0o600 にして JSON を 1 行追記し、flush してから閉じる
function writeProfileRecord(record: SessionStartProfileRecord): void {
  const dir = path.join(Storage.getRuntimeBaseDir(), 'session-start-perf');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Node does not expose a portable fd-relative append here; parent-directory
  // replacement is best-effort while O_NOFOLLOW protects the JSONL file itself.
  // Node にはここで使える移植性のある fd 相対の追記 API が無いため、親ディレクトリの差し替えへの
  // 対策はベストエフォートにとどまる。一方で JSONL ファイル自体は O_NOFOLLOW で保護される。
  assertSafeProfileDirectory(dir);
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort hardening on filesystems without POSIX chmod semantics.
    // POSIX の chmod の意味論を持たないファイルシステム向けのベストエフォートな強化（失敗は無視）。
  }
  // 【補足】timestamp は ISO 8601 文字列なので先頭 10 文字が YYYY-MM-DD（UTC の日付）になる。
  const filename = `session-start-${record.timestamp.slice(0, 10)}.jsonl`;
  const filePath = path.join(dir, filename);
  assertSafeExistingProfileFile(filePath);
  const fd = fs.openSync(filePath, getAppendProfileOpenFlags(), 0o600);
  // 【補足】try/finally でファイル記述子（fd）を必ず閉じる（Java の try-with-resources に相当）。
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error('session-start profiler path must be a real file');
    }
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Best-effort hardening; profiling output must not block startup.
      // ベストエフォートな強化。プロファイル出力が起動を妨げてはならない。
    }
    fs.appendFileSync(fd, Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'), {
      flush: true,
    });
  } finally {
    fs.closeSync(fd);
  }
}

// 【補足】無効時のプロファイラー（何も計測・記録しない Null Object）。fn をそのまま実行するだけ。
// time() は fn が同期的に例外を投げた場合も「拒否された Promise」に変換し、有効時の
// async 関数（例外は常に Promise の reject になる）と挙動を揃えている。
const disabledProfiler: SessionStartProfiler = {
  enabled: false,
  time<T>(_stage: string, fn: () => T | Promise<T>): Promise<T> {
    try {
      return Promise.resolve(fn());
    } catch (error) {
      return Promise.reject(error);
    }
  },
  timeSync<T>(_stage: string, fn: () => T): T {
    return fn();
  },
  finish(): void {},
};

// 【補足】有効時のプロファイラー実装。生成時刻（startMs）を起点に、段階ごとの所要時間を stages に累積する。
// 同名の段階が複数回計測された場合は時間が加算される（recordStage 参照）。
// 最初に失敗した段階名を failedStage に残し、finish() の記録に含める。
class EnabledSessionStartProfiler implements SessionStartProfiler {
  readonly enabled = true;
  private readonly source: SessionStartSource;
  private readonly now: () => number;
  private readonly getTimestamp: () => Date;
  private readonly writeRecord: (record: SessionStartProfileRecord) => void;
  private readonly sessionId: string | undefined;
  private readonly startMs: number;
  private readonly stages: Record<string, number> = {};
  private failedStage: string | undefined;
  private finished = false;

  // 【補足】options の型: `Required<Pick<...>>` で now / getTimestamp / writeRecord を必須にし、
  // `&`（交差型）で sessionId だけは任意のまま加えている。既定値の補完は createSessionStartProfiler() が行う。
  constructor(
    source: SessionStartSource,
    options: Required<
      Pick<SessionStartProfilerOptions, 'now' | 'getTimestamp' | 'writeRecord'>
    > &
      Pick<SessionStartProfilerOptions, 'sessionId'>,
  ) {
    this.source = source;
    this.now = options.now;
    this.getTimestamp = options.getTimestamp;
    this.writeRecord = options.writeRecord;
    this.sessionId = options.sessionId;
    this.startMs = this.now();
  }

  // 【補足】fn を実行し、成功・失敗にかかわらず finally で所要時間を記録する。
  // `return await fn()` と await を付けることで、fn の Promise が reject された場合も catch で捕捉できる。
  // `??=` は「左辺が null/undefined のときだけ代入」する演算子で、最初に失敗した段階だけを残す。
  async time<T>(stage: string, fn: () => T | Promise<T>): Promise<T> {
    const start = this.now();
    try {
      return await fn();
    } catch (error) {
      this.failedStage ??= stage;
      throw error;
    } finally {
      this.recordStage(stage, start, this.now());
    }
  }

  timeSync<T>(stage: string, fn: () => T): T {
    const start = this.now();
    try {
      return fn();
    } catch (error) {
      this.failedStage ??= stage;
      throw error;
    } finally {
      this.recordStage(stage, start, this.now());
    }
  }

  // 【補足】記録を組み立てて書き出す。二重呼び出しは finished フラグで無視する。
  // 任意項目は `...(cond ? { key } : {})` で値があるときだけ追加し、JSON に undefined のキーを出さない。
  finish(attrs: SessionStartProfileFinishAttrs): void {
    if (this.finished) {
      return;
    }
    this.finished = true;

    try {
      const record: SessionStartProfileRecord = {
        timestamp: this.getTimestamp().toISOString(),
        source: this.source,
        ok: attrs.ok,
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        totalMs: roundMs(this.now() - this.startMs),
        stages: { ...this.stages },
        ...(attrs.extraHistoryLength !== undefined
          ? { extraHistoryLength: attrs.extraHistoryLength }
          : {}),
        ...(attrs.historyLength !== undefined
          ? { historyLength: attrs.historyLength }
          : {}),
        ...(attrs.snapshotEntryCount !== undefined
          ? { snapshotEntryCount: attrs.snapshotEntryCount }
          : {}),
        ...(attrs.deferredReminderCount !== undefined
          ? { deferredReminderCount: attrs.deferredReminderCount }
          : {}),
        ...(this.failedStage ? { failedStage: this.failedStage } : {}),
      };

      this.writeRecord(record);
    } catch (error) {
      const code = isNodeError(error) ? error.code : undefined;
      try {
        debugLogger.debug('session-start-profiler write failed', {
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : undefined,
          ...(code ? { code } : {}),
        });
      } catch {
        // Recovery logging must not propagate into session creation.
        // 失敗時のログ出力自体のエラーも、セッション作成へ波及させてはならない。
      }
      // Profiling must never affect session creation.
      // プロファイリングがセッション作成に影響を与えることは決してあってはならない。
    }
  }

  // 【補足】段階の所要時間を累積加算する（同じ段階名が複数回呼ばれても合計になる）。
  private recordStage(stage: string, start: number, end: number): void {
    const previous = this.stages[stage] ?? 0;
    this.stages[stage] = roundMs(previous + end - start);
  }
}

// 【補足】プロファイラーを生成するファクトリー関数。options.enabled が指定されていなければ
// 環境変数 QWEN_CODE_PROFILE_SESSION_START === '1' で有効/無効を決める。
// 無効なら共有の disabledProfiler を返し、有効なら既定の時計・書き込み関数を補って生成する。
// 呼び出し元: packages/core/src/core/client.ts の startChat()。
export function createSessionStartProfiler(
  source: SessionStartSource,
  options: SessionStartProfilerOptions = {},
): SessionStartProfiler {
  const enabled =
    options.enabled ?? process.env[SESSION_START_PROFILE_ENV] === '1';
  if (!enabled) {
    return disabledProfiler;
  }

  try {
    debugLogger.debug('session-start-profiler enabled', { source });
  } catch {
    // Activation logging must not affect session startup.
    // 有効化を知らせるログ出力がセッション起動に影響してはならない。
  }

  return new EnabledSessionStartProfiler(source, {
    now: options.now ?? (() => performance.now()),
    getTimestamp: options.getTimestamp ?? (() => new Date()),
    writeRecord: options.writeRecord ?? writeProfileRecord,
    sessionId: options.sessionId,
  });
}
