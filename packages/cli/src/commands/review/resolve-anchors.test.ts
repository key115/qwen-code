/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAnchorsCommand, validateRequests } from './resolve-anchors.js';

// 【補足】このファイルの役割: `qwen review resolve-anchors` サブコマンド（resolve-anchors.ts）のテスト。
// レビュー指摘（finding）が引用したコード片（anchor）を差分（diff）と照合し、GitHub へ
// 投稿するための正しい行番号に変換する処理の「入口の検証」と「コマンドとしての入出力」を確かめる。
// - validateRequests: 入力 JSON 配列の形式チェック（ID 重複・anchor 欠落・不正な line 等）
// - resolveAnchorsCommand.handler: 実際の yargs ハンドラーをファイル入出力込みで実行
// 照合アルゴリズム自体は lib/anchors.ts 側のテストで詳細に検証済みで、ここでは境界部分を見る。
// 【補足】ok は正常な 1 件分の指摘。各テストでスプレッド構文 { ...ok, ... } で一部だけ変えて使う
// （Java でいえばビルダーで 1 フィールドだけ差し替えたコピーを作るイメージ）。

const ok = { id: 'f1', path: 'src/a.ts', anchor: 'const x = 1;' };

describe('validateRequests', () => {
  it('accepts a well-formed batch and keeps an optional claimed line', () => {
    // 【補足】正常系: 任意項目の line（エージェントが主張する行番号）はそのまま保持される。
    expect(validateRequests([ok, { ...ok, id: 'f2', line: 7 }])).toEqual([
      { id: 'f1', path: 'src/a.ts', anchor: 'const x = 1;' },
      { id: 'f2', path: 'src/a.ts', anchor: 'const x = 1;', line: 7 },
    ]);
  });

  it('rejects duplicate ids rather than resolving them into a wrong answer', () => {
    // The report splits into `resolved` and `unmatched`, so the caller cannot
    // re-join by position — it joins by id. Two findings sharing an id means one
    // of them gets the other's line, and a comment lands on code it is not
    // about. That failure is silent and looks exactly like success, so the
    // duplicate is refused at the door.
    // レポートは resolved と unmatched に分かれる。
    // 呼び出し側は並び順で元に戻せず、ID で対応付ける。
    // 同じ ID の指摘があると片方に他方の行番号を割り当て、無関係のコードにコメントを投稿しても成功したように見える。
    // このため重複 ID は最初に拒否する。
    expect(() => validateRequests([ok, { ...ok, anchor: 'other();' }])).toThrow(
      /Duplicate finding id\(s\): f1/,
    );
  });

  it('rejects a missing or empty anchor', () => {
    // 【補足】anchor はキー自体が無い場合も空文字の場合も拒否する（照合の手掛かりが無いため）。
    expect(() => validateRequests([{ id: 'f1', path: 'src/a.ts' }])).toThrow(
      /"anchor"/,
    );
    expect(() => validateRequests([{ ...ok, anchor: '' }])).toThrow(/"anchor"/);
  });

  // 【補足】it.each は配列の各値で同じテストを繰り返すパラメータ化テスト（JUnit の
  // @ParameterizedTest 相当）。%s にその値が埋め込まれてテスト名になる。
  // 文字列 '42'・負数・0・小数・NaN・無限大はいずれも「1 以上の整数」でないので拒否される。
  it.each(['42', -1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid claimed line %s',
    (line) => {
      // The same rule the `findings` validator applies: the two validators in
      // one pipeline must agree, so an entry that passes here cannot hard-fail
      // there.
      // 同じ処理経路を通る findings の位置情報検証と同じ条件を使う。
      // ここで受理した値が後段の検証でエラーにならないよう、両者を一致させる。
      expect(() => validateRequests([{ ...ok, line }])).toThrow(
        /invalid "line"/,
      );
    },
  );

  it('names the offending index for a null element instead of crashing', () => {
    // `typeof null === 'object'`, so indexing it threw a bare TypeError that said
    // nothing about which entry was wrong — while every other malformed input got
    // a message naming the index and the field.
    // typeof null は 'object' であり、添字でアクセスすると、どの項目が間違っているか分からない TypeError になる。
    // 他の不正な入力と同様、配列の位置とフィールド名を知らせる。
    expect(() => validateRequests([ok, null])).toThrow(/index 1 is null/);
    expect(() => validateRequests([['a']])).toThrow(/not an object/);
  });

  it('rejects input that is not an array', () => {
    // 【補足】配列でなく単一オブジェクトを渡した場合も明確なメッセージで拒否する。
    expect(() => validateRequests({ id: 'f1' })).toThrow(/JSON array/);
  });
});

// The matching library is unit-tested to death, and none of it reaches Step 7
// unless this command's JSON boundary — validation, the resolved/unmatched
// partition, the stats, the serialized shape — holds. A regression there breaks
// posting while every `anchors.ts` test stays green.
// 対応付けを行うライブラリの単体テストだけでは、ステップ 7 までの経路を確認できない。
// コマンドの JSON 入出力における検証、resolved と unmatched への振り分け、統計、シリアライズ後の形式に不具合があると、anchors.ts のテストがすべて成功しても投稿が壊れる。
// 【補足】ここからはコマンド全体のテスト。DIFF は pay.ts に 3 行追加した最小の unified diff で、
// 新ファイル側の行番号は 10 行目（function pay）から始まり、追加行は 11・12・13 行目になる。
describe('resolve-anchors (command boundary)', () => {
  let dir: string;
  const DIFF = [
    'diff --git a/src/pay.ts b/src/pay.ts',
    '--- a/src/pay.ts',
    '+++ b/src/pay.ts',
    '@@ -10,1 +10,4 @@',
    ' function pay(amt) {',
    '+  if (amt < 0) return;',
    '+  charge(amt);',
    '+  log("alpha bravo charlie delta echo foxtrot golf hotel india juliet");',
    '',
  ].join('\n');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'resolve-anchors-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  // 【補足】各テストごとに一時ディレクトリを作り直し、終わったら削除する（テスト間の独立性）。

  /** Drive the real yargs handler, as `qwen review resolve-anchors` does. */
  // qwen review resolve-anchors と同じく、実際の yargs ハンドラーを呼ぶ。
  // 【補足】handler の型は yargs の汎用型なので、テスト用に (a: unknown) => void へ
  // キャストして引数オブジェクトを直接渡している。出力ファイルを読み戻して返す。
  function run(findings: unknown): Record<string, unknown> {
    const diff = join(dir, 'diff.txt');
    const input = join(dir, 'in.json');
    const out = join(dir, 'out.json');
    writeFileSync(diff, DIFF);
    writeFileSync(input, JSON.stringify(findings));
    (resolveAnchorsCommand.handler as (a: unknown) => void)({
      diff,
      input,
      out,
    });
    return JSON.parse(readFileSync(out, 'utf8'));
  }

  /** Drive the real handler and return the report plus everything on stderr. */
  // 実際のハンドラーを呼び、レポートと標準エラー出力の全内容を返す。
  // 【補足】vi.spyOn で process.stderr.write を差し替え、書き込まれた文字列を変数に貯める。
  // finally の mockRestore() で必ず元に戻し、他テストへ影響させない。
  function runWithStderr(findings: unknown): {
    report: Record<string, unknown>;
    stderr: string;
  } {
    let stderr = '';
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        stderr +=
          typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
        return true;
      });
    try {
      return { report: run(findings), stderr };
    } finally {
      spy.mockRestore();
    }
  }

  it('partitions resolved and unmatched, and reports honest stats', () => {
    // 【補足】4 種類の指摘を一度に流し、resolved（照合成功）と unmatched（失敗）への振り分けと
    // 統計（stats）が正直に数えられているかを確かめる。
    const { report: raw, stderr } = runWithStderr([
      // resolves, and corrects a miscounted line
      // 対応する行が見つかり、数え間違えた行番号を修正する。
      { id: 'a', path: 'src/pay.ts', anchor: '  charge(amt);', line: 99 },
      // multi-line, counted correctly
      // 複数行で、行番号は正しく数えられている。
      {
        id: 'b',
        path: 'src/pay.ts',
        anchor: '  if (amt < 0) return;\n  charge(amt);',
        line: 11,
      },
      // the file is not in the diff at all
      // ファイル自体が差分にない。
      { id: 'c', path: 'src/ghost.ts', anchor: 'nope();' },
      // a mid-line fragment of the long added line — the substring tier
      // 長い追加行の途中の断片。
      // 部分文字列による照合を使う場合。
      { id: 'd', path: 'src/pay.ts', anchor: 'golf hotel india' },
    ]);
    const report = raw as {
      resolved: Array<Record<string, unknown>>;
      unmatched: Array<Record<string, unknown>>;
      stats: Record<string, number>;
    };
    // 【補足】期待値の読み方:
    //  1. a: 主張 99 行目だが実際は 12 行目 → line=12, claimedLine=99, drift(ずれ)=87
    //  2. b: 2 行のアンカー → startLine=11 から line=12 までの範囲
    //  3. d: 追加行の一部だけ一致 → tier='substring-added'（部分一致の段階）で 13 行目
    //  4. c: 差分に無いファイル → unmatched

    expect(report.resolved.map((r) => r['id'])).toEqual(['a', 'b', 'd']);
    expect(report.resolved[0]).toMatchObject({
      line: 12,
      claimedLine: 99,
      drift: 87,
    });
    expect(report.resolved[1]).toMatchObject({ startLine: 11, line: 12 });
    expect(report.resolved[2]).toMatchObject({
      line: 13,
      tier: 'substring-added',
    });
    expect(report.unmatched.map((r) => r['id'])).toEqual(['c']);
    expect(report.stats).toMatchObject({
      total: 4,
      resolved: 3,
      unmatched: 1,
      drifted: 1,
      substring: 1,
    });
    // The signal Step 7 reads to give fragment anchors a second look.
    // ステップ 7 で、断片だけが一致した位置を再確認するために参照する情報。
    expect(stderr).toContain('1 matched inside a longer hunk line');
  });

  it('fails loudly on malformed input rather than resolving part of it', () => {
    // 【補足】1 件でも不正なら、一部だけ解決して出力するのではなく全体を例外で止める。
    // 中途半端な結果が投稿されると取り違えに気付けないため。
    expect(() => run([{ id: 'a', path: 'src/pay.ts' }])).toThrow(/"anchor"/);
  });

  it('creates the output directory the caller chose', () => {
    // `mkdirSync` created `.qwen/tmp` — our directory — and then wrote to the
    // caller's, which may be somewhere else entirely. `--out reports/x.json` is
    // a legal request and it answered with ENOENT. The sibling `compose-review`
    // had it right all along; this one did not copy it.
    // mkdirSync は実装側の .qwen/tmp を作っていたが、その後の書き込み先は呼び出し側が指定する別のディレクトリの場合もある。
    // 有効な --out reports/x.json に ENOENT を返していた。
    // 隣の compose-review はすでに正しく処理していた。
    const diff = join(dir, 'diff.txt');
    const input = join(dir, 'in.json');
    const out = join(dir, 'nested', 'deeper', 'anchors.json');
    writeFileSync(diff, DIFF);
    writeFileSync(input, JSON.stringify([]));

    (resolveAnchorsCommand.handler as (a: unknown) => void)({
      diff,
      input,
      out,
    });

    expect(JSON.parse(readFileSync(out, 'utf8')).stats.total).toBe(0);
  });

  it('routes each finding to its own file in a multi-file diff', () => {
    // The batch is keyed by path, and every earlier test used a one-file diff —
    // so the routing itself (`byPath.get`) was never exercised against a second
    // real file. A bug that leaked lines across files would have passed.
    // 一括処理はパスをキーにする。
    // 従来は差分にファイルが 1 個しかなく、byPath.get が別の実ファイルに正しく振り分けるかを確認できず、行情報がファイル間で混ざってもテストを通過していた。
    const twoFiles = [
      DIFF.trimEnd(),
      'diff --git a/src/other.ts b/src/other.ts',
      '--- a/src/other.ts',
      '+++ b/src/other.ts',
      '@@ -100,0 +100,2 @@',
      '+  const other = 1;',
      '+  useOther(other);',
      '',
    ].join('\n');
    const diff = join(dir, 'two.txt');
    const input = join(dir, 'in.json');
    const out = join(dir, 'out.json');
    writeFileSync(diff, twoFiles);
    writeFileSync(
      input,
      JSON.stringify([
        { id: 'a', path: 'src/pay.ts', anchor: '  charge(amt);' },
        { id: 'b', path: 'src/other.ts', anchor: '  useOther(other);' },
      ]),
    );

    (resolveAnchorsCommand.handler as (a: unknown) => void)({
      diff,
      input,
      out,
    });
    const report = JSON.parse(readFileSync(out, 'utf8'));

    // `pay.ts` line 12 and `other.ts` line 101 — neither file's numbering may
    // bleed into the other's.
    // pay.ts の 12 行目と other.ts の 101 行目。
    // 両ファイルの行番号が混ざらないようにする。
    expect(
      report.resolved.map((r: { id: string; line: number }) => [r.id, r.line]),
    ).toEqual([
      ['a', 12],
      ['b', 101],
    ]);
    expect(report.unmatched).toEqual([]);
  });

  it('fails on a diff path that does not exist', () => {
    // 【補足】差分ファイルが存在しない場合は、分かりやすいエラーメッセージで失敗すること。
    const input = join(dir, 'in.json');
    writeFileSync(input, '[]');
    expect(() =>
      (resolveAnchorsCommand.handler as (a: unknown) => void)({
        diff: join(dir, 'no-such.txt'),
        input,
        out: join(dir, 'out.json'),
      }),
    ).toThrow(/Cannot read diff file/);
  });
});
