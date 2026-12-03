/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: doom-loop-guard.ts を検証するテスト。
// DoomLoopGuard は「モデルがまったく同じツール呼び出し（ツール名＋入力）を連続で繰り返し、
// 作業が進まなくなる状態（doom loop）」を検出し、ユーザーに続行の確認を求めるためのガード。
// 本番では tool-executor/streaming/streaming-tool-executor.ts などがツール実行の直前に check() を呼ぶ。
// stableJson は入力オブジェクトをキー順に正規化して文字列化し、「同じ呼び出しか」を判定するキーを作る。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV_REPEATED_TOOL_CALL_THRESHOLD } from '../config/brand.js';
import {
  buildRepeatedToolCallKey,
  DoomLoopGuard,
  stableJson,
} from './doom-loop-guard.js';
import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';

// 【補足】block: テスト用のツール呼び出しブロック（モデルが返す tool_use）を作るヘルパー。
// id は毎回ランダムにして、「id が違っても名前と入力が同じなら同一の呼び出しとみなす」ことを試せるようにする。
function block(input: Record<string, unknown>, name = 'Read'): ModelToolUseBlock {
  return {
    type: 'tool_use',
    id: `toolu_${Math.random().toString(16).slice(2)}`,
    name,
    input,
  };
}

// 【補足】vi.stubEnv で差し替えた環境変数を、各テスト後にすべて元に戻す。
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('stableJson', () => {
  // 【補足】キーの順序が違うだけの同じオブジェクトが、同じ文字列になることを確認する
  // （モデルは JSON のキー順を毎回同じにするとは限らないため、順序に依存すると検出漏れが起きる）。
  it('recursively sorts object keys', () => {
    expect(stableJson({ b: 1, a: { d: 4, c: 3 } })).toBe(
      stableJson({ a: { c: 3, d: 4 }, b: 1 }),
    );
  });

  // 【補足】undefined のプロパティは消え、NaN / Infinity は null になる、という JSON.stringify と同じ挙動を確認する。
  it('matches JSON.stringify semantics for undefined and non-finite numbers', () => {
    expect(stableJson({ a: undefined, b: NaN, c: Infinity })).toBe(
      '{"b":null,"c":null}',
    );
  });

  // 【補足】Date は toJSON() 経由で ISO 文字列になることを確認する。
  it('serializes Date through toJSON', () => {
    expect(stableJson({ at: new Date('2026-06-09T00:00:00.000Z') })).toBe(
      '{"at":"2026-06-09T00:00:00.000Z"}',
    );
  });

  // 【補足】循環参照は例外になる（モデル由来の JSON 入力では循環は起こり得ないので、それで問題ない）。
  it('throws on circular references (tool inputs from model JSON are never circular)', () => {
    const value: Record<string, unknown> = {};
    value['self'] = value;
    expect(() => stableJson(value)).toThrow();
  });
});

describe('DoomLoopGuard', () => {
  // 【補足】既定のしきい値は 5。同一呼び出しの 1〜4 回目は検出されず、5 回目で検出され、
  // detection に連続回数（repeatCount）としきい値が入ることを確認する。
  it('detects the fifth consecutive identical tool call by default', () => {
    const guard = new DoomLoopGuard();
    const input = { file_path: '/tmp/a' };

    for (let i = 0; i < 4; i++) {
      expect(guard.check(block(input)).detected).toBe(false);
    }

    const fifth = guard.check(block(input));
    expect(fifth.detected).toBe(true);
    expect(fifth.detection?.repeatCount).toBe(5);
    expect(fifth.detection?.threshold).toBe(5);
  });

  // 【補足】neutralize（無効化）: CodeModeWait のような「状態を待つポーリング」は同じ呼び出しを繰り返すのが正常なので、
  // 呼び出しのたびに neutralize して連続カウントを打ち消す。ただし neutralize をやめた後は
  // 通常どおり数え直し、しきい値（3）に達すれば検出されることも確認する（永久に見逃さない）。
  it('neutralizes repeated polls without allowing subsequent failures forever', () => {
    const guard = new DoomLoopGuard({ threshold: 3 });
    const input = { cell_id: 'cell' };
    const key = buildRepeatedToolCallKey('CodeModeWait', input);
    for (let i = 0; i < 10; i++) {
      expect(guard.check(block(input, 'CodeModeWait')).detected).toBe(false);
      guard.neutralize(key);
    }
    expect(guard.check(block(input, 'CodeModeWait')).detected).toBe(false);
    expect(guard.check(block(input, 'CodeModeWait')).detected).toBe(false);
    expect(guard.check(block(input, 'CodeModeWait')).detected).toBe(true);
  });

  // 【補足】neutralize は「直近の連続呼び出しと同じキー」のときだけ効く。別の呼び出しのキーを渡しても
  // 現在の連続カウントはリセットされないことを確認する。
  it('does not neutralize a different trailing invocation', () => {
    const guard = new DoomLoopGuard({ threshold: 3 });
    const input = { file_path: '/tmp/a' };
    guard.check(block(input));
    guard.check(block(input));
    guard.neutralize(
      buildRepeatedToolCallKey('CodeModeWait', { cell_id: 'cell' }),
    );
    expect(guard.check(block(input)).detected).toBe(true);
  });

  // 【補足】環境変数 ENV_REPEATED_TOOL_CALL_THRESHOLD でしきい値を 4 に変えられることを確認する。
  it('uses the repeated tool call threshold from the environment', () => {
    vi.stubEnv(ENV_REPEATED_TOOL_CALL_THRESHOLD, '4');
    const guard = new DoomLoopGuard();
    const input = { file_path: '/tmp/a' };

    for (let i = 0; i < 3; i++) {
      expect(guard.check(block(input)).detected).toBe(false);
    }

    const fourth = guard.check(block(input));
    expect(fourth.detected).toBe(true);
    expect(fourth.detection?.repeatCount).toBe(4);
    expect(fourth.detection?.threshold).toBe(4);
  });

  // 【補足】環境変数が数値として解釈できない場合は既定値 5 に戻ることを確認する。
  it('falls back to the default threshold for invalid environment values', () => {
    vi.stubEnv(ENV_REPEATED_TOOL_CALL_THRESHOLD, 'not-a-number');
    const guard = new DoomLoopGuard();
    const input = { file_path: '/tmp/a' };

    for (let i = 0; i < 4; i++) {
      expect(guard.check(block(input)).detected).toBe(false);
    }

    const fifth = guard.check(block(input));
    expect(fifth.detected).toBe(true);
    expect(fifth.detection?.threshold).toBe(5);
  });

  // 【補足】検出された呼び出しは、ユーザーの許可判断が出るまで履歴に記録しない。
  // そのため 4 回目も「3 回目と同じ状態」から判定され、再び検出される。
  it('does not record the detected call before permission is resolved', () => {
    const guard = new DoomLoopGuard({ threshold: 3 });
    const input = { file_path: '/tmp/a' };

    guard.check(block(input));
    guard.check(block(input));

    expect(guard.check(block(input)).detected).toBe(true);
    expect(guard.check(block(input)).detected).toBe(true);
  });

  // 【補足】allowOnce（今回だけ許可）を選ぶと、その時点を新しい起点（ベースライン）として数え直す。
  // 直後の 1 回は検出されず、その次でまたしきい値に達して検出される。
  it('records an allow-once decision as the new baseline', () => {
    const guard = new DoomLoopGuard({ threshold: 3 });
    const input = { file_path: '/tmp/a' };

    guard.check(block(input));
    guard.check(block(input));
    const detected = guard.check(block(input));
    expect(detected.detected).toBe(true);
    guard.allowOnce(detected.detection!.inputKey);

    expect(guard.check(block(input)).detected).toBe(false);
    expect(guard.check(block(input)).detected).toBe(true);
  });

  // 【補足】入力が変わると連続カウントはリセットされる（pwd → ls → pwd で数え直し）。
  it('resets the trailing count when the tool input changes', () => {
    const guard = new DoomLoopGuard({ threshold: 3 });

    guard.check(block({ command: 'pwd' }, 'Bash'));
    guard.check(block({ command: 'pwd' }, 'Bash'));
    expect(guard.check(block({ command: 'ls' }, 'Bash')).detected).toBe(false);
    expect(guard.check(block({ command: 'pwd' }, 'Bash')).detected).toBe(false);
    expect(guard.check(block({ command: 'pwd' }, 'Bash')).detected).toBe(false);
    expect(guard.check(block({ command: 'pwd' }, 'Bash')).detected).toBe(true);
  });

  // 【補足】a と b を交互に読む「交互ループ」は検出対象外（連続した同一呼び出しだけを数える）。
  // その後 a が 3 回連続した時点で初めて検出されることを確認する。
  it('does not detect an alternating repeated tool-call loop', () => {
    const guard = new DoomLoopGuard({ threshold: 3 });

    expect(guard.check(block({ file_path: '/tmp/a' }, 'Read')).detected).toBe(
      false,
    );
    expect(guard.check(block({ file_path: '/tmp/b' }, 'Read')).detected).toBe(
      false,
    );
    expect(guard.check(block({ file_path: '/tmp/a' }, 'Read')).detected).toBe(
      false,
    );
    expect(guard.check(block({ file_path: '/tmp/b' }, 'Read')).detected).toBe(
      false,
    );

    expect(guard.check(block({ file_path: '/tmp/a' }, 'Read')).detected).toBe(
      false,
    );
    expect(guard.check(block({ file_path: '/tmp/a' }, 'Read')).detected).toBe(
      false,
    );

    const consecutive = guard.check(block({ file_path: '/tmp/a' }, 'Read'));
    expect(consecutive.detected).toBe(true);
    expect(consecutive.detection?.repeatCount).toBe(3);
  });

  // 【補足】セッション単位の許可リスト（sessionAllowedKeys）に入ったキーは、何回繰り返しても検出しない。
  // ユーザーが「このセッション中は常に許可」を選んだケースに相当する。
  it('honors session-scoped exact-call allowlist', () => {
    const allowedKeys = new Set<string>();
    const guard = new DoomLoopGuard({ sessionAllowedKeys: allowedKeys });
    const input = { file_path: '/tmp/a' };
    allowedKeys.add(buildRepeatedToolCallKey('Read', input));

    expect(guard.check(block(input)).detected).toBe(false);
    expect(guard.check(block(input)).detected).toBe(false);
    expect(guard.check(block(input)).detected).toBe(false);
  });

  // 【補足】許可リストの呼び出しが間に入ると、別の呼び出しの連続カウントも途切れる（リセットされる）ことを確認する。
  it('lets a session-allowed call interrupt the current streak', () => {
    const allowedKeys = new Set<string>();
    const guard = new DoomLoopGuard({
      sessionAllowedKeys: allowedKeys,
      threshold: 3,
    });
    const allowedInput = { file_path: '/tmp/allowed' };
    const trackedInput = { command: 'pwd' };
    allowedKeys.add(buildRepeatedToolCallKey('Read', allowedInput));

    guard.check(block(trackedInput, 'Bash'));
    guard.check(block(trackedInput, 'Bash'));
    expect(guard.check(block(allowedInput, 'Read')).detected).toBe(false);

    expect(guard.check(block(trackedInput, 'Bash')).detected).toBe(false);
    expect(guard.check(block(trackedInput, 'Bash')).detected).toBe(false);
    expect(guard.check(block(trackedInput, 'Bash')).detected).toBe(true);
  });

  // 【補足】許可リストには上限（sessionAllowedKeyLimit）があり、超えると古いキーから捨てられる。
  // 長いセッションでメモリが無制限に増えないようにするため。
  it('bounds the session-scoped exact-call allowlist', () => {
    const allowedKeys = new Set<string>();
    const guard = new DoomLoopGuard({
      sessionAllowedKeys: allowedKeys,
      sessionAllowedKeyLimit: 2,
    });
    const keyA = buildRepeatedToolCallKey('Read', { file_path: '/tmp/a' });
    const keyB = buildRepeatedToolCallKey('Read', { file_path: '/tmp/b' });
    const keyC = buildRepeatedToolCallKey('Read', { file_path: '/tmp/c' });

    guard.allowForSession(keyA);
    guard.allowForSession(keyB);
    guard.allowForSession(keyC);

    expect(allowedKeys.has(keyA)).toBe(false);
    expect(allowedKeys.has(keyB)).toBe(true);
    expect(allowedKeys.has(keyC)).toBe(true);
  });
});
