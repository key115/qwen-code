/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MEMORY.md（メモリのインデックス）が予算超過・走査上限でエントリを省いたときに付ける
// 「省略の診断文（omission diagnostics）」を、書き手側と読み手側の両方から検証する。
// - 書き手側: ./indexer.ts の buildManagedAutoMemoryIndex / buildTeamAutoMemoryIndex / rebuild*Index が、
//   省いた理由（行数 200 / 文字数 25,000 / 走査上限 200 ファイル）、省いたエントリ名（最大 3 件 + "+N more"）、
//   利用者への対処法（パス・frontmatter を短く、ファイルを統合・削除）を末尾の警告文として書くこと
// - 読み手側: ./prompt.ts の buildManagedAutoMemoryPrompt（内部の truncateManagedAutoMemoryIndex）が、
//   書き手の警告文（1024 文字以内・1 段落）をそのまま保持しつつ、手で編集された巨大なインデックスや
//   警告文に見せかけた偽のテキストは予算に含めて切り詰め、「Only part of it was loaded.」と警告すること
// 診断文は LLM のシステムプロンプトに入るため、文言の正確さ（誤った原因を責めない）と長さの上限、
// タイトル経由のインジェクション（偽リンク・制御文字）対策が重要になる。
// 否定のアサーション（'in total across both limits' や 'oldest' を含まない等）は、以前の文言に戻る回帰を防ぐためのもの【推測】。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildManagedAutoMemoryIndex,
  buildTeamAutoMemoryIndex,
  rebuildAutoMemoryIndexAtRoot,
  rebuildManagedAutoMemoryIndex,
  rebuildTeamAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import { buildManagedAutoMemoryPrompt } from './prompt.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import type { ScannedAutoMemoryDocument } from './scan.js';

// 【補足】書き手が付ける 2 種類の警告文の先頭部分（./index-budget.ts の INDEX_TRUNCATION_NOTICE_START /
// INDEX_SCAN_CAP_NOTICE_START と同じ文字列）。前者は予算超過、後者は走査上限でファイルを列挙しきれなかった場合。
const NOTICE_START =
  '\n\n> WARNING: MEMORY.md is too large; only part of it was written.';
const SCAN_NOTICE_START =
  '\n\n> WARNING: MEMORY.md does not list every topic file.';

// 【補足】テスト用の走査済み文書を作るファクトリ。説明（description）を 200 文字にしてあるため、
// インデックス行は 1 行 150 文字（MAX_INDEX_LINE_CHARS）ちょうどに切り詰められる。
// 150 文字 × 165 行 + 改行 164 = 24,914 文字で、166 行目は 25,000 文字の予算に入らない、という計算が各テストの前提。
// mtimeMs に index を入れ、番号が大きいほど新しい文書になる。
function doc(index: number): ScannedAutoMemoryDocument {
  return {
    scope: 'project',
    type: 'project',
    filePath: `/tmp/project/topic-${index}.md`,
    relativePath: `project/topic-${index}.md`,
    filename: `topic-${index}.md`,
    title: `Topic ${index}`,
    description: 'h'.repeat(200),
    category: 'uncategorized',
    keywords: [],
    usageScenarios: [],
    body: '',
    mtimeMs: index,
  };
}

// 【補足】インデックス本文からエントリ行（"- [" で始まる行）だけを取り出す。警告文の行は除外される。
function entries(index: string): string[] {
  return index.split('\n').filter((line) => line.startsWith('- ['));
}

// 【補足】主に書き手側（buildManagedAutoMemoryIndex 等）の診断文と、それがプロンプトへそのまま運ばれることの検証グループ。
describe('memory index omission diagnostics', () => {
  // 【補足】予算内なら警告文は一切付かず、プロンプトにも '> WARNING:' が出ないことを確認する。
  it('leaves an under-budget index unchanged and silent', () => {
    const index = buildManagedAutoMemoryIndex([
      { ...doc(0), description: 'A short fact' },
    ]);
    expect(index).toBe('- [Topic 0](project/topic-0.md) — A short fact');
    expect(buildManagedAutoMemoryPrompt('/tmp/memory', index)).not.toContain(
      '> WARNING:',
    );
  });

  // 【補足】170 件中 165 件だけが文字数予算に入るケース。原因は「各行が長すぎる」ではなく「累積の長さ」
  // （cumulative index entry length）と判定され、省いた 5 件の名前（先頭 3 件 + "+2 more"）が書かれること、
  // その警告文と残った全行がプロンプトにそのまま入り、読み手側で再度切り詰め（"Only part of it was loaded."）が起きないことを確認する。
  it('names character-budget omissions and carries them into the prompt', () => {
    const index = buildManagedAutoMemoryIndex(
      Array.from({ length: 170 }, (_, i) => doc(i)),
    );
    const kept = entries(index);
    expect(kept).toHaveLength(165);
    expect(kept.every((line) => line.length === 150)).toBe(true);
    expect(kept.join('\n').length).toBe(24_914);
    expect(index).toContain('cumulative index entry length');
    expect(index).not.toContain('index entries are too long');
    const notice =
      'Dropped 5 of 170 entries: "Topic 165", "Topic 166", "Topic 167", +2 more.';
    expect(index).toContain(notice);
    const prompt = buildManagedAutoMemoryPrompt('/tmp/memory', index);
    expect(prompt).toContain(notice);
    expect(prompt).not.toContain('Only part of it was loaded.');
    for (const line of kept) expect(prompt).toContain(line);
  });

  // 【補足】個々の行は上限内（150 文字）だが合計で予算を超える場合、「エントリ数が多すぎる」ではなく
  // frontmatter の名前・説明を短くする対処法を案内することを確認する。実際に説明を 95 文字に縮めると、
  // 170 件すべてが収まり警告が消えることも確かめ、案内した対処法が本当に有効であることを示している。
  it('offers description edits when legal entries collectively exceed the character budget', () => {
    const docs = Array.from({ length: 170 }, (_, i) => doc(i));
    const index = buildManagedAutoMemoryIndex(docs);
    expect(entries(index)).toHaveLength(165);
    expect(entries(index).every((line) => line.length === 150)).toBe(true);
    expect(index).toContain('cumulative index entry length');
    expect(index).not.toContain('too many index entries');
    expect(index).toContain('frontmatter names/descriptions');

    const shortened = buildManagedAutoMemoryIndex(
      docs.map((item) => ({
        ...item,
        description: item.description.slice(0, 95),
      })),
    );
    expect(entries(shortened)).toHaveLength(170);
    expect(shortened).not.toContain('> WARNING:');
    for (const item of docs)
      expect(shortened).toContain(`](${item.relativePath})`);
  });

  // 【補足】説明を空にした短い行 205 件では行数上限（200）だけが原因になる。'205 entries (limit: 200)' と、
  // 名前は 3 件まで（"Topic 203" は出さず "+2 more" にまとめる）であることを確認する。
  it('reports line-cap omissions with a bounded name sample', () => {
    const index = buildManagedAutoMemoryIndex(
      Array.from({ length: 205 }, (_, i) => ({ ...doc(i), description: '' })),
    );
    expect(entries(index)).toHaveLength(200);
    expect(index).toContain('205 entries (limit: 200)');
    expect(index).toContain(
      'Dropped 5 of 205 entries: "Topic 200", "Topic 201", "Topic 202", +2 more.',
    );
    expect(index).not.toContain('"Topic 203"');
    expect(buildManagedAutoMemoryPrompt('/tmp/memory', index)).toContain(index);
  });

  // 【補足】走査上限で 5 ファイルが読まれず（第 3 引数 omitted）、さらに読まれた 200 件のうち 35 件が文字数予算で落ちるケース。
  // 2 つの省略を別々の文（"35 of 200 entries" と "5 of 205 topic files"）で報告し、合算した表現は使わないこと、
  // それぞれに対応する対処法（長さを縮める / ファイル数を減らす）の両方が書かれることを確認する。
  it('accounts for both scan-cap and character-budget omissions', () => {
    const docs = Array.from({ length: 205 }, (_, i) => doc(i));
    const index = buildManagedAutoMemoryIndex(
      docs.slice(0, 200),
      undefined,
      docs.slice(200),
    );
    expect(entries(index)).toHaveLength(165);
    expect(index).toContain('Dropped 35 of 200 entries: "Topic 165"');
    expect(index).toContain('Dropped 5 of 205 topic files: "Topic 200"');
    expect(index).not.toContain('in total across both limits');
    expect(index).toContain(
      'Shorten topic-file paths or frontmatter names/descriptions, or merge/remove topic files.',
    );
    expect(index).toContain(
      'Merge topic files or remove obsolete ones to reduce the file count.',
    );
    expect(buildManagedAutoMemoryPrompt('/tmp/memory', index)).toContain(index);
  });

  // 【補足】走査上限による省略だけのケース。警告文は「too large」ではなく走査上限用の先頭文（SCAN_NOTICE_START）になり、
  // 対処法も「ファイル数を減らす」だけで、エントリを削れという予算向けの案内は出さないことを確認する。
  it('gives scan-only omissions a file-count cause and action', () => {
    const docs = Array.from({ length: 205 }, (_, i) => ({
      ...doc(i),
      description: '',
    }));
    const index = buildManagedAutoMemoryIndex(
      docs.slice(0, 200),
      undefined,
      docs.slice(200),
    );
    expect(entries(index)).toHaveLength(200);
    expect(entries(index).join('\n').length).toBeLessThan(25_000);
    expect(index).toContain(SCAN_NOTICE_START);
    expect(index).toContain('Dropped 5 of 205 topic files: "Topic 200"');
    expect(index).toContain(
      'Merge topic files or remove obsolete ones to reduce the file count.',
    );
    expect(index).not.toContain('MEMORY.md is too large');
    expect(index).not.toContain('Prune or merge entries');
    expect(buildManagedAutoMemoryPrompt('/tmp/memory', index)).toContain(index);
  });

  // 【補足】性能の検証。省略された 8 文書の title をゲッター（`get title()`、Java の getter メソッドに相当するが
  // プロパティアクセスで呼ばれる）にして、読まれた番号を inspected に記録する。表示に使う先頭 3 件しか
  // 整形（title 参照）しないこと＝省略が大量でも全件を描画しないことを確認する。
  it('formats only the omitted names that can appear in the bounded sample', () => {
    const inspected: number[] = [];
    const omitted = Array.from({ length: 8 }, (_, i) => ({
      ...doc(200 + i),
      get title() {
        inspected.push(i);
        return `Omitted ${i}`;
      },
    }));
    const index = buildManagedAutoMemoryIndex(
      Array.from({ length: 200 }, (_, i) => ({ ...doc(i), description: '' })),
      undefined,
      omitted,
    );
    expect(inspected).toEqual([0, 1, 2]);
    expect(index).toContain(
      'Dropped 8 of 208 topic files: "Omitted 0", "Omitted 1", "Omitted 2", +5 more.',
    );
  });

  // 【補足】チームインデックスでは説明が同じ文書を 1 行にまとめる（"(also: …)"）。199 番を 198 番と同じ説明にすると
  // 200 文書が 199 行になり、エントリの省略は「199 件中 34 件」、ファイルの省略は「205 件中 5 件」と、
  // 行（エントリ）単位とファイル単位を混同せず別々に数えることを確認する。
  it('does not add grouped team entry omissions to topic-file omissions', () => {
    const docs = Array.from({ length: 205 }, (_, i) => ({
      ...doc(i),
      description: `${i} ${'h'.repeat(200)}`,
    }));
    docs[199].description = docs[198].description;
    const index = buildTeamAutoMemoryIndex(docs.slice(0, 200), docs.slice(200));
    expect(entries(index)).toHaveLength(165);
    expect(index).toContain('Dropped 34 of 199 entries:');
    expect(index).toContain('Dropped 5 of 205 topic files:');
    expect(index).not.toContain('in total across both limits');
    expect(buildManagedAutoMemoryPrompt('/tmp/memory', index)).toContain(index);
  });

  // 【補足】読み手側の検証。250 行 + 末尾に 25,003 文字の行がある手編集のインデックスを渡す。巨大な行は 200 行の上限で
  // どのみち除外されるので、「行を短くせよ」と責めず、「短くしても行数は減らない、削るか統合せよ」と案内すること、
  // 先頭 200 行は保持されることを確認する。
  it('does not blame a reader entry already excluded by the line cap', () => {
    const lines = Array.from(
      { length: 250 },
      (_, i) => `- [Topic ${i}](topic-${i}.md)`,
    );
    const prompt = buildManagedAutoMemoryPrompt(
      '/tmp/memory',
      [...lines, 'x'.repeat(25_003)].join('\n'),
    );
    for (const line of lines.slice(0, 200)) expect(prompt).toContain(line);
    expect(prompt).toContain('Shortening entries cannot reduce the line count');
    expect(prompt).not.toContain('Keep index entries to one line at most');
    expect(prompt).toContain('prune or merge entries');
    expect(prompt).not.toContain('also exceed the character budget');
  });

  // 【補足】書き手側の同種の検証。201 件目だけパスが巨大でも、それは行数上限で除外される候補外のエントリなので、
  // 原因を「エントリが長すぎる」ではなく「累積の長さ」と判定すること（省略は文字数で 35 件 + 行数で 1 件 = 36 件）を確認する。
  it('does not blame a long entry already excluded by the line cap', () => {
    const docs = Array.from({ length: 200 }, (_, i) => doc(i));
    docs.push({
      ...doc(200),
      relativePath: `reference/${'x'.repeat(25_003)}.md`,
    });
    const index = buildManagedAutoMemoryIndex(docs);
    expect(entries(index)).toHaveLength(165);
    expect(index).toContain('cumulative index entry length');
    expect(index).not.toContain('index entries are too long');
    expect(index).toContain('Dropped 36 of 201 entries:');
  });

  // 【補足】最悪ケースの長さの検証。長い日本語タイトル（'名' × 120）で、エントリ省略とファイル省略の両方の名前サンプルを含む
  // 警告文でも 1024 文字以内に収まることを確認する。読み手側は 1024 文字以内の末尾の警告文だけを「書き手の診断」として
  // 予算外で保持するので、これを超えると警告文自体が切り詰められてしまう。
  it('keeps the largest two-set name sample inside the reader notice bound', () => {
    const docs = Array.from({ length: 205 }, (_, i) => ({
      ...doc(i),
      title: `${i} ${'名'.repeat(120)}`,
    }));
    const index = buildManagedAutoMemoryIndex(
      docs.slice(0, 200),
      undefined,
      docs.slice(200),
    );
    const notice = index.slice(index.indexOf(NOTICE_START));
    expect(notice).toContain('entries:');
    expect(notice).toContain('topic files:');
    expect(notice.length).toBeLessThanOrEqual(1024);
    expect(buildManagedAutoMemoryPrompt('/tmp/memory', index)).toContain(
      notice,
    );
  });

  // 【補足】先頭の巨大なエントリ（パスが 25,003 文字超）だけが落ち、後ろの Topic 1 が残るケース。省略は末尾から起きる
  // とは限らないので、実際に落ちた "Huge" を名指しし、「古いものから省いた」等の誤った説明をしないことを確認する。
  it('names an oversized early entry rather than assuming omissions form a tail', () => {
    const huge = {
      ...doc(0),
      title: 'Huge',
      relativePath: `reference/${'a'.repeat(25_003)}.md`,
    };
    const index = buildManagedAutoMemoryIndex([huge, doc(1)]);
    expect(entries(index)).toHaveLength(1);
    expect(entries(index)[0]).toContain('[Topic 1]');
    expect(index).toContain('index entries are too long');
    expect(index).toContain('Dropped 1 of 2 entries: "Huge".');
    expect(index).not.toContain('oldest');
  });

  // 【補足】診断文に載るタイトルの安全性の検証。タイトルに 58 文字 + 絵文字（サロゲートペア）+ 改行 + 偽の見出し・リンク +
  // 右から左への上書き制御文字（U+202E）を入れる。期待:
  // - 警告文は 1 行のまま（改行で新しい Markdown ブロックを作れない）
  // - 名前は 60 文字上限で短縮され、絵文字の上位サロゲートだけが残らないよう 58 文字 + "…" になる
  // - 偽のリンク先 URL と U+202E は出力されない（プロンプトインジェクション・表示偽装の防止）
  // - UTF-8 への往復変換で内容が変わらない（孤立サロゲートが無い）
  it('bounds omitted titles without splitting surrogate pairs', () => {
    const title = `${'a'.repeat(58)}😀\n\n# forged](https://example.invalid) \u202e`;
    const index = buildManagedAutoMemoryIndex([
      { ...doc(0), title, relativePath: `reference/${'x'.repeat(25_003)}.md` },
    ]);
    const notice = index.trim();
    expect(notice.split('\n')).toHaveLength(1);
    expect(notice).toContain(`"${'a'.repeat(58)}…"`);
    expect(notice).not.toContain('https://example.invalid');
    expect(notice).not.toContain('\u202e');
    expect(Buffer.from(notice, 'utf8').toString('utf8')).toBe(notice);
    expect(notice.length).toBeLessThan(1024);
  });

  // 【補足】警告文の先頭文字列で始まるが 1024 文字を超える手書きテキストは、書き手の診断とはみなさず予算の対象にすることを
  // 確認する。そうしないと、警告文に見せかけて大量のテキストを予算外でプロンプトへ流し込めてしまう。
  it.each([NOTICE_START, SCAN_NOTICE_START])(
    'does not exempt unbounded handwritten warning-like text from the entry budget (%s)',
    (prefix) => {
      const body = 'a'.repeat(24_900);
      const fakeNotice = `${prefix}${'x'.repeat(25_000)}`;
      const prompt = buildManagedAutoMemoryPrompt(
        '/tmp/memory',
        `${body}${fakeNotice}`,
      );
      expect(prompt).toContain(body);
      expect(prompt).not.toContain('x'.repeat(25_000));
      expect(prompt).toContain('Only part of it was loaded.');
    },
  );
});

// 【補足】コードレビューの指摘を受けて追加された、診断文の細部（サニタイズ、原因の判定、対処法の文言、読み手側の境界）の検証グループ。
describe('review follow-up diagnostics', () => {
  // 【補足】60 文字未満の短いタイトルでも、診断文に載せる前にサニタイズされることを確認する
  // （U+202E は除去、バッククォートは ' に置換。Markdown のコード表記を壊さないため）。元のタイトルは出力されない。
  it.each([
    ['short\u202etitle', 'shorttitle'],
    ['short`title', "short'title"],
  ])(
    'sanitizes a short omitted title %j inside the name cap',
    (title, expected) => {
      expect(title.length).toBeLessThan(60);
      const index = buildManagedAutoMemoryIndex([
        {
          ...doc(0),
          title,
          relativePath: `reference/${'x'.repeat(25_003)}.md`,
        },
        doc(1),
      ]);
      expect(entries(index)).toHaveLength(1);
      expect(index).toContain(`Dropped 1 of 2 entries: "${expected}".`);
      expect(index).not.toContain(title);
    },
  );

  // 【補足】文字数予算の超過時の対処法が、トピックファイル（再構築しても残る正本）の修正を案内し、
  // 生成されたインデックスだけを編集しても再構築で消えると注意していることを確認する。
  it('targets durable topic-file changes for character-budget pressure', () => {
    const index = buildManagedAutoMemoryIndex(
      Array.from({ length: 170 }, (_, i) => doc(i)),
    );
    expect(index).toContain('cumulative index entry length');
    expect(index).toContain(
      'Shorten topic-file paths or frontmatter names/descriptions, or merge/remove topic files.',
    );
    expect(index).toContain(
      'Editing only the generated index will not survive a rebuild.',
    );
  });

  // 【補足】150 文字を超える行が 1 つあっても合計は予算内で、原因が純粋に行数（205 > 200）だけのケース。
  // 長さに関する助言（説明を省け・詳細をトピックファイルへ移せ）は出さず、統合・削除だけを案内することを確認する。
  it('does not prescribe writer length advice for a pure line-count overflow', () => {
    const docs = Array.from({ length: 205 }, (_, i) => ({
      ...doc(i),
      description: '',
    }));
    docs[7].relativePath = `reference/${'x'.repeat(170)}.md`;
    const index = buildManagedAutoMemoryIndex(docs);
    const kept = entries(index);
    expect(kept).toHaveLength(200);
    expect(kept.some((line) => line.length > 150)).toBe(true);
    expect(kept.join('\n').length).toBeLessThan(25_000);
    expect(index).toContain('205 entries (limit: 200)');
    expect(index).toContain(
      'Merge topic files or remove obsolete ones to reduce the index.',
    );
    expect(index).not.toContain('Overlong entries already omit descriptions.');
    expect(index).not.toContain('move detail into topic files');
  });

  // 【補足】パスが巨大なエントリは既に説明が省かれている（リンクだけで 1 行の上限を超えるため）。その場合の原因は
  // 「エントリが長すぎる」で、対処法は「説明を短くせよ」ではなくパスや frontmatter の名前を短くせよ、になることを確認する。
  // 説明を空にしても全く同じ出力になることで、説明が結果に影響していないことも確かめている。
  it('names paths and frontmatter instead of an already-omitted description', () => {
    const huge = {
      ...doc(0),
      relativePath: `reference/${'x'.repeat(25_003)}.md`,
    };
    const index = buildManagedAutoMemoryIndex([huge, doc(1)]);
    expect(index).toContain('index entries are too long');
    expect(index).toContain('Overlong entries already omit descriptions.');
    expect(index).toContain(
      'Shorten their topic-file paths or frontmatter names',
    );
    expect(index).not.toContain('move detail into topic files');
    expect(
      buildManagedAutoMemoryIndex([{ ...huge, description: '' }, doc(1)]),
    ).toBe(index);
  });

  // 【補足】200 番目の文書 Hidden のパスを空白 49 個（%20 にエンコードされて長くなる）にして 150 文字超の行にする。
  // Hidden は予算の都合で落ちるが、超過の原因ではない（通常の行だけでも予算を超える）ので、
  // 「エントリが長すぎる」ではなく「累積の長さ」の助言のままであることを確認する。Hidden のパスを短くしても
  // 残るエントリが同じであることで、Hidden を責めても改善しないことを示している。extraEntry=true では行数超過も重ねる。
  it.each([false, true])(
    'keeps cumulative-length advice when a dropped overlong candidate is not the cause (extra entry=%s)',
    (extraEntry) => {
      const ordinary = Array.from({ length: 199 }, (_, i) => doc(i));
      const hidden = {
        ...doc(199),
        title: 'Hidden',
        relativePath: `reference/${' '.repeat(49)}xx.md`,
      };
      const docs = [...ordinary, hidden, ...(extraEntry ? [doc(200)] : [])];
      const index = buildManagedAutoMemoryIndex(docs);
      const kept = entries(index);
      expect(kept).toHaveLength(165);
      expect(kept.every((line) => line.length === 150)).toBe(true);
      expect(kept.some((line) => line.includes('[Hidden]'))).toBe(false);
      expect(index).toContain('cumulative index entry length');
      expect(index).not.toContain('index entries are too long');
      expect(index).not.toContain(
        'Overlong entries already omit descriptions.',
      );
      expect(index).toContain(
        'Shorten topic-file paths or frontmatter names/descriptions, or merge/remove topic files.',
      );
      expect(
        entries(
          buildManagedAutoMemoryIndex([
            ...ordinary,
            { ...hidden, relativePath: 'reference/hidden.md' },
            ...(extraEntry ? [doc(200)] : []),
          ]),
        ),
      ).toEqual(kept);
    },
  );

  // 【補足】読み手側の検証。ちょうど 200 行のエントリと書き手の警告文の間に空行が 1〜2 行余分に入っていても、
  // 空行をエントリとして数えて行数超過と誤判定しない（"Only part of it was loaded." を出さない）ことを確認する。
  it.each([1, 2])(
    'does not count %i extra notice-separator blank lines as entries',
    (extra) => {
      const lines = Array.from(
        { length: 200 },
        (_, i) => `- [Topic ${i}](topic-${i}.md)`,
      );
      for (const prefix of [NOTICE_START, SCAN_NOTICE_START]) {
        const notice = `${prefix} Dropped 1 of 201 topic files: "Hidden".`;
        const prompt = buildManagedAutoMemoryPrompt(
          '/tmp/memory',
          `${lines.join('\n')}${'\n'.repeat(extra)}${notice}`,
        );
        for (const line of lines) expect(prompt).toContain(line);
        expect(prompt).toContain(notice);
        expect(prompt).not.toContain('Only part of it was loaded.');
      }
    },
  );

  // 【補足】読み手側の検証。201 行のうち 8 行目が 150 文字超だが、先頭 200 行の合計は予算内。largeTail=true では
  // 行数上限で除外される 201 行目を巨大にする。どちらでも「行を短くせよ」ではなく行数に関する助言
  // （短くしても行数は減らない、削るか統合せよ）になり、先頭 200 行は保持されることを確認する。
  it.each([false, true])(
    'uses count advice with an overlong reader candidate and excluded-large-tail=%s',
    (largeTail) => {
      const lines = Array.from(
        { length: 201 },
        (_, i) => `- [Topic ${i}](topic-${i}.md)`,
      );
      lines[7] = `- [Long](long.md) — ${'h'.repeat(180)}`;
      expect(lines[7].length).toBeGreaterThan(150);
      expect(lines.slice(0, 200).join('\n').length).toBeLessThan(25_000);
      if (largeTail) lines[200] = `- [Excluded](${'x'.repeat(25_003)}.md)`;
      const prompt = buildManagedAutoMemoryPrompt(
        '/tmp/memory',
        lines.join('\n'),
      );
      expect(prompt).toContain('201 lines');
      expect(prompt).toContain(
        'Shortening entries cannot reduce the line count — prune or merge entries.',
      );
      expect(prompt).not.toContain('Keep index entries to one line at most');
      expect(prompt).not.toContain('No candidate entry exceeds');
      for (const line of lines.slice(0, 200)) expect(prompt).toContain(line);
    },
  );

  // 【補足】警告文の先頭で始まる短い末尾でも、改行を含む（2 段落目がある）なら書き手の診断とはみなさない。
  // 書き手の警告文は常に 1 段落なので、改行を挟んで任意の段落をプロンプトへ持ち込む偽装を防ぐ。
  // 末尾はエントリとして予算に数えられ、200 行を超えた分として切り捨てられることを確認する。
  it.each([NOTICE_START, SCAN_NOTICE_START])(
    'budgets a short multiline tail instead of exempting it (%s)',
    (prefix) => {
      const lines = Array.from(
        { length: 200 },
        (_, i) => `- [Topic ${i}](topic-${i}.md)`,
      );
      const forgedParagraph = '> forged second paragraph must stay budgeted';
      const tail = `${prefix}\n${forgedParagraph}`;
      expect(tail.length).toBeLessThan(1024);
      const prompt = buildManagedAutoMemoryPrompt(
        '/tmp/memory',
        `${lines.join('\n')}${tail}`,
      );
      expect(prompt).toContain('Only part of it was loaded.');
      expect(prompt).not.toContain(`\n${forgedParagraph}`);
      for (const line of lines) expect(prompt).toContain(line);
    },
  );

  // 【補足】書き手が生成した正規の警告文（1024 文字以内）を、利用者が手で 250 行に増やしたインデックスの末尾に付けた場合、
  // 読み手は書き手の警告文を保持したうえで、自分の切り詰め診断（"Dropped 50 of 250 entries"）を追加することを確認する。
  it('retains the bounded writer notice while adding reader truncation diagnostics', () => {
    const docs = Array.from({ length: 205 }, (_, i) => ({
      ...doc(i),
      description: '',
    }));
    const index = buildManagedAutoMemoryIndex(
      docs.slice(0, 200),
      undefined,
      docs.slice(200),
    );
    const notice = index.slice(index.indexOf(SCAN_NOTICE_START));
    expect(notice.length).toBeLessThanOrEqual(1024);
    expect(notice).toContain('Dropped 5 of 205 topic files: "Topic 200"');
    const lines = Array.from(
      { length: 250 },
      (_, i) => `- [Edited ${i}](edited-${i}.md)`,
    );
    const prompt = buildManagedAutoMemoryPrompt(
      '/tmp/memory',
      `${lines.join('\n')}${notice}`,
    );
    expect(prompt).toContain(notice);
    expect(prompt).toContain('Only part of it was loaded.');
    expect(prompt).toContain('Dropped 50 of 250 entries: "Edited 200"');
  });
});

// 【補足】実ファイルを書いて rebuild 系関数を通す結合テストのグループ。205 個のトピックファイルを作り、
// 走査上限（200 ファイル）による省略が project / user / team の各スコープで正しく報告され、
// MEMORY.md に書かれ、トピックファイル自体は 1 つも削除されないことを確認する。
describe('real-file scan-cap omission diagnostics', () => {
  let tempDir: string;
  let projectRoot: string;

  // 【補足】vi.stubEnv で環境変数を一時的に差し替える（afterEach の vi.unstubAllEnvs で元に戻す）。
  // QWEN_CODE_MEMORY_BASE_DIR でメモリの保存先を一時ディレクトリへ、QWEN_CODE_MEMORY_LOCAL=0 でリポジトリ内ではなく
  // ベースディレクトリ側に保存させる。.git ディレクトリはチームメモリのルート（リポジトリ内）解決のために作る【推測】。
  // パスのキャッシュは clearAutoMemoryRootCache() で毎回クリアする。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-index-notice-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', path.join(tempDir, 'runtime'));
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
    vi.stubEnv('QWEN_CODE_MEMORY_PROJECT_SCOPE', 'workspace');
    clearAutoMemoryRootCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】指定スコープのメモリルート配下の project/ に、n000.md〜n204.md の 205 ファイルを並行に作成する。
  // fs.utimes で更新日時を 1 秒ずつずらし、番号が大きいほど新しくなるようにする（mtime 順の選択を検証するため）。
  async function createStore(scope: 'project' | 'user' | 'team') {
    const root =
      scope === 'project'
        ? getAutoMemoryRoot(projectRoot)
        : scope === 'user'
          ? getUserAutoMemoryRoot()
          : getTeamAutoMemoryRoot(projectRoot);
    const dir = path.join(root, 'project');
    await fs.mkdir(dir, { recursive: true });
    await Promise.all(
      Array.from({ length: 205 }, async (_, i) => {
        const name = String(i).padStart(3, '0');
        const file = path.join(dir, `n${name}.md`);
        await fs.writeFile(
          file,
          `---\nname: Topic-${name}\ndescription: Fact-${i}\ntype: project\n---\nbody`,
        );
        const time = new Date(1_700_000_000_000 + i * 1000);
        await fs.utimes(file, time, time);
      }),
    );
    return { root, dir };
  }

  // 【補足】各スコープの公開 rebuild 関数で再構築した結果を検証する。
  // - project / user: 走査は mtime の新しい順なので n204〜n005 の 200 件が読まれ、n004〜n000 の 5 件が省略される。
  //   project はさらに警告文の分も予算に含める（行数上限を 2 行減らす）ため 198 件だけが残り、
  //   "Topic-006", "Topic-005" の 2 件がエントリ省略として報告される。全体は 200 行・25,000 文字以内。
  // - team: Git でコミットされるため決定的なパス順で走査し、n000〜n199 が残り n200〜n204 が省略される。
  // いずれも走査上限用の警告文と対処法が付き、MEMORY.md の内容が戻り値と一致し、205 ファイルはすべて残る。
  // `as const` で配列要素をリテラル型 'project' | 'user' | 'team' に固定し、createStore の引数型に合わせている。
  it.each(['project', 'user', 'team'] as const)(
    'keeps the newest %s topics within budget and reports scan omissions',
    async (scope) => {
      const { root, dir } = await createStore(scope);
      const index =
        scope === 'project'
          ? await rebuildManagedAutoMemoryIndex(projectRoot)
          : scope === 'user'
            ? await rebuildUserAutoMemoryIndex()
            : (await rebuildTeamAutoMemoryIndex(projectRoot))!;
      const expected = Array.from(
        { length: scope === 'project' ? 198 : 200 },
        (_, offset) => {
          const i = scope === 'team' ? offset : 204 - offset;
          const name = String(i).padStart(3, '0');
          return `- [Topic-${name}](project/n${name}.md) — Fact-${i}`;
        },
      );
      expect(entries(index)).toEqual(expected);
      if (scope === 'project') {
        expect(index.split('\n')).toHaveLength(200);
        expect(index.length).toBeLessThanOrEqual(25_000);
        expect(index).toContain(
          'Dropped 2 of 200 entries: "Topic-006", "Topic-005".',
        );
      }
      expect(index).toContain('Dropped 5 of 205 topic files:');
      expect(index).toContain(
        scope === 'team'
          ? '"Topic-200", "Topic-201", "Topic-202", +2 more.'
          : '"Topic-004", "Topic-003", "Topic-002", +2 more.',
      );
      expect(index).toContain('Scan limit: 200 files.');
      expect(index).toContain(SCAN_NOTICE_START);
      expect(index).toContain(
        'Merge topic files or remove obsolete ones to reduce the file count.',
      );
      expect(index).not.toContain('MEMORY.md is too large');
      expect(index).not.toContain('Prune or merge entries');
      expect(index).not.toContain('in total across both limits');
      expect(index.length - index.indexOf(SCAN_NOTICE_START)).toBeLessThan(
        1024,
      );
      expect(buildManagedAutoMemoryPrompt('/tmp/memory', index)).toContain(
        index,
      );
      expect(await fs.readFile(path.join(root, 'MEMORY.md'), 'utf8')).toBe(
        index,
      );
      expect(
        (await fs.readdir(dir)).filter((name) => name.endsWith('.md')),
      ).toHaveLength(205);
    },
  );

  // 【補足】任意のルートを再構築する互換用の rebuildAutoMemoryIndexAtRoot()（./user-dream.ts や CLI のメモリ取り込みから使われる）
  // では、team スコープでも mtime 順の選択を保つこと（n204〜n005 が残り n004〜n000 が省略される）、
  // 行数上限の文言ではなく走査上限の警告文で報告することを確認する。
  it.each(['project', 'user', 'team'] as const)(
    'review follow-up diagnostics: arbitrary-root %s rebuilding preserves mtime selection and names scan omissions',
    async (scope) => {
      const { root, dir } = await createStore(scope);
      const index = await rebuildAutoMemoryIndexAtRoot(root, scope);
      const expected = Array.from({ length: 200 }, (_, offset) => {
        const i = 204 - offset;
        const name = String(i).padStart(3, '0');
        return `- [Topic-${name}](project/n${name}.md) — Fact-${i}`;
      });
      expect(entries(index)).toEqual(expected);
      expect(index).toContain(SCAN_NOTICE_START);
      expect(index).toContain('Dropped 5 of 205 topic files:');
      expect(index).toContain(
        '"Topic-004", "Topic-003", "Topic-002", +2 more.',
      );
      expect(index).toContain('Merge topic files or remove obsolete ones');
      expect(index).not.toContain('MEMORY.md is too large');
      expect(index).not.toContain('205 entries (limit: 200)');
      expect(await fs.readFile(path.join(root, 'MEMORY.md'), 'utf8')).toBe(
        index,
      );
      expect(
        (await fs.readdir(dir)).filter((name) => name.endsWith('.md')),
      ).toHaveLength(205);
    },
  );
});
