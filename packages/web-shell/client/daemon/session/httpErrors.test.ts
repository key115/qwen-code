/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  extractHttpStatus,
  isRecord,
  isRecoverableAcpCapacityError,
  isAcpChildCapacityError,
  isSessionLimitExceededError,
  isSystemOverloadedError,
} from './httpErrors';

// 【補足】このファイルの役割: httpErrors.ts（daemon への HTTP 呼び出しで発生したエラーの分類ヘルパー）の
// ユニットテスト。daemon は同じ 503 でも理由（ACP 子プロセスの容量不足、セッション数上限、
// システム過負荷、daemon のシャットダウン中など）を body の code で区別して返すため、
// UI 側（DaemonSessionProvider.tsx、hooks/useCapacityRecovery.ts 等）が正しい案内・復旧ダイアログを
// 出せるよう、body の様々な形（トップレベルの code / data.errorKind / data.code / 入れ子の capacity）を
// 判定できることを確認する。DaemonHttpError(status, body, message) は SDK の本物のクラスで、モックは使わない。
// 【補足】it.each([...])('... %j', fn) は配列の各要素でテストを 1 件ずつ生成する vitest の機能
// （JUnit の @ParameterizedTest に相当）。%j はテスト名に要素を JSON で埋め込む書式。
describe('child capacity classification', () => {
  // 【補足】ACP 子プロセス（エージェント本体を動かす子プロセス）の容量枯渇を示すエラーコード。
  const code = 'acp_child_capacity_exhausted';
  it.each([
    { code },
    { data: { errorKind: code } },
    { data: { code } },
    { code: 'standalone_creation_rolled_back', capacity: { code } },
    { data: { code: 'standalone_creation_rolled_back', capacity: { code } } },
  ])('recognizes a capacity cause in %j', (body) => {
    // 【補足】code の置き場所が違う 5 パターン（ロールバック時の capacity 入れ子も含む）すべてを容量不足と判定する。
    expect(
      isAcpChildCapacityError(new DaemonHttpError(503, body, 'capacity')),
    ).toBe(true);
  });
  // 【補足】容量と無関係な 503（daemon_draining = daemon が停止準備中）や、capacity 情報を伴わない
  // ロールバック、body が undefined/null/配列の場合は false。第 3 引数（message）に code を入れても
  // 判定に使われないこと（body だけを見る）も暗に確かめている。
  it.each([
    { code: 'daemon_draining' },
    { code: 'standalone_creation_rolled_back' },
    undefined,
    null,
    [],
  ])('does not classify unrelated 503s (%j)', (body) => {
    expect(isAcpChildCapacityError(new DaemonHttpError(503, body, code))).toBe(
      false,
    );
  });
});

// 【補足】セッション数上限（同時に開けるセッション数の上限超過）の判定テスト。容量不足コードとは区別されること。
describe('session limit classification', () => {
  it.each([
    { code: 'session_limit_exceeded' },
    { data: { errorKind: 'session_limit_exceeded' } },
    { data: { code: 'session_limit_exceeded' } },
  ])('recognizes a session limit in %j', (body) => {
    expect(
      isSessionLimitExceededError(new DaemonHttpError(503, body, 'limit')),
    ).toBe(true);
  });

  it.each([
    { code: 'acp_child_capacity_exhausted' },
    { code: 'daemon_draining' },
    undefined,
    null,
    [],
  ])('does not classify unrelated 503s (%j)', (body) => {
    expect(
      isSessionLimitExceededError(new DaemonHttpError(503, body, 'x')),
    ).toBe(false);
  });
});

// 【補足】汎用ヘルパーのテスト。extractHttpStatus は catch した unknown 値から HTTP ステータスを取り出す。
describe('httpErrors', () => {
  it('extracts status from DaemonHttpError', () => {
    expect(
      extractHttpStatus(
        new DaemonHttpError(429, undefined, 'Too many requests'),
      ),
    ).toBe(429);
  });

  // 【補足】ダックタイピング: DaemonHttpError でなくても `status` が数値のオブジェクトなら採用する
  // （fetch の Response など、別の型のエラー的オブジェクトにも対応するため）。
  it('extracts duck-typed numeric status values', () => {
    expect(extractHttpStatus({ status: 500 })).toBe(500);
  });

  it('ignores non-numeric status values and non-record inputs', () => {
    expect(extractHttpStatus({ status: '500' })).toBeUndefined();
    expect(extractHttpStatus(null)).toBeUndefined();
  });

  // 【補足】isRecord は「プレーンなオブジェクトか」を判定する型ガード。JS では typeof null も
  // typeof [] も 'object' になるため、それらを除外できることを確認する。
  it('recognizes records without treating arrays or null as records', () => {
    expect(isRecord({ status: 500 })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });
});

// 【補足】isRecoverableAcpCapacityError: 容量不足のうち「再試行してよい」ものだけを true にする。
// standalone セッション作成が容量不足で失敗した場合、
//   - outcome_unknown（作成されたか不明）/ rollback_failed（後始末に失敗）→ 再試行すると
//     セッションが二重に作られる恐れがあるので false（retryable: true が付いていても）
//   - rolled_back（確実に取り消し済み）→ 安全に再試行できるので true
//   - data.errorKind に容量不足コードが入った通常の容量不足 → true
it('only resumes a standalone creation after confirmed rollback', () => {
  const capacity = { code: 'acp_child_capacity_exhausted' };
  for (const code of [
    'standalone_creation_outcome_unknown',
    'standalone_creation_rollback_failed',
  ]) {
    expect(
      isRecoverableAcpCapacityError(
        new DaemonHttpError(503, { code, capacity, retryable: true }, code),
      ),
    ).toBe(false);
  }
  expect(
    isRecoverableAcpCapacityError(
      new DaemonHttpError(
        503,
        { code: 'standalone_creation_rolled_back', capacity, retryable: true },
        'capacity',
      ),
    ),
  ).toBe(true);
  expect(
    isRecoverableAcpCapacityError(
      new DaemonHttpError(
        503,
        { data: { errorKind: capacity.code } },
        'capacity',
      ),
    ),
  ).toBe(true);
});

// 【補足】システム過負荷（daemon がマシン負荷を理由に新規処理を断った）の判定テスト。
describe('system overload classification', () => {
  it.each([
    { code: 'system_overloaded' },
    { data: { errorKind: 'system_overloaded' } },
    { data: { code: 'system_overloaded' } },
  ])('recognizes an overload refusal in %j', (body) => {
    expect(
      isSystemOverloadedError(new DaemonHttpError(503, body, 'load')),
    ).toBe(true);
  });
  it.each([{ code: 'daemon_draining' }, undefined, null, []])(
    'does not classify unrelated 503s (%j)',
    (body) => {
      expect(isSystemOverloadedError(new DaemonHttpError(503, body, 'x'))).toBe(
        false,
      );
    },
  );
});
