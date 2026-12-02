/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseLineTolerantWithIntegrity } from '../utils/jsonl-utils.js';
import {
  validateTranscriptRecord,
  type TranscriptRecordInput,
} from '../utils/transcript-records.js';

// 【補足】このファイルの役割: セッションがどの「実行エンジン（execution engine）」に
// 所有されているか（'legacy' か 'managed' か）を、トランスクリプト（JSONL）の
// `session_execution_engine` システムレコードから判定・検証する。
// - SessionExecutionEngineAccumulator: トランスクリプトを 1 行ずつ parseLine() に流し、
//   所有者・破損の有無を集計する。packages/core/src/services/session-transcript-reader.ts の
//   インデックス構築処理から使われる（スナップショットからの増分再開にも対応）。
// - assertSessionExecutionEngine(): packages/core/src/config/config.ts の
//   bindSessionExecutionEngine() などで、復元しようとするセッションが期待するエンジンの
//   所有物であることを保証する。
// - SESSION_EXECUTION_ENGINE_META_KEY: ACP の `_meta` に載せるキー
//   （packages/cli/src/acp-integration/acpAgent.ts、packages/acp-bridge で利用）。
// 別エンジンのセッションを誤って実行し、ログを混在・破損させないための安全装置。

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に相当するが、実体は単なる文字列。
export type SessionExecutionEngine = 'legacy' | 'managed';
export const SESSION_EXECUTION_ENGINE_META_KEY = 'qwen.session.executionEngine';

/**
 * One recovered physical record with the validation the accumulator already
 * ran for ownership tracking, so indexing callers do not validate it again.
 *
 * 日本語
 * 復元された物理レコード 1 件と、集計器が所有者追跡のためにすでに実行した検証結果の組。
 * インデックス作成側が同じ検証を二度行わずに済むようにする。
 * 【補足】value は JSON.parse した生の値、record は検証に通った場合の型付きレコード（失敗時 undefined）。
 */
export interface ValidatedTranscriptLineRecord {
  readonly value: unknown;
  readonly record: TranscriptRecordInput | undefined;
}

// 【補足】トランスクリプトに書かれる `session_execution_engine` レコードの systemPayload の形。
export interface SessionExecutionEnginePayload {
  version: 1;
  engine: SessionExecutionEngine;
}

// 【補足】判定時点のトランスクリプトファイルの識別情報（dev/ino = デバイス番号と inode 番号、
// size、更新時刻）。後でファイルが差し替え・追記されていないか比較するための目印。
export interface SessionExecutionSnapshot {
  filePath: string;
  dev: number;
  ino: number;
  size: number;
  lastUpdated: string;
}

// 【補足】判定結果。共通フィールド（sessionId, snapshot）と、status で分岐する
// 判別可能ユニオン（discriminated union）の交差型（`&`）。
// - status: 'verified' → engine が確定。recorded=false はレコードが無く 'legacy' と推定したことを示す。
// - status: 'unavailable' → reason に判定不能の理由（破損、所有者の矛盾など）。
// Java ならサブクラス 2 つで表すところを、`status` の値で型を絞り込める（型ガード）。
export type SessionExecutionEngineState = {
  sessionId: string;
  snapshot: SessionExecutionSnapshot;
} & (
  | {
      status: 'verified';
      engine: SessionExecutionEngine;
      recorded: boolean;
    }
  | { status: 'unavailable'; reason: string }
);

// 【補足】エンジン所有権を検証できない/一致しないときに投げる専用エラー。
// errorKind はエラー種別の識別子。packages/cli/src/serve/server/error-response.ts が
// instanceof で判定し、HTTP 409 応答の code / errorKind としてクライアントに返す。
export class SessionExecutionEngineError extends Error {
  readonly errorKind = 'session_execution_engine_unavailable';

  constructor(sessionId: string, reason: string) {
    super(`Session execution engine for ${sessionId}: ${reason}.`);
    this.name = 'SessionExecutionEngineError';
  }
}

// 【補足】state が「同じセッション ID で、verified で、期待エンジンと一致」であることを保証する。
// どれかを満たさなければ SessionExecutionEngineError を throw。
// 戻り値型 `asserts state is ...` はアサーション関数（assertion function）で、この関数が
// 正常終了した後の行では state が verified 型に絞り込まれたものとしてコンパイラが扱う。
export function assertSessionExecutionEngine(
  state: SessionExecutionEngineState | undefined,
  sessionId: string,
  expected: SessionExecutionEngine,
): asserts state is SessionExecutionEngineState & { status: 'verified' } {
  if (!state || state.sessionId !== sessionId) {
    throw new SessionExecutionEngineError(
      sessionId,
      'ownership was not verified',
    );
  }
  if (state.status !== 'verified') {
    throw new SessionExecutionEngineError(sessionId, state.reason);
  }
  if (state.engine !== expected) {
    throw new SessionExecutionEngineError(
      sessionId,
      `belongs to ${state.engine}, cannot execute with ${expected}`,
    );
  }
}

// 【補足】集計器の内部状態を保存/復元するための値。session-transcript-reader.ts が
// インデックスと一緒に保存し、ファイル追記分だけを増分スキャンするときに fromSnapshot() で再開する。
export interface SessionExecutionEngineAccumulatorSnapshot {
  readonly engine: SessionExecutionEngine | undefined;
  readonly reason: string | undefined;
  readonly hasRecords: boolean;
  readonly complete: boolean;
}

// 【補足】状態の意味:
// - engine: 最後に見た所有者レコードのエンジン（未登場なら undefined）
// - reason: 最初に見つかった問題の理由。`??=` で「まだ未設定のときだけ代入」するため、最初の理由が残る。
// - hasRecords: 1 件でもレコードがあったか
// - complete: すべての行が欠けずにパースできたか（`&&=` で一度 false になったら戻らない）
/** Tracks physical records before branch selection or UUID aggregation. （ブランチ選択や UUID 集約を行う前の物理レコードを追跡する。） */
export class SessionExecutionEngineAccumulator {
  private engine: SessionExecutionEngine | undefined;
  private reason: string | undefined;
  private hasRecords = false;
  private complete = true;

  // 【補足】`private readonly sessionId` はパラメータプロパティ（parameter property）。
  // 引数宣言だけでフィールド定義と代入を兼ねる TypeScript の省略記法。
  constructor(private readonly sessionId: string) {}

  // 【補足】保存済みスナップショットから集計器を再構築する（増分スキャン用）。
  static fromSnapshot(
    sessionId: string,
    snapshot: SessionExecutionEngineAccumulatorSnapshot,
  ): SessionExecutionEngineAccumulator {
    const accumulator = new SessionExecutionEngineAccumulator(sessionId);
    accumulator.engine = snapshot.engine;
    accumulator.reason = snapshot.reason;
    accumulator.hasRecords = snapshot.hasRecords;
    accumulator.complete = snapshot.complete;
    return accumulator;
  }

  snapshot(): SessionExecutionEngineAccumulatorSnapshot {
    return {
      engine: this.engine,
      reason: this.reason,
      hasRecords: this.hasRecords,
      complete: this.complete,
    };
  }

  // 【補足】JSONL の 1 物理行を処理する。手順:
  // 1. 空行はスキップ。
  // 2. parseLineTolerantWithIntegrity で寛容にパース（1 行に複数レコードが連結されている
  //    破損ケースも救済し、欠損があれば complete=false）。
  // 3. 各レコードを validateTranscriptRecord で検証し、別セッション ID・不正レコードなら reason を記録。
  // 4. subtype が 'session_execution_engine' のものだけ所有者として解釈し、
  //    形が不正なら 'invalid owner record'、以前と異なるエンジンなら 'conflicting owners'。
  // 戻り値は検証済みレコードの配列で、呼び出し側（インデックス構築）がそのまま再利用する。
  parseLine(line: string, filePath: string): ValidatedTranscriptLineRecord[] {
    if (!line.trim()) return [];
    const parsed = parseLineTolerantWithIntegrity<unknown>(line, filePath);
    if (!parsed.complete) this.reason ??= 'incomplete transcript';
    this.complete &&= parsed.complete;
    const validated: ValidatedTranscriptLineRecord[] = [];
    for (const value of parsed.records) {
      this.hasRecords = true;
      const { record, diagnostics } = validateTranscriptRecord(value);
      validated.push({ value, record });
      if (
        !record ||
        record.sessionId !== this.sessionId ||
        diagnostics.some((diagnostic) => diagnostic.affectsCompleteness)
      ) {
        this.reason ??= 'invalid transcript record';
      }
      const candidate = value as Record<string, unknown>;
      if (candidate['subtype'] !== 'session_execution_engine') continue;
      const payload = candidate['systemPayload'];
      if (
        candidate['type'] !== 'system' ||
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        !('version' in payload) ||
        payload.version !== 1 ||
        !('engine' in payload) ||
        (payload.engine !== 'legacy' && payload.engine !== 'managed')
      ) {
        this.reason ??= 'invalid owner record';
        continue;
      }
      if (this.engine !== undefined && this.engine !== payload.engine) {
        this.reason ??= 'conflicting owners';
      }
      this.engine = payload.engine;
    }
    return validated;
  }

  /**
   * Whether every line handed to {@link parseLine} parsed whole.
   *
   * Exposed because a caller that reads lines through this accumulator has no
   * other way to see it: the parse happens here, and an index that assumed the
   * source was complete would present a truncated transcript as a whole one.
   *
   * 日本語
   * {@link parseLine} に渡されたすべての行が欠けずにパースできたかどうか。
   * この集計器経由で行を読む呼び出し側には他に知る手段がないため公開している:
   * パースはここで行われるので、ソースが完全だと仮定したインデックスは、途中で切れた
   * トランスクリプトを完全なものとして見せてしまう恐れがある。
   */
  get sourceComplete(): boolean {
    return this.complete;
  }

  // 【補足】走査を終えて最終判定を返す。問題があれば（レコードが 1 件も無い場合も含め）
  // 'unavailable'。問題なければ 'verified' で、所有者レコードが無い古いセッションは
  // 'legacy' 扱い（recorded=false）になる。
  finish(snapshot: SessionExecutionSnapshot): SessionExecutionEngineState {
    const reason =
      this.reason ?? (!this.hasRecords ? 'empty transcript' : undefined);
    return reason
      ? { status: 'unavailable', sessionId: this.sessionId, snapshot, reason }
      : {
          status: 'verified',
          sessionId: this.sessionId,
          snapshot,
          engine: this.engine ?? 'legacy',
          recorded: this.engine !== undefined,
        };
  }
}
