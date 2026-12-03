/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { initializeShellParsers } from '../utils/shell-utils.js';
import {
  interpretShellExitStatus,
  prependShellExitStatus,
} from './shell-exit-status.js';

// 【補足】このファイルの役割: シェルコマンドの終了コード（exit code）をどう解釈するかのテスト。
// - interpretShellExitStatus(command, exitCode, signal): 終了コードが「本当の失敗（isError: true）」か
//   「grep の 0 件ヒットのような想定内の結果（returnCodeInterpretation にメッセージ）」かを判定する。
// - prependShellExitStatus(): ツール結果の先頭に "Exit code N" 行を付ける。
// 呼び出し元は tools/shell.ts・tools/shell-result.ts・tools/bash-pty.ts（シェルツールの結果整形）。
// 判定結果は LLM に渡るツール結果に影響する。grep の exit 1 をエラー扱いすると、
// モデルが「コマンドが壊れた」と誤解して無駄なリトライをするため、この区別が重要になる。

describe('interpretShellExitStatus', () => {
  // 【補足】コマンド文字列を構文解析（tree-sitter 系のパーサー）してパイプラインの最後のコマンドや
  // 環境変数代入・timeout などのラッパーを取り除くため、事前にパーサーの初期化（非同期）が必要。
  beforeAll(async () => {
    await initializeShellParsers();
  });

  it.each([
    ['false', 1],
    ['./missing-script.sh', 127],
    ['node build.js', 2],
  ])('treats a non-zero status from %s as an error', (command, exitCode) => {
    expect(interpretShellExitStatus(command, exitCode, null)).toEqual({
      isError: true,
    });
  });

  // 【補足】exit 1 が「失敗」ではなく意味のある結果になるコマンドの一覧
  // （grep 系: 一致なし、find: 一部ディレクトリにアクセス不可、diff: 差分あり、test/[ ]: 条件が偽）。
  // git のサブコマンド（diff --exit-code / grep）も同様に扱う。
  it.each([
    ['grep needle file.txt', 'No matches found'],
    ['rg needle', 'No matches found'],
    ['egrep needle file.txt', 'No matches found'],
    ['fgrep needle file.txt', 'No matches found'],
    ['find . -name missing', 'Some directories were inaccessible'],
    ['diff before.txt after.txt', 'Files differ'],
    ['test -f missing', 'Condition is false'],
    ['[ -f missing ]', 'Condition is false'],
    ['git diff --exit-code', 'Files differ'],
    ['git -C repo grep needle', 'No matches found'],
  ])(
    'interprets exit code 1 from %s as an expected result',
    (command, message) => {
      expect(interpretShellExitStatus(command, 1, null)).toEqual({
        returnCodeInterpretation: message,
      });
    },
  );

  it('treats exit code 2 from an expected-one command as an error', () => {
    expect(interpretShellExitStatus('rg needle', 2, null)).toEqual({
      isError: true,
    });
  });

  // 【補足】シェルのパイプラインの終了コードは最後のコマンド（ここでは head）のものなので、
  // 判定も最後のコマンドを基準に行う。exit 0 なら何も付かない（空オブジェクト）。
  it('uses the final command in a pipeline', () => {
    expect(
      interpretShellExitStatus('missing-command 2>&1 | head -100', 0, null),
    ).toEqual({});
  });

  it('treats a terminating signal as an error', () => {
    expect(interpretShellExitStatus('sleep 100', null, 9)).toEqual({
      isError: true,
    });
  });

  // 【補足】git のグローバルオプション、timeout ラッパー、先頭の環境変数代入（FOO=bar）を
  // 読み飛ばして「実際に動くコマンド」（effective command）を特定できるかの確認。
  it.each([
    ['git --git-dir=/repo/.git grep needle', 'No matches found'],
    ['timeout 30 grep needle file.txt', 'No matches found'],
    ['FOO=bar grep needle file.txt', 'No matches found'],
  ])('resolves the effective command of %s', (command, message) => {
    expect(interpretShellExitStatus(command, 1, null)).toEqual({
      returnCodeInterpretation: message,
    });
  });

  it('does not treat an unrelated git subcommand as an expected exit 1', () => {
    expect(interpretShellExitStatus('git push origin main', 1, null)).toEqual({
      isError: true,
    });
  });

  // 【補足】prependShellExitStatus は本文が既に同じ "Exit code N" 行で始まる場合は重複して付けない。
  // ただし単純な前方一致だと "Exit code 10" を "Exit code 1" と誤認するため、
  // 改行まで含めて比較していることを確かめる。
  it('does not confuse a longer exit code with an existing prefix', () => {
    expect(prependShellExitStatus('Exit code 10', 1, null)).toBe(
      'Exit code 1\nExit code 10',
    );
  });
});
