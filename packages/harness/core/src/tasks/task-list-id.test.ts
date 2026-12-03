/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  resolveTaskListId,
  sanitizeTaskPathSegment,
} from './task-list-id.js';

// 【補足】このファイルの役割: タスクリスト ID（TODO タスク一覧を保存するときのファイルパスの一部になる ID）の
// 決定とサニタイズ（無害化）のテスト。タスク一覧はディスクに永続化されるため、ID に '/' などが混ざると
// 意図しないディレクトリに書き込む（パストラバーサル）恐れがあり、英数字・'_'・'-' 以外を '-' に置き換える。
// resolveTaskListId は環境変数 QWEN_TASK_LIST_ID があればそれを、無ければセッション ID を使う
// （複数セッションで同じタスク一覧を共有したい場合に環境変数で指定する）。呼び出し元: src/config/config.ts。

describe('task path segments', () => {
  // 【補足】'/' のようなパス区切り文字が '-' に置き換わること。
  it('sanitizes values before using them as path segments', () => {
    expect(sanitizeTaskPathSegment('team/alpha')).toBe('team-alpha');
  });

  // 【補足】正当なハイフンはそのまま残し、連続した '-' を 1 つにまとめたり先頭末尾を削ったりしないこと。
  // まとめてしまうと 'a-b' と 'a--b' のような別の ID が同じパスに衝突してしまうため。
  // 置換は 1 文字 → 1 文字なので 'a//b' は 'a--b' になる。
  it('preserves every legal hyphen without merging distinct IDs', () => {
    expect(sanitizeTaskPathSegment('a-b')).toBe('a-b');
    expect(sanitizeTaskPathSegment('a--b')).toBe('a--b');
    expect(sanitizeTaskPathSegment('-a-')).toBe('-a-');
    expect(sanitizeTaskPathSegment('a//b')).toBe('a--b');
  });

  // 【補足】環境変数で明示された ID がセッション ID より優先されること。env を引数で渡し、process.env を汚さない。
  it('uses an explicit environment value before the session ID', () => {
    expect(
      resolveTaskListId({
        sessionId: 'session',
        env: { QWEN_TASK_LIST_ID: 'explicit' },
      }),
    ).toBe('explicit');
    expect(resolveTaskListId({ sessionId: 'session', env: {} })).toBe(
      'session',
    );
  });

  // 【補足】環境変数が空文字のときは未設定と同じ扱いでセッション ID を使うこと（実装は ?? ではなく || を使っている）。
  it('uses the session ID when the environment value is empty', () => {
    expect(
      resolveTaskListId({
        sessionId: 'session',
        env: { QWEN_TASK_LIST_ID: '' },
      }),
    ).toBe('session');
  });
});
