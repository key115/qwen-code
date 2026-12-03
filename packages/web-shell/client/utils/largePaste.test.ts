/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MAX_FILE_ATTACHMENT_DATA_BYTES } from './imageIngestion';
import {
  countTextLines,
  createPastedTextFile,
  PASTE_FOLD_MIN_CHARS,
  PASTE_FOLD_MIN_LINES,
  PASTE_TITLE_MAX_CHARS,
  pastedTextTitle,
  shouldFoldPastedText,
} from './largePaste';

// 【補足】このファイルの役割: utils/largePaste.ts のテスト。
// 入力欄に巨大なテキスト（ログやソース全体など）を貼り付けたとき、本文にそのまま展開せず
// 「pasted text」の添付カード（.txt ファイル扱い）に折りたたむ（fold）機能。
// hooks/useComposerCore.ts の貼り付け処理から呼ばれる。
// - shouldFoldPastedText: 200 行以上 または 8,000 文字以上なら折りたたむ。ただし
//   添付の上限（MAX_FILE_ATTACHMENT_DATA_BYTES = 8MiB、バイト単位）を超えるものは添付にできないのでインライン。
// - createPastedTextFile: 添付カードのデータ（名前・MIME タイプ・本文・バイトサイズ）を作る。
// - pastedTextTitle: カードに表示するタイトル（＝添付名）を本文の冒頭から作る（最大 24 文字）。

// 【補足】行数の数え方: 改行の数 + 1。空文字も 1 行、末尾改行は新しい（空の）行を開始したとみなす。
describe('countTextLines', () => {
  it('counts a single unterminated line as one', () => {
    expect(countTextLines('a')).toBe(1);
    expect(countTextLines('')).toBe(1);
  });

  it('counts a trailing newline as opening a new line', () => {
    expect(countTextLines('a\n')).toBe(2);
    expect(countTextLines('a\nb')).toBe(2);
  });
});

// 【補足】折りたたみ判定の境界値テスト群。行数・文字数・添付上限（バイト数）の各しきい値の
// 「ちょうど」「1 つ手前」を確認する。
describe('shouldFoldPastedText', () => {
  it('keeps content under both thresholds inline', () => {
    expect(
      shouldFoldPastedText('line\n'.repeat(PASTE_FOLD_MIN_LINES - 2) + 'line'),
    ).toBe(false);
    expect(shouldFoldPastedText('x'.repeat(PASTE_FOLD_MIN_CHARS - 1))).toBe(
      false,
    );
  });

  it('folds exactly at the line threshold', () => {
    const text = `${'line\n'.repeat(PASTE_FOLD_MIN_LINES - 1)}line`;
    expect(countTextLines(text)).toBe(PASTE_FOLD_MIN_LINES);
    expect(shouldFoldPastedText(text)).toBe(true);
  });

  it('folds a single long line at the character threshold', () => {
    expect(shouldFoldPastedText('x'.repeat(PASTE_FOLD_MIN_CHARS))).toBe(true);
  });

  // 【補足】改行のない圧縮（minified）JS のような 1 行数 MB のテキストも、文字数で折りたたまれる。
  it('folds one minified line that carries megabytes', () => {
    expect(shouldFoldPastedText('x'.repeat(5_000_000))).toBe(true);
  });

  // 【補足】添付上限を超えると添付カードにできないため、折りたたまずインラインのまま残す。
  it('keeps a paste above the attachment limit inline', () => {
    const text = 'x'.repeat(MAX_FILE_ATTACHMENT_DATA_BYTES + 1);
    expect(shouldFoldPastedText(text)).toBe(false);
  });

  it('measures the attachment limit in bytes, not characters', () => {
    // Three bytes per character, so this is over the limit while its character
    // count is not.
    // 1 文字 3 バイト（UTF-8 の漢字）なので、文字数は上限未満でもバイト数では上限を超える。
    // 【補足】JS の string.length は UTF-16 のコード単位数で、送信時のバイト数とは一致しない点に注意。
    const text = '中'.repeat(Math.ceil(MAX_FILE_ATTACHMENT_DATA_BYTES / 3));
    expect(text.length).toBeLessThan(MAX_FILE_ATTACHMENT_DATA_BYTES);
    expect(shouldFoldPastedText(text)).toBe(false);
  });

  it('folds a paste exactly at the attachment limit', () => {
    expect(
      shouldFoldPastedText('x'.repeat(MAX_FILE_ATTACHMENT_DATA_BYTES)),
    ).toBe(true);
  });

  it('folds a paste that ends with a newline at the line threshold', () => {
    expect(
      shouldFoldPastedText('line\n'.repeat(PASTE_FOLD_MIN_LINES - 1)),
    ).toBe(true);
  });

  // 【補足】空や空白だけの貼り付けは折りたたむ意味がないので対象外。
  it('does not fold empty or whitespace-only input', () => {
    expect(shouldFoldPastedText('')).toBe(false);
    expect(shouldFoldPastedText('   \n  ')).toBe(false);
  });
});

// 【補足】第 2 引数は既に入力欄に存在する添付名の集合（Set）で、名前の重複回避に使われる。
describe('createPastedTextFile', () => {
  it('builds a text card with the byte size of its content', () => {
    const file = createPastedTextFile('hello\nworld', new Set());
    expect(file).toEqual({
      name: 'hello world.txt',
      media_type: 'text/plain',
      text: 'hello\nworld',
      size: 11,
    });
  });

  it('sizes multibyte content in bytes, not characters', () => {
    expect(createPastedTextFile('中文', new Set()).size).toBe(6);
  });

  // 【補足】同名カードがあれば "x (1).txt" のように連番を付ける。
  it('deduplicates a repeated name against the cards already present', () => {
    const taken = new Set(['x.txt']);
    expect(createPastedTextFile('x', taken).name).toBe('x (1).txt');
  });

  // 【補足】デーモン側は拡張子で内容の種類を判断するため、必ず .txt で終わること。
  it('keeps the .txt extension so the daemon resolves the content as text', () => {
    expect(createPastedTextFile('x', new Set()).name).toMatch(/\.txt$/);
  });

  it('falls back to the constant stem when there is no content to name it', () => {
    expect(createPastedTextFile('   \n'.repeat(200), new Set()).name).toBe(
      'pasted-text.txt',
    );
  });
});

// 【補足】タイトル生成の仕組み（largePaste.ts）:
//   1. 本文先頭の非空白位置から「最大文字数 24 × 4」までの範囲（走査ウィンドウ）だけを見る。
//   2. その範囲の空白・改行を 1 つの空白にまとめる。
//   3. 24 文字を超えたら切り詰めて "…" を付ける。ウィンドウで途中が切れた場合も "…" を付ける。
//   4. 内容が何もなければ第 2 引数の名前（'pasted.txt'）を使う。
// 巨大テキスト全体を走査しないことで、数 MB の貼り付けでも高速に処理できる。
describe('pastedTextTitle', () => {
  it('uses the beginning of the content', () => {
    expect(pastedTextTitle('ERROR refused\nstack\nmore', 'pasted.txt')).toBe(
      'ERROR refused stack more',
    );
  });

  it('continues past a one-word first line', () => {
    const title = pastedTextTitle(
      'import\n  spawn from child_process\n',
      'pasted.txt',
    );
    // The one-word first line is not the whole title: it runs into the next.
    // 1 単語しかない 1 行目だけをタイトルにせず、次の行へ続けて使う。
    expect(title).toContain('import spawn');
    expect(title).not.toContain('\n');
  });

  it('collapses runs of whitespace', () => {
    expect(pastedTextTitle('  spaced   \t\n\n  out  ', 'pasted.txt')).toBe(
      'spaced out',
    );
  });

  it('reaches past a gap narrower than the scan window', () => {
    expect(pastedTextTitle('Summary\n\n\npayload', 'pasted.txt')).toBe(
      'Summary payload',
    );
  });

  it('marks a title the scan window cut short', () => {
    // The gap is far wider than the window (and wider than any plausible
    // retuning of it), so the content that resumes after it is out of reach:
    // the title has to say it is not the whole beginning.
    // 空白の隙間が走査ウィンドウ（や将来ありうるその調整値）よりはるかに広いため、
    // その後に再開する内容には届かない。よってタイトルは「冒頭全体ではない」ことを "…" で示す必要がある。
    expect(
      pastedTextTitle(`Summary${' '.repeat(2_000)}payload`, 'pasted.txt'),
    ).toBe('Summary…');
  });

  it('falls back to the name when there is no content to show', () => {
    expect(pastedTextTitle('\n\n   \n', 'pasted.txt')).toBe('pasted.txt');
    expect(pastedTextTitle('', 'pasted.txt')).toBe('pasted.txt');
  });

  it('clips a long content run to the character budget', () => {
    const title = pastedTextTitle('x'.repeat(500), 'pasted.txt');
    expect(title).toBe(`${'x'.repeat(PASTE_TITLE_MAX_CHARS)}…`);
  });

  it('keeps content at the budget unclipped', () => {
    const line = 'y'.repeat(PASTE_TITLE_MAX_CHARS);
    expect(pastedTextTitle(line, 'pasted.txt')).toBe(line);
  });

  it('clips once the collapsed content passes the budget', () => {
    const line = 'y'.repeat(PASTE_TITLE_MAX_CHARS);
    expect(pastedTextTitle(`${line}\nmore`, 'pasted.txt')).toBe(`${line}…`);
  });

  // 【補足】絵文字 😀 は UTF-16 で 2 コード単位（サロゲートペア: surrogate pair）。
  // 単純に slice すると半分だけ残って文字化けするので、切り詰め位置が途中に来たら半端な片割れを捨てる。
  it('does not split a surrogate pair when clipping', () => {
    const title = pastedTextTitle('😀'.repeat(100), 'pasted.txt');
    expect(title).toBe(`${'😀'.repeat(PASTE_TITLE_MAX_CHARS / 2)}…`);
    // A clip that lands between the halves drops the stray half.
    // 切り詰め位置がペアの前半と後半の間に来た場合、はぐれた片割れは捨てる。
    expect(pastedTextTitle(`a${'😀'.repeat(100)}`, 'pasted.txt')).toBe(
      `a${'😀'.repeat(PASTE_TITLE_MAX_CHARS / 2 - 1)}…`,
    );
  });

  it('leaves only characters the attachment sanitizer keeps', () => {
    // The title is the card's attachment name, so a slash has to survive the
    // sanitizer's leading-path rule and the rest its invalid-character rule.
    // タイトルはカードの添付名になるため、スラッシュは添付名サニタイザー（無害化処理）の
    // 「先頭のパス部分を除去する」規則を、その他の文字は「不正文字」規則をくぐり抜けられる形でなければならない。
    // 【補足】そのため "/" や ":" は空白に置き換えられる（そうしないとパス部分が削られ名前が変わってしまう）。
    expect(pastedTextTitle('src/utils/largePaste.ts', 'pasted.txt')).toBe(
      'src utils largePaste.ts',
    );
    expect(pastedTextTitle('https://example.com/x', 'pasted.txt')).toBe(
      'https example.com x',
    );
  });

  it('drops a lone surrogate the scan window cut in half', () => {
    // The window is measured in code units, so it can end between the halves of
    // one astral character — and a lone half survives neither a file name nor
    // the URI the attachment token is built from.
    // 走査ウィンドウはコード単位で測るため、1 つのアストラル文字（BMP 外の文字。絵文字など）の
    // 前半と後半の間で終わることがある。そして単独の片割れは、ファイル名としても、
    // 添付トークンの元になる URI としても有効にならない。
    // 【補足】例: 'a' + 空白 94 個 + 😀 で、ウィンドウ（24×4=96）が 😀 の途中で切れる。
    const title = pastedTextTitle(`a${' '.repeat(94)}😀b`, 'pasted.txt');
    expect(title).toBe('a…');
    expect(/[\uD800-\uDFFF]/u.test(title)).toBe(false);
  });
});
