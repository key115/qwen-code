/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The pinned knobs are a contract with every parser downstream, and each one
// is here because its default breaks one of them. A pin deleted as
// "redundant" fails nothing else in the suite — the handler tests mock the
// capture and the integration fixtures parse both shapes — so the pins are
// asserted where they are declared.
// ここで固定する設定は、後続の各パーサーが前提とする契約である。
// いずれも既定値のままだとどれかが壊れる。
// ハンドラーのテストは差分取得をモックし、統合テストの入力は両形式とも解析できるため、「冗長」として削除しても他で検出できない。
// そこで定義の近くで固定値を検証する。

// 【補足】このファイルの役割: lib/diff-flags.ts の PINNED_DIFF_CONFIG（`-c key=value` の組）と
// PINNED_DIFF_FLAGS（git diff のフラグ一覧）に、必要な固定値がすべて含まれているかを検証する。
// これらは fetch-pr.ts、lib/local-diff.ts（capture-local.ts 経由）、lib/file-verdicts.ts などの
// 差分取得で共通に使われ、利用者の ~/.gitconfig に左右されない差分を lib/diff-plan.ts の
// parseDiff() に渡すための前提である。git を実際には実行せず、定数の中身だけを確かめる単体テスト。
import { describe, it, expect } from 'vitest';
import { PINNED_DIFF_CONFIG, PINNED_DIFF_FLAGS } from './diff-flags.js';

describe('the pinned diff config', () => {
  // 【補足】配列を空白で連結した文字列に対して toContain で部分一致を調べる（順序には依存しない）。
  const config = PINNED_DIFF_CONFIG.join(' ');

  it('pins core.quotePath=false — non-ASCII paths must arrive unquoted', () => {
    // git's default C-style-quotes any path with a non-ASCII byte
    // (`"docs/\346\236\266.md"`). The containment oracle in `fetch-pr`
    // unquotes defensively, but the capture is where the whole pipeline —
    // the chunk plan, the anchors, the oracle — sees one shape instead of
    // two; dropping this pin makes every non-ASCII path take the quoted
    // path through all of them.
    // Git は既定で非 ASCII バイトを含むパスを C 形式で引用する。
    // fetch-pr の範囲確認処理も念のため引用を外すが、取得時に形式を統一すれば、分割計画、行の位置特定、範囲確認のすべてが 1 つの形式を扱える。
    // この指定を外すと非 ASCII の全パスが各段階で引用付きの経路を通る。
    expect(config).toContain('core.quotePath=false');
  });

  it('pins diff.suppressBlankEmpty=false — a blank context line is a space', () => {
    // With it set, git prints a blank context line as an empty record and
    // the parser's new-side cursor cannot tell context from structure.
    // この設定が有効だと Git は空白の文脈行を空レコードとして出力し、変更後の行番号を追跡するパーサーが文脈行と構造上の区切りを区別できない。
    expect(config).toContain('diff.suppressBlankEmpty=false');
  });

  // 【補足】`-c` と `key=value` が必ず 2 つ 1 組で並ぶこと（偶数長、偶数番目が '-c'、奇数番目に '='）を検証する。
  // 組がずれると設定値が git にパス（pathspec）として解釈されるおそれがあるため。
  it('passes every pin as a -c pair, so none can be read as a path', () => {
    expect(PINNED_DIFF_CONFIG.length % 2).toBe(0);
    for (let i = 0; i < PINNED_DIFF_CONFIG.length; i += 2) {
      expect(PINNED_DIFF_CONFIG[i]).toBe('-c');
      expect(PINNED_DIFF_CONFIG[i + 1]).toContain('=');
    }
  });

  it('keeps the flags that decide whether the output is a unified diff at all', () => {
    // Spot-checks, not a snapshot: these are the ones whose user-config
    // defaults make the plan come back with zero chunks (colour), emit
    // something that is not a unified diff (external/textconv), or rename
    // the `a/`/`b/` prefixes the path stripper depends on.
    // Every one of them, not a sample: the header promises pins are
    // asserted where they are declared, and each of these is documented in
    // diff-flags.ts as plan-breaking on its own (without `--no-relative` a
    // subdirectory capture strips the repo prefix from every path, so the
    // chunk plan, the anchors and the containment oracle stop naming real
    // files; without `--ignore-submodules=none` a user config hides a
    // changed gitlink entirely).
    // スナップショットを取らず、計画を壊しうる設定を個別にすべて確かめる。
    // 利用者の設定次第で、色付けによってチャンクが 0 件になり、外部 diff や textconv によって unified diff 以外が出力され、パスから外す a/・b/ の接頭辞が別名になる。
    // --no-relative がないとサブディレクトリでの取得時にリポジトリ側の接頭辞が失われ、計画、位置特定、範囲確認のパスが実ファイルを指さなくなる。
    // --ignore-submodules=none がないと変更された gitlink が利用者設定で消える場合もある。
    // これらはいずれも単独で問題を起こせるため、宣言時点ですべて検証する。
    for (const flag of [
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--unified=3',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--find-renames',
      '--no-relative',
      '--ignore-submodules=none',
      '--submodule=short',
    ]) {
      expect(PINNED_DIFF_FLAGS).toContain(flag);
    }
  });
});
