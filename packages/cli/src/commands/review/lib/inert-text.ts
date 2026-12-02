/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// One escaper for every workspace-controlled string this command family
// prints.
//
// The review reads three classes of attacker-or-model-written text and writes
// them to a terminal: filenames (git permits almost any byte in one), the
// review cache's own fields (`lastModelId`, `stateId`, `target` — written by
// a model under prose rules, or planted on disk), and `JSON.parse` failure
// messages, which embed a snippet of the offending file's bytes verbatim,
// control characters included. Printed raw, any of them can forge a second
// warning line — SKILL.md tells the orchestrator to repeat stderr lines back
// to the user, so a forged line reaches the model's context too — or emit
// OSC/CSI sequences at the operator's terminal.
//
// `capture-local` has escaped filenames this way since its own review found
// the hole; this module is that rule, extracted, so the newer sinks cannot
// each re-derive it (and re-forget it).
//
// 日本語
// このコマンド群が出力する、ワークスペース側で制御され得るすべての文字列に使う唯一のエスケープ処理。
// レビューは攻撃者またはモデルが書いた 3 種類のテキストを読み、端末へ書き出す。
// ファイル名（git はほぼ任意のバイトを許す）、レビューキャッシュ自身のフィールド（lastModelId、stateId、target。
// 文章の規則に従ってモデルが書くか、ディスク上に仕込まれ得る）、そして JSON.parse の失敗メッセージである。
// 最後のものは問題のファイルのバイト列の一部を制御文字も含めてそのまま埋め込む。
// どれも生のまま出力すると 2 行目の偽の警告を作れる。SKILL.md はオーケストレーターに標準エラーの行を利用者へ繰り返すよう指示しているので、
// 偽の行はモデルのコンテキストにも届く。あるいは運用者の端末に OSC/CSI シーケンスを送り込める。
// capture-local は自身のレビューでこの穴が見つかって以来、ファイル名をこの方法でエスケープしてきた。
// このモジュールはその規則を切り出したもので、新しい出力先がそれぞれ規則を作り直す（そして再び忘れる）ことを防ぐ。

// 【補足】このファイルの役割: 信頼できない文字列を端末へ安全に表示するための inertText() と、制御文字クラス CONTROL を提供する。
// - 呼び出し元: packages/cli/src/commands/review/capture-local.ts（警告メッセージ中のファイル名）、
//   cache-commit.ts（キャッシュ候補の拒否メッセージ。CONTROL も直接使う）、lib/paths.ts（シンボリックリンクのガード）
// - 正規表現の `u` フラグは Unicode モードで、`\p{Cc}` のような Unicode プロパティエスケープが使える（Java の \p{Cc} とほぼ同じ）。

/**
 * Everything the rule this module extracted swept — no less.
 *
 * `\p{Cc}` is C0, DEL **and the ECMA-48 C1 range** U+0080–U+009F, whose
 * members are the 8-bit CSI/OSC/DCS/ST introducers: a terminal acts on those
 * exactly as it acts on `ESC [`. `\p{Cf}` is the INVISIBLE formatting class —
 * bidi overrides and isolates can reverse the rendering of the rest of the
 * line, and zero-width joiners and the BOM hide characters inside a value the
 * operator is being asked to judge. `\p{Zl}`/`\p{Zp}` are U+2028/U+2029,
 * which open a new line wherever this text is rendered, so a forged second
 * line needs no `\n`.
 *
 * The extraction had kept C0 and DEL alone, which let all three through
 * verbatim and unquoted — through the very sinks it was extracted to protect:
 * `cache-commit`'s refusals over a candidate its own intake comment calls
 * tamperable, `capture-local`'s warnings, and the symlink guards.
 */
// 切り出し元の規則が除去していたものすべて（それより少なくはしない）。
// `\p{Cc}` は C0、DEL、そして ECMA-48 の C1 範囲 U+0080〜U+009F を含む。C1 の各文字は 8 ビットの CSI/OSC/DCS/ST 導入子で、
// 端末は `ESC [` とまったく同じようにそれらに反応する。
// `\p{Cf}` は不可視の書式文字のクラスで、双方向テキストのオーバーライドや分離は行の残りの表示順を逆転でき、
// ゼロ幅結合子や BOM は運用者が判断を求められている値の中に文字を隠せる。
// `\p{Zl}` / `\p{Zp}` は U+2028 / U+2029 で、表示される場所で改行を作るため、偽の 2 行目に `\n` は要らない。
// 切り出した時点では C0 と DEL だけを残していたため、これら 3 種類が引用符なしでそのまま通っていた。
// しかも保護するために切り出したはずの出力先、つまり取り込み側のコメント自身が改ざん可能と呼ぶ候補に対する cache-commit の拒否、
// capture-local の警告、シンボリックリンクのガードを通ってである。
export const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * The part of that class `JSON.stringify` does NOT escape on its own.
 *
 * Measured, not assumed: `JSON.stringify` escapes C0 (U+0000–U+001F) and
 * passes DEL, the C1 range, the Cf class and U+2028/U+2029 through verbatim.
 * Pre-escaping the whole class double-escaped the half it already handles —
 * ESC came out as `\\u001b` where `\u001b` is what the sinks read — so the
 * replacement covers exactly the remainder and `JSON.stringify` finishes the
 * job. One class still decides WHETHER to quote; this one decides what the
 * quoting cannot express by itself.
 */
// 上のクラスのうち、JSON.stringify が自分ではエスケープしない部分。
// 推測ではなく実測による: JSON.stringify は C0（U+0000〜U+001F）をエスケープするが、
// DEL、C1 範囲、Cf クラス、U+2028/U+2029 はそのまま通す。
// クラス全体を事前にエスケープすると、すでに処理される半分が二重にエスケープされた。
// ESC が、出力先が読む `\u001b` ではなく `\\u001b` になったのである。
// そこで置換は残りの部分だけを正確に対象とし、JSON.stringify が仕上げる。
// 引用するかどうかは引き続き 1 つのクラス（CONTROL）で決め、こちらは引用だけでは表現できない部分を決める。
const NEEDS_PRE_ESCAPE = /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Render untrusted text inert for a terminal: quoted-and-escaped when it
 * carries control characters, verbatim otherwise (the overwhelming case, and
 * quoting every ordinary string would make every message harder to read).
 *
 * `maxChars` caps the result BEFORE escaping so a hostile value cannot flood
 * the line; the cap counts source characters, and the truncation marker is
 * added outside the quoting so it can never be mistaken for content.
 */
// 信頼できないテキストを端末に対して無害な形にする。
// 制御文字を含む場合は引用符付きでエスケープし、それ以外はそのまま返す（大半はこちらで、普通の文字列まで引用するとどのメッセージも読みにくくなる）。
// maxChars はエスケープ前に結果を切り詰め、悪意ある値で行があふれないようにする。
// 上限は元の文字数で数え、切り詰めの印（…）は引用符の外に付けるので、内容と取り違えられることはない。
// 【補足】例: `a\x1b[31mb` → `"a\u001b[31mb"`（引用符付き、ESC はエスケープ）。`hello` → `hello`（そのまま）。
// `maxChars = 200` は既定値付き引数（Java にはない構文。オーバーロードの代わり）。
export function inertText(value: string, maxChars = 200): string {
  const clipped = value.length > maxChars ? value.slice(0, maxChars) : value;
  // `JSON.stringify` alone is not enough: it escapes the familiar control
  // characters and passes everything else through verbatim — DEL, the C1
  // range, the invisible Cf class, U+2028/U+2029. Each of those is a terminal
  // control code or a rendering attack like any other, so the replacement
  // sweeps the SAME class the classifier does and the two cannot drift.
  //
  // They did drift, and that is why this reads as one expression now: an
  // earlier fix widened `CONTROL` alone, so the value was correctly judged
  // dangerous, correctly quoted — and still carried the raw bytes inside the
  // quotes, while the comment here claimed every control character was
  // replaced.
  // JSON.stringify だけでは足りない。よく知られた制御文字はエスケープするが、DEL、C1 範囲、不可視の Cf クラス、U+2028/U+2029 はそのまま通す。
  // どれも端末の制御コードか、他と同じ表示攻撃なので、置換は判定と同じクラスを対象とし、両者がずれないようにする。
  //
  // 実際にずれたことがあり、だから今は 1 つの式として読めるようにしている。
  // 以前の修正は CONTROL だけを広げたので、値は正しく危険と判定され、正しく引用されたが、
  // 引用符の中には生のバイトが残ったままで、ここのコメントはすべての制御文字を置換していると主張していた。
  // 【注意: 実装との差異】「置換は判定と同じクラスを対象とする（sweeps the SAME class）」とあるが、実際の replace は
  // NEEDS_PRE_ESCAPE（CONTROL から C0 を除いた部分）だけを対象とし、C0 は JSON.stringify がエスケープする。
  // 両者を合わせた結果として CONTROL 全体が無害化される、という意味で読むのが正確。
  // 【補足】`codePointAt(0)!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える。実行時チェックはない）。
  const rendered = CONTROL.test(clipped)
    ? JSON.stringify(
        clipped.replace(NEEDS_PRE_ESCAPE, (c) => {
          const hex = c.codePointAt(0)!.toString(16).padStart(4, '0');
          return `\\u${hex}`;
        }),
      )
    : clipped;
  return clipped.length < value.length ? `${rendered}…` : rendered;
}
