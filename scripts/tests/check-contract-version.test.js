/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/check-contract-version.js のテスト。
// このスクリプトは `node check-contract-version.js <base 側のドキュメント> <head 側のドキュメント>` の形で、
// PR が managed-agent-server の OpenAPI 契約ドキュメントを変更したとき、info.version が
// base ref（マージ先、通常 main）より厳密に大きくなっているかを検査する CI 用チェッカー。
// 終了コード: 0＝合格、1＝不合格（据え置き・後退・壊れた JSON 等）、2＝使い方の誤り。
// 背景: バージョン据え置き（#13163）や後退（#13804）が人手で見つかったため自動化された。
// オープン PR 同士の衝突は別スクリプト check-contract-open-prs.js が担当する。
const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'check-contract-version.js',
);
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-contract-version-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// A contract document carrying `version`; `note` varies the bytes without
// moving the number, so "the document changed" and "the version moved" are
// independent fixture knobs — the two failure modes of #13804 differ
// exactly in which one moved.
//
// 日本語
// `version` を持つ契約ドキュメントを一時ファイルとして作り、そのパスを返す。`note` は
// バージョン番号を変えずにバイト列だけを変えるためのもの。これで「ドキュメントが変わった」と
// 「バージョンが動いた」を独立して操作できる。#13804 の 2 つの失敗パターンは、まさに
// どちらが動いたかだけが違う。
function document(version, note = 'a') {
  const body = JSON.stringify(
    { openapi: '3.1.0', info: { title: 't', version }, note },
    null,
    2,
  );
  const file = join(root, `document-${version}-${note}-${body.length}.json`);
  writeFileSync(file, `${body}\n`);
  return file;
}
// 【補足】任意の文字列（壊れた JSON など）をそのまま書いたファイルを作るヘルパー。
function raw(name, text) {
  const file = join(root, `${name}.json`);
  writeFileSync(file, text);
  return file;
}

// 【補足】チェッカーを同期実行し、終了コードと stdout+stderr を結合した出力を返す。
function check(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

// The newline forgery below needs a path only the POSIX lanes allow; gate
// on the capability, as check-flyway-migrations.test.js does for names.
//
// 日本語
// 後半の改行偽装テストには、POSIX 系の環境でしか作れない（改行を含む）パスが必要。
// OS 名ではなく「実際に作れるか」を試して判定する（check-flyway-migrations.test.js が名前について行うのと同じ方式）。
// 【補足】即時実行関数（IIFE）で一度だけ判定し、結果を真偽値として保持している。
const newlinePathsWork = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'contract-path-probe-'));
  try {
    writeFileSync(join(probe, 'a\nb'), '{}');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

describe('check-contract-version', () => {
  it('passes a document identical to the base ref without comparing versions', () => {
    // The changed-paths list may name the document while the merge
    // result's bytes are the base ref's own; no version movement is owed.
    //
    // 日本語
    // 変更パス一覧にはドキュメントが含まれていても、マージ結果のバイト列が base ref と
    // 同一なことがある。その場合はバージョンを上げる義務は無い（比較せず合格）。
    const file = document('1.38.0');
    const result = check(file, file);
    expect(result.output).toContain('identical to the base ref');
    expect(result.status).toBe(0);
  });

  it('fails a changed document that stayed at the base version', () => {
    // #13163's shape: the document moved (+4 −4) and info.version did not.
    // #13163 と同じ形: ドキュメントは変わった（+4 −4 行）のに info.version は変わっていない。
    const result = check(document('1.33.0'), document('1.33.0', 'b'));
    expect(result.output).toContain(
      'declares info.version 1.33.0, which does not advance past ' +
        "the base ref's 1.33.0",
    );
    expect(result.status).toBe(1);
  });

  it('fails a changed document whose version is below the base ref', () => {
    // The merge result's copy is what gets published: main at 1.35.0 with
    // a pull request declaring 1.34.0 is a regression, not a stall.
    //
    // 日本語
    // 公開されるのはマージ結果のコピー。main が 1.35.0 なのに PR が 1.34.0 を宣言するのは
    // 「据え置き」ではなく「後退」である。
    const result = check(document('1.35.0'), document('1.34.0', 'b'));
    expect(result.output).toContain(
      'declares info.version 1.34.0, which regresses below ' +
        "the base ref's 1.35.0",
    );
    expect(result.status).toBe(1);
  });

  // 【補足】正常系: 1.38.0 → 1.39.0 のように厳密に進めば合格（終了コード 0）。
  it('passes a changed document whose version strictly advances', () => {
    const result = check(document('1.38.0'), document('1.39.0'));
    expect(result.output).toContain(
      "info.version 1.39.0 advances past the base ref's 1.38.0",
    );
    expect(result.status).toBe(0);
  });

  it('compares versions numerically per segment', () => {
    // Witness for the numeric compare: a lexicographic one ranks '1.9.0'
    // above '1.37.0' and passes the regression below.
    //
    // 日本語
    // 数値比較であることの証拠。辞書順比較だと '1.9.0' が '1.37.0' より上と判定され、
    // 下の後退を合格にしてしまう。
    const regressed = check(document('1.37.0'), document('1.9.0', 'b'));
    expect(regressed.output).toContain('regresses below');
    expect(regressed.status).toBe(1);
    const advanced = check(document('1.9.0'), document('1.37.0'));
    expect(advanced.status).toBe(0);
  });

  it('reads a missing trailing segment as zero', () => {
    // 1.38 declares the same version as 1.38.0, and 1.38.1 advances it.
    // 1.38 は 1.38.0 と同じバージョンとみなし、1.38.1 はそれより進んでいる。
    const stalled = check(document('1.38.0'), document('1.38', 'b'));
    expect(stalled.output).toContain('does not advance past');
    expect(stalled.status).toBe(1);
    expect(check(document('1.38'), document('1.38.1')).status).toBe(0);
  });

  // 【補足】先頭のゼロは無視して数値として比較する（1.038.0 は 1.38.0 と同値＝据え置き）。
  it('ignores leading zeros when comparing', () => {
    const result = check(document('1.38.0'), document('1.038.0', 'b'));
    expect(result.output).toContain('does not advance past');
    expect(result.status).toBe(1);
  });

  it('fails a head document that does not parse', () => {
    // The guard must never pass vacuously: a broken document at the head
    // is the pull request's own failure, named on the head's path.
    //
    // 日本語
    // このガードは「何も検査せずに合格」してはならない。head 側の壊れたドキュメントは
    // PR 自身の失敗であり、head のパス名を挙げて報告する。
    const result = check(document('1.38.0'), raw('broken', '{"info":'));
    expect(result.output).toContain('is not parseable JSON');
    expect(result.output).toContain('broken.json');
    expect(result.status).toBe(1);
  });

  // 【補足】「1.39-SNAPSHOT」のような数値セグメントだけでないバージョンは順序付けできないので不合格。
  it('fails a head document without a numeric-segment version', () => {
    const result = check(document('1.38.0'), document('1.39-SNAPSHOT'));
    expect(result.output).toContain('declares no numeric-segment info.version');
    expect(result.status).toBe(1);
  });

  it('fails when the base ref copy does not parse', () => {
    // Nothing comparable means nothing may pass — never a silent pass on a
    // rotted fetch or a broken baseline.
    //
    // 日本語
    // 比較できるものが無いなら何も合格させてはならない。取得の失敗や壊れた基準値で
    // 黙って合格させることは決してしない。
    const result = check(raw('base-broken', 'not json'), document('1.39.0'));
    expect(result.output).toContain("base ref's copy is not parseable JSON");
    expect(result.status).toBe(1);
  });

  // 【補足】head 側ファイルが存在しない、または空白だけの場合も不合格（パス名を出力に含める）。
  it('fails when the head document is missing or empty', () => {
    const missing = check(document('1.38.0'), join(root, 'gone.json'));
    expect(missing.output).toContain('gone.json');
    expect(missing.output).toContain('missing or empty');
    expect(missing.status).toBe(1);
    const empty = check(document('1.38.0'), raw('empty', '  \n'));
    expect(empty.output).toContain('missing or empty');
    expect(empty.status).toBe(1);
  });

  // 【補足】base 側が無い場合は「比較対象が無い」として不合格。
  it('fails when the base document is missing or empty', () => {
    const missing = check(join(root, 'no-base.json'), document('1.39.0'));
    expect(missing.output).toContain('nothing to compare against');
    expect(missing.status).toBe(1);
  });

  // 【補足】引数は必ず 2 つ。0・1・3 個なら使い方の誤りとして終了コード 2。
  it('refuses to run without both documents', () => {
    expect(check().status).toBe(2);
    const one = check(document('1.38.0'));
    expect(one.output).toContain('usage:');
    expect(one.status).toBe(2);
    // Three arguments can only be operator error, never a third document.
    // 引数 3 つは操作ミス以外にありえず、3 つ目のドキュメントとして扱うことはない。
    expect(check(document('1.38.0'), document('1.39.0'), 'x').status).toBe(2);
  });

  it.skipIf(!newlinePathsWork)(
    'escapes a forged ::error:: line smuggled through the head path',
    () => {
      // The runner decodes a command's data where the log is rendered, so
      // the byte alphabet reaching it is bound the way
      // check-flyway-migrations.js binds contributor-controlled names.
      //
      // 日本語
      // GitHub Actions のランナーはログ表示時にワークフローコマンドのデータ部分をデコードするので、
      // そこへ届くバイトの種類（文字集合）を制限する必要がある。check-flyway-migrations.js が
      // 貢献者の制御できるファイル名を制限しているのと同じやり方である。
      // 【補足】ファイル名に改行と `::error::` を仕込むと、出力した行の途中で改行されて
      // 行頭に `::error::forged` が現れ、偽のエラー注釈として解釈されかねない。
      // そうした行が出力に存在しない（エスケープされている）ことを確認する。
      const forged = join(root, 'a\n::error::forged.json');
      writeFileSync(forged, '{"info":{"version":"1.38.0"}}');
      const result = check(document('1.38.0', 'b'), forged);
      expect(result.status).toBe(1);
      expect(
        result.output
          .split('\n')
          .every((line) => !line.startsWith('::error::forged')),
      ).toBe(true);
    },
  );
});
