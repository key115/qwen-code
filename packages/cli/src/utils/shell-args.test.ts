/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { tokenizeArgs } from './shell-args.js';

// 【補足】このファイルの役割: shell-args.ts の tokenizeArgs() の単体テスト。
// tokenizeArgs() はスラッシュコマンドの引数文字列（例: `/review 6711 --comment`）を
// シェル風に単語へ分割する関数で、packages/cli/src/commands/review/parse-args.ts などから使われる。
// 実際のシェルを起動するわけではないので、クォート内の `$` やバッククォートは
// 展開されずそのまま残る（コマンドインジェクションの心配がない）ことも検証している。

describe('tokenizeArgs', () => {
  it('splits on whitespace and collapses runs', () => {
    expect(tokenizeArgs('  6711   --comment ')).toEqual(['6711', '--comment']);
  });

  it('honours double- and single-quoted segments', () => {
    expect(tokenizeArgs('"src/my file.ts" --effort low')).toEqual([
      'src/my file.ts',
      '--effort',
      'low',
    ]);
    expect(tokenizeArgs("'a b' c")).toEqual(['a b', 'c']);
  });

  it('keeps shell metacharacters inside quotes verbatim', () => {
    expect(tokenizeArgs('"a $x;`y`*" b')).toEqual(['a $x;`y`*', 'b']);
  });

  it('returns an empty list for an empty string', () => {
    expect(tokenizeArgs('')).toEqual([]);
    expect(tokenizeArgs('   ')).toEqual([]);
  });
});
