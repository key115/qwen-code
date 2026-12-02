/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

// CLI-level shared path helpers — the home for pieces more than one command
// family consumes, so neither imports across command groups.
//
// 日本語
// 複数のコマンドグループが使う、CLI 共通のパス用ヘルパー。
// コマンドグループ同士でインポートしなくて済むよう、ここに置く。

/**
 * A `target` reduced to a single safe filename component.
 *
 * `target` is a file path (`src/foo.ts`) or a label. Interpolated raw,
 * `src/foo.ts` becomes `qwen-review-src/foo.ts-diff.txt`, a nested path whose
 * parent nobody created (ENOENT), and a crafted `../../evil` escapes its temp
 * dir and lets `writeFileSync` land anywhere. Flatten every separator and
 * dot-segment to a single component so the file always sits directly in the
 * target directory.
 *
 * Dots are preserved singly on purpose: review and audit slugs name artifacts
 * after dotted paths (`src/foo.ts`). `sanitizeFilenameComponent` in
 * packages/core (agent-transcript.ts) answers the same question for
 * transcript/monitor names and flattens dots instead — the two stay separate
 * on that deliberate difference.
 *
 * Deliberately byte-identical to the pre-lift review implementation: the
 * lift must not change any slug, because review's artifact naming is a
 * two-sided contract — bundled-skill templates, composed-name, prev-ledger,
 * and brief/report producers hardcode the dash spelling. Deep-target
 * truncation (and the prefix-free question it raises for cleanup's prefix
 * sweep, review-round finding R8-7) stays OUT of this lift: it is a behavior
 * change and lands with the sweep-side fix it needs, not smuggled through a
 * move.
 *
 * 日本語
 * `target` を、ファイル名に使える安全な 1 要素に変換する。
 * `target` はファイルパス（`src/foo.ts`）またはラベルを取る。そのまま埋め込むと、
 * `src/foo.ts` は `qwen-review-src/foo.ts-diff.txt` になり、未作成の親ディレクトリで ENOENT になる。
 * 細工された `../../evil` は一時ディレクトリの外を指し、`writeFileSync` の書き込み先を制限できなくなる。
 * 区切り文字とドットセグメントをすべて変換して 1 要素にし、ファイルを必ず目的のディレクトリ直下に置く。
 * レビューや監査の成果物名にはドット付きのパス（`src/foo.ts`）を使うため、単独のドットは意図的に残す。
 * packages/core の agent-transcript.ts にある `sanitizeFilenameComponent` も
 * トランスクリプトや監視用の名前に同種の変換を行うが、そちらはドットも変換する。この違いのため、
 * 両実装を分けている。
 * 移動前のレビュー実装と出力をバイト単位で一致させる。成果物の命名は両側の取り決めで、
 * 同梱スキルのテンプレート、composed-name、prev-ledger、概要や報告書の出力側が
 * ハイフン区切りの形式を固定で使うため、移動でスラッグを変えてはいけない。
 * 深いパスの切り詰めと、それに伴う掃除処理の接頭辞衝突（レビュー指摘 R8-7）への対処は、この移動に含めない。
 * 動作が変わるため、必要な掃除処理の修正と一緒に反映する。
 */
export function safeTarget(target: string): string {
  // IDEMPOTENT over its own outputs, checked BEFORE the flatten: `tmpFile`/
  // `tmpPrefix` apply this function to tokens that other callers derived
  // with it already, and the capped shape's `~` joiner sits outside the
  // kept alphabet — a second flatten rewrote it to `_` while `run`'s pins
  // interpolated the single-flatten spelling raw, so for every deep target
  // the child wrote `<head>_<digest>-stop.json` and the parent polled
  // `<head>~<digest>-…` for ever (R18-1). An INPUT that happens to spell
  // the capped shape passes through unchanged; the collision that permits
  // is no wider than the flatten's own (`src/foo` and `src_foo` already
  // share a token by design).
  //
  // 日本語
  // 自分の出力に再適用しても同じ結果になるよう、単一名への変換前にチェックする。
  // `tmpFile` と `tmpPrefix` は、ほかの呼び出し元がすでに
  // この関数で得たトークンにも適用する。短縮形式の区切り `~` は
  // 変換で保持されないため、2 回目に `_` に変わっていた。一方、`run` の参照先には
  // 1 回だけ変換した表記がそのまま入った。深いパスを対象にすると毎回、
  // 子が `<head>_<digest>-stop.json` を書く一方、親は
  // `<head>~<digest>-…` を監視し続けた（R18-1）。
  // 入力がたまたま短縮形式と一致した場合は、そのまま通す。
  // 許容する衝突は、変換処理にもともとある衝突より多くならない。
  // たとえば `src/foo` と `src_foo` は意図的に同じトークンになる。
  if (/^[A-Za-z0-9._-]{55}~[0-9a-f]{8}$/.test(target)) return target;
  const flat = target
    .replace(/[^A-Za-z0-9._-]/g, '_') // separators and anything odd → underscore（区切り文字と、それ以外の許可されていない文字をアンダースコアに変換する。）
    .replace(/\.\.+/g, '_'); // no run of dots survives as a traversal token（連続するドットがパスをたどる要素として残らないようにする。）
  const stem = flat.replace(/^[._]+/, '') || 'target';
  if (stem.length <= SAFE_TARGET_MAX) return stem;
  // Capped, because the stem is now a whole repo-relative path rather than a
  // basename, and it rides inside a FILENAME: `qwen-review-<stem>-<suffix>`
  // adds 33 characters around it, so a legal path whose flattened spelling
  // passes ~222 makes every write for that target throw ENAMETOOLONG on a
  // NAME_MAX-255 filesystem — the capture dies before it writes the plan, on
  // every round, for that target and no other.
  //
  // Suffixed with a digest of the FULL spelling, not truncated bare: two deep
  // paths sharing a 56-character head are ordinary in a monorepo, and a bare
  // cut would give them one cache and one set of artifacts.
  //
  // On the prefix sweep this was deferred for (`cleanup` filters
  // `startsWith(tmpPrefix(target))`, review-round finding R8-7): capped stems
  // are prefix-free against EVERY stem, not just each other. Among
  // themselves they are all exactly `SAFE_TARGET_MAX` long, so none extends
  // another; against uncapped stems the `~` joiner decides — it sits outside
  // the token alphabet (the flatten above maps it to `_`), so no uncapped
  // stem can spell a capped stem's head-plus-joiner. With `-` here, every
  // exactly-55-character uncapped stem WAS a strict sweep-prefix of every
  // capped stem sharing its head, and a finishing review deleted the capped
  // twin's live artifacts mid-round (R17-6 entrance 2). The short-stem
  // hazard the sweep already had (`abc` prefixing `abc-def`, R17-6
  // entrance 1) predates the cap and is tracked separately.
  //
  // 日本語
  // ステムがベース名からリポジトリ相対パス全体に変わり、ファイル名の一部になるため、長さを制限する。
  // `qwen-review-<stem>-<suffix>` の形式はステムの前後に
  // 33 文字を加える。そのため、変換後に約 222 文字を超えるパスは、元のパスが合法でも
  // NAME_MAX が 255 のファイルシステムで書き込むたびに ENAMETOOLONG になる。
  // 取り込み処理は計画を書き出す前に、この対象に限って
  // 毎ラウンド終了してしまう。
  //
  // 単に切り詰めるのではなく、変換後の全体から計算したダイジェストを末尾に付ける。
  // モノレポでは先頭 56 文字が共通する深いパスは珍しくない。
  // 単に切り詰めると両方でキャッシュと成果物を共有してしまう。
  //
  // この対処が必要になった掃除処理では、`cleanup` が
  // `startsWith(tmpPrefix(target))` で対象を選ぶ（レビュー指摘 R8-7）。
  // 短縮済みステムは、ほかの短縮済みステムだけでなく、どのステムとも厳密な接頭辞関係にならない。
  // 短縮済みステム同士では、長さがすべて `SAFE_TARGET_MAX` ちょうどなので、
  // どれも別のステムを延長した形にはならない。未短縮のステムについては区切りの `~` で区別する。
  // この文字は通常のトークンに使えず、上の変換で `_` になるため、
  // 未短縮のステムには短縮済みの先頭部分と区切りを再現できない。
  // ここに `-` を使っていたときは、55 文字ちょうどの未短縮のステムが
  // 同じ先頭部分を持つ短縮済みの全ステムの厳密な接頭辞になっていた。
  // レビューの終了処理は、ラウンドの途中で対応する短縮済みの成果物を削除した（R17-6 の入口 2）。
  // `abc` が `abc-def` の接頭辞になるような短いステム同士の衝突（R17-6 の入口 1）は、
  // 上限を導入する前から掃除処理にあったため、別に追跡する。
  return `${stem.slice(0, SAFE_TARGET_MAX - 9)}~${createHash('sha256')
    .update(stem)
    .digest('hex')
    .slice(0, 8)}`;
}

/**
 * Longest stem `safeTarget` emits.
 *
 * 64 matches `scratchLabel`'s cap, which was set against the same NAME_MAX
 * ceiling: 12 characters of `qwen-review-` prefix, the longest suffix any
 * producer appends (21, `-cache-candidate.json`), and the stem leaves ~158
 * characters of headroom.
 *
 * 日本語
 * `safeTarget` が出力するステムの最大長。
 * `scratchLabel` の制限と同じ 64。どちらも同じ NAME_MAX の上限を考慮している。
 * 接頭辞の `qwen-review-` は 12 文字、出力側が加える最長の接尾辞は `-cache-candidate.json` の 21 文字で、
 * ステムを含めても約 158 文字の余裕がある。
 */
const SAFE_TARGET_MAX = 64;
