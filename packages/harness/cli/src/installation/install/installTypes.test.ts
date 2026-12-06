/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { classifyError } from './installTypes.js';

// 【補足】このファイルの役割: installTypes.ts の classifyError() の単体テスト。
// classifyError() はインストール/更新処理で発生した例外を 'permission' / 'disk_space' /
// 'network' / 'unknown' などのカテゴリに分類し、ユーザー向けの案内やテレメトリに使われる
// （packages/harness/cli/installation.ts などから利用）。
// 特に「子プロセスのエラーは code が数値になる」ケースで誤分類やクラッシュしないことを確認する。

// 【補足】Node.js のシステムエラーを模したテスト用ヘルパー。Error に任意の `code` プロパティを
// 後付けする（Object.assign は Java でいうフィールドの動的追加に近い）。code の型を unknown に
// しているのは、文字列・数値・null・オブジェクトなど想定外の値も渡して検証するため。
function errorWithCode(message: string, code: unknown): Error {
  return Object.assign(new Error(message), { code });
}

describe('classifyError', () => {
  // 【補足】EACCES（権限不足）/ ENOSPC（空き容量不足）/ ECONNRESET（接続リセット）といった
  // 文字列の errno コードが、それぞれ正しいカテゴリに対応付けられることを確認する。
  it('classifies string errno codes', () => {
    expect(classifyError(errorWithCode('open failed', 'EACCES'))).toBe(
      'permission',
    );
    expect(classifyError(errorWithCode('write failed', 'ENOSPC'))).toBe(
      'disk_space',
    );
    expect(classifyError(errorWithCode('socket', 'ECONNRESET'))).toBe('network');
  });

  it('survives numeric child-process exit codes and falls back to the message', () => {
    // execSync/spawn failures carry the exit status as a numeric `code`.
    // execSync/spawn の失敗では、数値の `code` に終了状態が格納される。
    // 【補足】数値の code は errno 分類に使われず、メッセージ文字列（'permission denied' 等）で
    // 判定されることを確認する。数値に toLowerCase() を呼んで例外になる退行を防ぐ目的。
    expect(classifyError(errorWithCode('Command failed: brew upgrade', 1))).toBe(
      'unknown',
    );
    expect(
      classifyError(errorWithCode('Command failed: permission denied', 126)),
    ).toBe('permission');
  });

  // 【補足】code が undefined / null / オブジェクトの場合や、そもそも Error でない値を渡した場合も
  // 例外を投げずに 'unknown' を返すこと（catch 節では任意の値が投げられ得るため）。
  it('ignores nullish and non-string codes', () => {
    expect(classifyError(errorWithCode('boom', undefined))).toBe('unknown');
    expect(classifyError(errorWithCode('boom', null))).toBe('unknown');
    expect(classifyError(errorWithCode('boom', { errno: 1 }))).toBe('unknown');
    expect(classifyError('not an error')).toBe('unknown');
  });
});
