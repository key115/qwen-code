/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { shellTaskPanelTitle } from './TasksStatusMessage';

// 【補足】このファイルの役割: TasksStatusMessage.tsx の shellTaskPanelTitle() の単体テスト。
// この関数はバックグラウンドで動いているシェルタスクのコマンド文字列から、パネルのタイトルに使う
// 「実行ファイル名」だけを取り出す（App.tsx でタスクパネルのタイトルを組み立てる際に呼ばれる）。
// 長いフルパスや環境変数の代入をそのまま出すとタイトルが読めなくなるため、その切り出し規則を固定する。

describe('shellTaskPanelTitle', () => {
  // 【補足】フルパス＋引数付きのコマンドから、パス末尾の実行ファイル名（basename）だけを返すこと。
  it('uses the executable basename instead of the full command', () => {
    expect(
      shellTaskPanelTitle(
        '/opt/homebrew/opt/mariadb@10.11/bin/mariadbd --datadir=/tmp/fg12d-db',
      ),
    ).toBe('mariadbd');
  });

  // 【補足】先頭の `FOO=1` のような環境変数の代入はコマンド名ではないので読み飛ばすこと。
  it('skips leading environment assignments', () => {
    expect(shellTaskPanelTitle('FOO=1 BAR=2 node server.js')).toBe('node');
  });

  // 【補足】空文字列を渡しても例外にならず空文字列を返すこと（境界値）。
  it('returns an empty string for an empty command', () => {
    expect(shellTaskPanelTitle('')).toBe('');
  });

  // 【補足】クォートで囲まれた空白入りの実行ファイル名は 1 トークンとして扱い、クォートを外して返すこと。
  it('keeps a quoted executable together', () => {
    expect(shellTaskPanelTitle('"my script.sh" --flag')).toBe('my script.sh');
  });

  // 【補足】値がクォートされた環境変数の代入（`FOO="a b"`）も、空白で分割されずに丸ごと読み飛ばされること。
  it('skips quoted environment assignments', () => {
    expect(shellTaskPanelTitle('FOO="a b" node server.js')).toBe('node');
  });
});
