/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DaemonHttpError,
  isSessionLevelNotFound,
  isSubagentSessionNotFound,
} from '../../src/daemon/DaemonHttpError.js';

// 【補足】このファイルの役割: src/daemon/DaemonHttpError.ts の 2 つの判定関数のテスト。
// - isSubagentSessionNotFound: デーモンの `GET /session/:id/subagents/:toolCallId` が返す 404 が
//   「（指定した toolCallId の）サブエージェントが見つからない」ことを示すか判定する。
// - isSessionLevelNotFound: 404 が「セッション自体が見つからない」（toolCallId を含まない）ことを示すか判定する。
// SDK 利用者はこの 2 つで「サブエージェントだけ消えた」のか「セッションごと消えた」のかを区別し、
// 後続処理（再取得するか、セッションを諦めるか）を切り替える。誤判定すると別の 404 を取り違えるため、
// ステータス・code・toolCallId の各条件を 1 つずつ崩したケースで false になることを網羅している。

// 【補足】特定のサブエージェント（toolCallId = call-1）が見つからない場合の、デーモンの 404 ボディの典型例。
const missingAgentBody = {
  code: 'session_not_found',
  sessionId: 'session-1',
  toolCallId: 'call-1',
};

describe('isSubagentSessionNotFound', () => {
  it('matches a 404 whose body identifies the missing agent', () => {
    expect(
      isSubagentSessionNotFound(
        new DaemonHttpError(404, missingAgentBody, 'not found'),
        'call-1',
      ),
    ).toBe(true);
  });

  it('matches a session-level 404 when no toolCallId is required', () => {
    expect(
      isSubagentSessionNotFound(
        new DaemonHttpError(
          404,
          { code: 'session_not_found', sessionId: 'session-1' },
          'not found',
        ),
      ),
    ).toBe(true);
  });

  // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。各行は
  // [ラベル, エラー, 期待する toolCallId] で、%s にラベルが入る。正例の条件を 1 つずつ崩し、
  // どれか 1 つでも欠けたら false になる（＝条件がすべて必須である）ことを確認する。
  it.each([
    ['non-DaemonHttpError', new Error('not found'), 'call-1'],
    [
      'non-404 status',
      new DaemonHttpError(500, missingAgentBody, 'server error'),
      'call-1',
    ],
    [
      'missing code',
      new DaemonHttpError(404, { toolCallId: 'call-1' }, 'not found'),
      'call-1',
    ],
    [
      'wrong code',
      new DaemonHttpError(
        404,
        { ...missingAgentBody, code: 'workspace_not_found' },
        'not found',
      ),
      'call-1',
    ],
    [
      'missing toolCallId in body',
      new DaemonHttpError(
        404,
        { code: 'session_not_found', sessionId: 'session-1' },
        'not found',
      ),
      'call-1',
    ],
    [
      'null toolCallId in body',
      new DaemonHttpError(
        404,
        { code: 'session_not_found', sessionId: 'session-1', toolCallId: null },
        'not found',
      ),
      'call-1',
    ],
    [
      'mismatched toolCallId',
      new DaemonHttpError(404, missingAgentBody, 'not found'),
      'call-other',
    ],
  ])('rejects %s', (_label, error, toolCallId) => {
    expect(isSubagentSessionNotFound(error, toolCallId as string)).toBe(false);
  });

  // 【補足】ボディが JSON オブジェクトでなく文字列の場合でも、例外にならず false を返すこと。
  it('rejects non-object bodies', () => {
    expect(
      isSubagentSessionNotFound(
        new DaemonHttpError(404, 'session_not_found', 'not found'),
        'call-1',
      ),
    ).toBe(false);
  });
});

// 【補足】セッション単位の 404 判定。toolCallId が「無い」または「null」のときだけ true。
// toolCallId を持つ 404（＝サブエージェント単位）や、code 違い・500 などは false。
describe('isSessionLevelNotFound', () => {
  it('matches a 404 whose body has no toolCallId', () => {
    expect(
      isSessionLevelNotFound(
        new DaemonHttpError(
          404,
          { code: 'session_not_found', sessionId: 'session-1' },
          'not found',
        ),
      ),
    ).toBe(true);
  });

  it('matches a 404 whose body carries a null toolCallId', () => {
    expect(
      isSessionLevelNotFound(
        new DaemonHttpError(
          404,
          {
            code: 'session_not_found',
            sessionId: 'session-1',
            toolCallId: null,
          },
          'not found',
        ),
      ),
    ).toBe(true);
  });

  it('rejects an agent-level 404', () => {
    expect(
      isSessionLevelNotFound(
        new DaemonHttpError(404, missingAgentBody, 'not found'),
      ),
    ).toBe(false);
  });

  it('rejects a 404 whose body carries a different code', () => {
    expect(
      isSessionLevelNotFound(
        new DaemonHttpError(
          404,
          { code: 'workspace_not_found', sessionId: 'session-1' },
          'not found',
        ),
      ),
    ).toBe(false);
  });

  it('rejects non-404 and non-matching errors', () => {
    expect(
      isSessionLevelNotFound(
        new DaemonHttpError(
          500,
          { code: 'session_not_found', sessionId: 'session-1' },
          'server error',
        ),
      ),
    ).toBe(false);
    expect(isSessionLevelNotFound(new Error('not found'))).toBe(false);
  });
});
