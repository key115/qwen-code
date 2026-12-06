/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { safeTarget } from './paths.js';

// 【補足】このファイルの役割: paths.ts の safeTarget() の単体テスト。
// safeTarget() は /review コマンドの対象（PR 番号やファイルパス、例: `src/foo.ts`）を、
// 一時ファイル名・キャッシュ名に安全に使える「スラッグ（slug）」に変換する関数。
// 主な呼び出し元: packages/cli/src/commands/review/run.ts、cleanup.ts、capture-local.ts、lib/paths.ts。
// 親プロセス（run.ts）と子プロセスが同じ名前規則でファイルを書く／監視するため、
// 変換結果が少しでも変わると「ファイルが見つからずレビューが終わらない」不具合になる。
// そのため、出力のバイト単位の一致・冪等性（2 回かけても同じ）・接頭辞の衝突回避を細かく固定している。
// テストは 2 つ: 長いパスを 64 文字に切り詰める「長さ上限」の挙動と、基本的な文字変換規則。

describe('safeTarget — the length cap', () => {
  it('caps a legal-but-deep path instead of throwing ENAMETOOLONG', () => {
    // Every component here is well under NAME_MAX; only the FLATTENED
    // spelling is long. Uncapped it became a 268-character filename once
    // `tmpFile` wrapped it, so `writeFileSync` threw and the capture died
    // before it wrote the plan — every round, for that target and no other.
    // The class is new to the repo-relative target: a basename never got
    // near the ceiling.
    //
    // 日本語
    // ここで使う各パス要素は NAME_MAX を十分に下回る。長いのは単一名に変換した結果だけ。
    // 上限がなかったときは、tmpFile が接頭辞などを付けるとファイル名が 268 文字になり、
    // writeFileSync が例外を投げ、取り込み処理は計画を書き出す前に終了した。
    // この対象に限って、毎ラウンドそうなっていた。
    // この問題はリポジトリ相対パスを対象にしたことで生じた。
    // ベース名だけでは上限に近づくことはなかった。
    const deep = `${'d'.repeat(230)}/x.ts`;
    const stem = safeTarget(deep);
    expect(stem.length).toBe(64);
    // The wrapped filename clears NAME_MAX with room to spare.
    //
    // 日本語
    // 接頭辞などを付けたファイル名も NAME_MAX に余裕を持って収まる。
    expect(`qwen-review-${stem}-cache-candidate.json`.length).toBeLessThan(255);
  });

  it('keeps two deep paths with a shared head apart', () => {
    // Ordinary in a monorepo, and a bare cut would give them one cache, one
    // set of artifacts, and each other's anchor.
    //
    // 日本語
    // モノレポでは珍しくない。単に切り詰めると、両者でキャッシュと
    // 成果物を共有し、互いのアンカーを使ってしまう。
    const head = 'a'.repeat(200);
    expect(safeTarget(`${head}/one.ts`)).not.toBe(safeTarget(`${head}/two.ts`));
  });

  it('is deterministic, and leaves a short target byte-identical', () => {
    // The naming is a two-sided contract — the parent polls for a name the
    // child writes — so the cap must not move any slug that was not broken.
    //
    // 日本語
    // 命名は、子が書いた名前を親がポーリングする両側の取り決め。
    // 上限による変更は、従来問題がなかったスラッグに影響してはいけない。
    expect(safeTarget('src/foo.ts')).toBe('src_foo.ts');
    const deep = `${'d'.repeat(230)}/x.ts`;
    expect(safeTarget(deep)).toBe(safeTarget(deep));
  });

  it('leaves capped stems mutually prefix-free, for the cleanup sweep', () => {
    // `cleanup` filters `startsWith(tmpPrefix(target))`. Every capped stem is
    // exactly 64 characters, so none can be a strict prefix of another.
    //
    // 日本語
    // `cleanup` は `startsWith(tmpPrefix(target))` で絞り込む。上限を適用したステムは
    // すべて 64 文字ちょうどなので、別のステムの厳密な接頭辞にはならない。
    const a = safeTarget('x'.repeat(300));
    const b = safeTarget('y'.repeat(300));
    expect(a.length).toBe(b.length);
    expect(a.startsWith(b)).toBe(false);
    expect(b.startsWith(a)).toBe(false);
  });

  it('keeps capped stems prefix-free against UNCAPPED stems too', () => {
    // R17-6 entrance 2: with `-` as the cap joiner, every exactly-55-char
    // uncapped stem was a strict sweep-prefix of every capped stem sharing
    // its head — `qwen-review-<head55>-` matched the capped twin's whole
    // family and cleanup deleted its live artifacts mid-round. The joiner is
    // `~`, which sits OUTSIDE the token alphabet (the flatten maps a literal
    // `~` in the input to `_`), so no uncapped stem can spell a capped
    // stem's head-plus-joiner.
    //
    // 日本語
    // R17-6 の入口 2。上限適用時の区切りに `-` を使うと、55 文字ちょうどの
    // 未短縮のステムが、同じ先頭部分を持つ短縮済みの全ステムを掃除するための
    // 厳密な接頭辞になる。`qwen-review-<head55>-` に短縮済みの組がすべて一致し、
    // 掃除処理がラウンドの途中で使用中の成果物を削除していた。
    // 区切りは、通常のトークンに使わない `~` にする。入力の
    // `~` は変換時に `_` になるため、未短縮のステムで
    // 短縮済みの先頭部分と区切りを再現することはできない。
    const head = 'h'.repeat(55);
    const capped = safeTarget(`${head}${'x'.repeat(300)}`);
    expect(capped.length).toBe(64);
    expect(capped.charAt(55)).toBe('~');
    const uncapped = safeTarget(head);
    expect(uncapped).toBe(head);
    expect(capped.startsWith(`${uncapped}-`)).toBe(false);
    // A literal `~` in the INPUT cannot forge the joiner — unless it spells
    // the full capped shape, which the idempotence check below accepts on
    // purpose.
    //
    // 日本語
    // 入力のリテラル `~` では区切りを偽装できない。ただし短縮済みの
    // 形式と全体が完全に一致する場合は、下の冪等性チェックが
    // 意図的に受け入れる。
    expect(safeTarget(`${head}~nothexy!`)).toBe(`${head}_nothexy_`);
  });

  it('is idempotent over its own outputs — tmpFile applies it a second time', () => {
    // R18-1: `tmpFile`/`tmpPrefix` re-apply safeTarget to already-derived
    // tokens, and the second flatten rewrote the capped `~` to `_` while
    // run.ts's pins interpolated the single-flatten token raw — the child
    // wrote `<head>_<digest>-stop.json`, the parent polled `<head>~<digest>`
    // and every deep-path round exited 1 "Review did not complete": the
    // exact never-matching-poll regression this PR exists to kill.
    //
    // 日本語
    // R18-1。 `tmpFile` と `tmpPrefix` は、すでに導出済みのトークンにも safeTarget を再適用する。
    // 2 回目の変換で短縮済みの `~` が `_` に変わる一方で、
    // run.ts の参照先には 1 回だけ変換したトークンがそのまま入っていた。
    // 子は `<head>_<digest>-stop.json` を書き、親は `<head>~<digest>` を監視し続けた。
    // 深いパスを対象とする全ラウンドが、終了コード 1 と "Review did not complete" で終わった。
    // この PR は、それらが一致することのない回帰を修正する。
    const deep = `${'d'.repeat(230)}/x.ts`;
    const once = safeTarget(deep);
    expect(once).toContain('~');
    expect(safeTarget(once)).toBe(once);
    // Short tokens were always idempotent; the cap must not change that.
    //
    // 日本語
    // 短いトークンも以前から冪等であり、上限を導入してもこの動作を変えない。
    expect(safeTarget(safeTarget('src/foo.ts'))).toBe(safeTarget('src/foo.ts'));
  });
});

// 【補足】基本の変換規則: パス区切りは `_` に、`..`（ディレクトリトラバーサル）は無害化し、
// 使えない文字は `_` に置き換え、先頭の `.` / `_` を除き、何も残らなければ 'target' にする。
describe('safeTarget', () => {
  it('flattens separators but preserves dotted slugs', () => {
    expect(safeTarget('src/foo.ts')).toBe('src_foo.ts');
    expect(safeTarget('packages/core')).toBe('packages_core');
    expect(safeTarget('archive.tar.gz')).toBe('archive.tar.gz');
  });

  it('keeps dashes — artifact naming is a two-sided contract', () => {
    // Review producers hardcode the dash spelling (bundled-skill templates,
    // composed names, prev-ledger); the lift must not rename any slug.
    //
    // 日本語
    // レビューの出力側（同梱スキルのテンプレート、組み立てた名前、prev-ledger）は
    // ハイフン区切りの形式を固定で使っている。処理の移動に伴ってスラッグを変更してはいけない。
    expect(safeTarget('pr-6771')).toBe('pr-6771');
    expect(safeTarget('foo-bar')).toBe('foo-bar');
  });

  // 【補足】`../../evil` のような親ディレクトリ参照でファイル名が一時ディレクトリの外を
  // 指さないようにする（パストラバーサル対策）。
  it('neutralizes traversal tokens', () => {
    expect(safeTarget('../../evil')).toBe('evil');
    expect(safeTarget('..\\..\\evil')).toBe('evil');
    expect(safeTarget('foo..bar')).toBe('foo_bar');
  });

  it('maps odd characters to underscores', () => {
    expect(safeTarget('C:/tmp/x')).toBe('C__tmp_x');
    expect(safeTarget('a b:c')).toBe('a_b_c');
  });

  it('strips leading dots and underscores (byte-identical to the pre-lift behavior)', () => {
    expect(safeTarget('./--verbose')).toBe('--verbose');
    expect(safeTarget('_foo')).toBe('foo');
    expect(safeTarget('...foo')).toBe('foo');
    // Dashes are NOT leading-stripped — matching the pre-lift implementation
    // exactly is the lift's contract.
    //
    // 日本語
    // 先頭のハイフンは削除しない。処理を移す前の実装と
    // 完全に一致させる必要がある。
    expect(safeTarget('-foo')).toBe('-foo');
  });

  it('falls back to "target" when nothing safe remains', () => {
    expect(safeTarget('')).toBe('target');
    expect(safeTarget('.')).toBe('target');
    expect(safeTarget('...')).toBe('target');
    expect(safeTarget('///')).toBe('target');
  });
});
