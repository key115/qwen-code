/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: heap.ts（Node.js / V8 のヒープ上限フラグ `--max-old-space-size` を扱う関数群と、
// テスト実行の失敗が「メモリ不足」か「外部から強制終了された」かを判定する関数群）のユニットテスト。
// 本番では packages/cli/src/commands/review/build-test.ts が raiseHeap / raiseNpmHeap で NODE_OPTIONS 等のヒープを引き上げ、
// heapBannerIn でヒープ枯渇を検出する。lib/npm-toolchain.ts は killedFromOutside で失敗理由を分類する。
// 目的は、ビルド/テストの失敗を「差分の欠陥」と「インフラ要因（メモリ不足・OOM キラー）」に正しく区別すること。
import { describe, it, expect } from 'vitest';
import {
  heapBannerIn,
  heapFlagMb,
  killedFromOutside,
  raiseHeap,
  raiseNpmHeap,
  withoutHeapFlag,
} from './heap.js';

// 【補足】V8 がヒープ枯渇で落ちるときに標準エラーへ出す実際のメッセージ（バナー）。
const BANNER =
  'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';

// 【補足】オプション文字列からヒープ指定（MB）を読む / 取り除く処理を検証する。V8 は `-` と `_` のどちらの綴りも、
// `=値` と `空白 値` のどちらの形も受け付け、複数あれば最後が有効になるので、それに合わせることを確認する。
describe('heapFlagMb / withoutHeapFlag', () => {
  it('reads the heap an options string sets, in any spelling V8 accepts', () => {
    expect(heapFlagMb('--max-old-space-size=6144')).toBe(6144);
    expect(heapFlagMb('--max_old_space_size=1024 --enable-source-maps')).toBe(
      1024,
    );
    expect(heapFlagMb('--max-old-space-size 2048')).toBe(2048);
    expect(heapFlagMb('--enable-source-maps')).toBeUndefined();
    expect(heapFlagMb('--max-old-space-size=')).toBeUndefined();
    expect(heapFlagMb('--max-old-space-size=12abc')).toBeUndefined();
  });

  it('reads the last of several, which is the one V8 applies', () => {
    expect(
      heapFlagMb('--max-old-space-size=1024 --max-old-space-size=8192'),
    ).toBe(8192);
    expect(
      heapFlagMb('--max-old-space-size=8192 -r x --max_old_space_size=512'),
    ).toBe(512);
  });

  it('takes every heap flag and its value out, and leaves the rest', () => {
    expect(
      withoutHeapFlag(
        '--enable-source-maps --max-old-space-size 1024 --max_old_space_size=2 -r x',
      ),
    ).toBe('--enable-source-maps -r x');
  });
});

// 【補足】ヒープを指定値まで「引き上げる」だけで下げはしないこと（既に十分なら undefined＝変更不要）、
// 他のオプションの書き方は保つこと、後ろの小さい指定が前の大きい指定を上書きしている場合は引き上げることを検証する。
describe('raiseHeap', () => {
  it('raises a smaller heap to the one asked for, keeping every other option', () => {
    expect(raiseHeap('--require=/p.cjs --max-old-space-size=512', 6144)).toBe(
      '--require=/p.cjs --max-old-space-size=6144',
    );
    expect(raiseHeap('', 6144)).toBe('--max-old-space-size=6144');
  });

  it('leaves options that already set as much or more', () => {
    expect(raiseHeap('--max-old-space-size=6144', 6144)).toBeUndefined();
    expect(raiseHeap('-r x --max_old_space_size=8192', 6144)).toBeUndefined();
  });

  it('raises a larger heap that a later, smaller one overrides', () => {
    expect(
      raiseHeap(
        '--max-old-space-size=8192 -r x --max-old-space-size=512',
        6144,
      ),
    ).toBe('-r x --max-old-space-size=6144');
  });
});

// 【補足】npm の設定値（npm_config_node_options）として渡す版。npm は値の中の `${VAR}` を環境変数として展開するため、
// 既に展開済みの文字列が二重に展開されないよう、npm がエスケープを外す規則どおりに `\${...}` へエスケープすることを検証する。
// 閉じていない `${unclosed` や Windows パスのバックスラッシュは変更しないことも確認する。
describe('raiseNpmHeap', () => {
  it('escapes each ${VAR} the way npm unescapes it, and nothing else', () => {
    expect(
      raiseNpmHeap(
        '--require=/a/${X}/p.cjs --title=\\${Y} --max-old-space-size=512',
        6144,
      ),
    ).toBe(
      '--require=/a/\\${X}/p.cjs --title=\\\\\\${Y} --max-old-space-size=6144',
    );
    expect(raiseNpmHeap('--require=C:\\p\\x.cjs ${unclosed', 6144)).toBe(
      '--require=C:\\p\\x.cjs ${unclosed --max-old-space-size=6144',
    );
  });

  it('leaves options that already set enough', () => {
    expect(
      raiseNpmHeap('-r ${X} --max-old-space-size=8192', 6144),
    ).toBeUndefined();
  });
});

// 【補足】バナーが「行頭」にあるときだけヒープ枯渇と判定すること。テストランナーがアサーション差分やコード抜粋の中で
// 同じ文字列を表示した場合（行頭に `+ ` や `expected '` 等が付く）は誤検出しないことを確認する。
describe('heapBannerIn', () => {
  it('sees the banner where V8 prints it, at the start of a line', () => {
    expect(heapBannerIn(BANNER)).toBe(true);
    expect(heapBannerIn(`<--- JS stacktrace --->\n\n${BANNER}\n`)).toBe(true);
  });

  it('does not take a runner echoing the text for a process that died of it', () => {
    expect(heapBannerIn(`+ ${BANNER}`)).toBe(false);
    expect(heapBannerIn(`expected 'a\\n${BANNER}' to contain 'b'`)).toBe(false);
    expect(heapBannerIn(`    290|       '${BANNER}';`)).toBe(false);
  });
});

// 【補足】外部からの強制終了（終了コード 137 = 128+SIGKILL(9)、またはシグナル SIGKILL）を判定する。
// 期限切れ（timedOut）による kill、起動エラー（spawnError）、他のシグナル、単なる null は該当しないことを確認する。
// `{ ...r, exitCode: 137 }` はスプレッド構文で、r をコピーして一部のプロパティだけ上書きしたオブジェクトを作る。
describe('killedFromOutside', () => {
  const r = { exitCode: null, timedOut: false };
  it('is a 137, or a SIGKILL with nothing else to explain it', () => {
    expect(killedFromOutside({ ...r, exitCode: 137 })).toBe(true);
    expect(killedFromOutside({ ...r, signal: 'SIGKILL' })).toBe(true);
  });

  it('is not the deadline, a spawn error, another signal, or a bare null', () => {
    expect(killedFromOutside({ ...r, timedOut: true, signal: 'SIGKILL' })).toBe(
      false,
    );
    expect(
      killedFromOutside({ ...r, signal: 'SIGKILL', spawnError: 'ENOBUFS' }),
    ).toBe(false);
    expect(killedFromOutside({ ...r, spawnError: 'ENOENT' })).toBe(false);
    expect(killedFromOutside({ ...r, signal: 'SIGSEGV' })).toBe(false);
    expect(killedFromOutside(r)).toBe(false);
    expect(killedFromOutside({ ...r, exitCode: 1 })).toBe(false);
  });
});
