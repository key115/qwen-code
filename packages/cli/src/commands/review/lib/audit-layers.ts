/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import MarkdownIt from 'markdown-it';

// Defect-LAYER coverage for a diff that models an external executable system.
//
// The reverse audit's stop rule is "two consecutive dry rounds": no auditor
// found a new gap. That is sound evidence about the layer the auditors walked
// and silent about every layer they did not. On a guard that re-implements a
// shell — PR #8687 — the abundant TOKEN-layer bypasses (a comment that eats the
// command, a glob, an `-oc` bundle) filled every round while the STATE layer
// (what a function/eval/subshell propagates or drops) went unexamined; a dry
// round on the token layer said nothing about it, and the loop could converge
// with a whole class untouched. "No new gaps" needs to become "which layers has
// nothing been filed against."
//
// A layer counts as COVERED when an auditor RECEIPTED it — a structured line,
// `Layer walked: <id> — <note>`, whose note may record a finding or a clean
// walk. Coverage is the RECEIPT, not the finding: a marker-less finding does not
// count its layer, so an auditor must name every layer it walked. The marker has
// the exact shape and discipline of the `Budget gap:` line (budget.ts): a line
// the parser reads, not a phrase it guesses at. Keyword inference exists too, but only as an OPT-IN estimate for
// measuring transcripts recorded before the auditor brief asked for the marker
// (the A/B baseline); the marker is the authority, because an agent parrots what
// it is handed and a coverage claim guessed from prose is the same self-consistent
// blind spot the layer taxonomy exists to break.
//
// This module is pure: it computes coverage, it decides nothing. The cap that
// consumes it — one `unreviewedDimensions` entry per unwalked layer, which can
// only withhold an Approve, never end the loop — ships alongside it in
// `layer-audit-gate.ts`. What stays deferred behind an A/B is the RISKIER half:
// letting an unwalked layer EXTEND the reverse-audit loop rather than only cap
// the verdict. Nothing here can make the loop stop sooner.
//
// 日本語
// 外部の実行可能システムをモデル化した差分に対する、欠陥「層（LAYER）」ごとのカバレッジ。
//
// 逆監査（reverse audit）の停止規則は「連続 2 ラウンドで空振り（dry）」、つまりどの監査役も新しい穴を
// 見つけなかったこと。これは監査役が歩いた層については妥当な証拠だが、歩かなかった層については何も語らない。
// シェルを再実装したガード（PR #8687）では、豊富な TOKEN 層の回避（コマンドを食うコメント、glob、`-oc` の束ね）
// が毎ラウンドを埋め尽くし、STATE 層（関数／eval／サブシェルが何を伝播し何を落とすか）は調べられないままだった。
// token 層での空振りラウンドは STATE 層について何も言っておらず、ループは 1 つの欠陥クラスに手を付けないまま
// 収束し得た。「新しい穴は無い」を「どの層に対して何も報告されていないか」に変える必要がある。
//
// ある層が「カバー済み」と数えられるのは、監査役がそれを受領（RECEIPT）した場合、つまり
// `Layer walked: <id> — <note>` という構造化された行（note には指摘も、問題なく歩いたことも書ける）がある場合。
// カバレッジの根拠は受領であって指摘ではない。マーカーの無い指摘はその層を数えないので、監査役は歩いた層を
// すべて名指ししなければならない。このマーカーは `Budget gap:` 行（budget.ts）とまったく同じ形と規律を持ち、
// パーサーが推測する言い回しではなく、パーサーが読む行である。キーワード推定もあるが、監査役ブリーフが
// マーカーを求める前に記録されたトランスクリプト（A/B の基準値）を測るための「オプトイン」の推定に過ぎない。
// 権威はマーカーにある。エージェントは渡されたものを繰り返すので、散文から推測したカバレッジ主張は、
// 層の分類体系が打ち破るために存在するのと同じ自己整合的な盲点になるからである。
//
// このモジュールは純粋で、カバレッジを計算するだけで何も決めない。これを消費する上限処理（歩かれていない層
// ごとに `unreviewedDimensions` を 1 件追加。Approve を保留させるだけで、ループを終わらせることはない）は
// `layer-audit-gate.ts` に同梱されている。A/B の後ろに保留されているのはより危険な半分、すなわち歩かれていない
// 層が判定に上限をかけるだけでなく逆監査ループを「延長」させることである。ここにある何もループを早く止めはしない。
//
// 【補足】主な利用箇所:
//   - lib/agent-briefs.ts（renderShellLayerBriefList: 逆監査ブリーフに層一覧を埋め込む）
//   - lib/layer-audit-gate.ts（MODELED_SYSTEM_DOMAIN / owedLayerDimensions: 未歩行の層を unreviewedDimensions にする）
//   - lib/retirement.ts（INLINE_LAYER_WALKED_RE などで受領文を解析）
//   - agent-prompt.ts（MODELED_SYSTEM_DOMAIN でチャンク担当に実行モデルの観点を付けるか判定）

/** One defect layer of a modeled executable system. （モデル化された実行可能システムの欠陥層 1 つ） */
export interface DefectLayer {
  /** The id an auditor writes in its `Layer walked:` receipt. Kebab-case. （監査役が `Layer walked:` 受領に書く ID。ケバブケース） */
  id: string;
  /** How the layer is named to a human reading a coverage report. （カバレッジ報告を読む人間向けの層の名前） */
  label: string;
  /**
   * The parenthetical the reverse-audit brief shows the auditor for this layer.
   * The brief's layer list is RENDERED from this taxonomy (see
   * `renderShellLayerBriefList`), so the ids the parser reads and the ids the
   * auditor is asked to receipt cannot drift — one edit here moves both.
   *
   * 日本語
   * 逆監査ブリーフがこの層について監査役に示す括弧書き。ブリーフの層一覧はこの分類体系から「生成」される
   * （`renderShellLayerBriefList` 参照）ので、パーサーが読む ID と監査役に受領を求める ID がずれることはない。
   * ここを 1 回編集すれば両方が変わる。
   */
  briefHint: string;
  /**
   * Lowercased substrings that INFER this layer was touched, for the opt-in
   * keyword estimate over marker-less (pre-brief) transcripts. Never the
   * authority — the structured receipt is. Deliberately specific: a token so
   * generic it matches any review return would report every layer covered and
   * defeat the measurement.
   *
   * 日本語
   * この層に触れたと「推定」する小文字の部分文字列。マーカーの無い（ブリーフ導入前の）トランスクリプトに
   * 対するオプトインのキーワード推定用。権威にはならない（権威は構造化された受領）。意図的に具体的にしてある。
   * どのレビュー結果にも一致するほど一般的な語だと、全層がカバー済みと報告され測定が無意味になる。
   */
  signals: string[];
}

/**
 * The shell/git execution model's defect layers, coarsest surface to deepest
 * semantics. This is the built-in taxonomy for the one modeled system the skill
 * has measured (`daemon-git-worktree-guard.ts`). The coverage functions take a
 * `taxonomy` argument so a different modeled system (a SQL planner, a markdown
 * sanitizer, a wire-protocol codec) can be measured by a programmatic caller that
 * passes its own list — but no manifest channel wires such a list through yet, so
 * the shipped gate measures `SHELL_MODEL_LAYERS` only. Arming the
 * `modeled-executable-system` domain on a non-shell diff is out of scope today:
 * it would owe the shell layers forever. Wiring the taxonomy through the manifest
 * is the follow-up that lifts that limit.
 *
 * 日本語
 * シェル／git の実行モデルの欠陥層。表層の粗いものから深い意味論へと並ぶ。スキルが測定済みの唯一の
 * モデル化システム（`daemon-git-worktree-guard.ts`）向けの組み込み分類体系である。カバレッジ関数は
 * `taxonomy` 引数を取るので、別のモデル化システム（SQL プランナー、Markdown サニタイザー、通信プロトコルの
 * コーデック）も独自の一覧を渡すプログラム上の呼び出し側なら測定できる。ただしそうした一覧をマニフェスト経由で
 * 渡す経路はまだ無いので、出荷されたゲートは `SHELL_MODEL_LAYERS` だけを測る。シェル以外の差分で
 * `modeled-executable-system` ドメインを有効にするのは現状範囲外で、シェルの層を永遠に要求されることになる。
 * 分類体系をマニフェスト経由で渡せるようにするのが、この制限を外す後続作業である。
 *
 * 【補足】6 層: lexing（字句・引用）→ expansion（展開）→ scope-propagation（スコープと状態の伝播）→
 * resolution-order（名前解決順）→ inheritance（オプション継承）→ toctou（検査と使用の時間差）。
 */
export const SHELL_MODEL_LAYERS: readonly DefectLayer[] = [
  {
    id: 'lexing',
    briefHint: 'quoting, comments, globs, backticks, continuations',
    label:
      'lexing & quoting (comments, globs, backticks, quotes, continuations)',
    signals: [
      'token',
      'lexer',
      'tokeniz',
      'comment',
      'glob',
      'backtick',
      'ansi-c',
      "$'",
      'backslash',
      'continuation',
      'quoting',
    ],
  },
  {
    id: 'expansion',
    briefHint: 'word-splitting, command substitution, brace/param/tilde',
    label:
      'expansion (word-splitting, command substitution, brace/param/tilde)',
    signals: [
      'word-split',
      'word split',
      'command substitution',
      '$(',
      'brace expansion',
      'parameter expansion',
      'tilde',
    ],
  },
  {
    id: 'scope-propagation',
    briefHint:
      'what a function/`eval`/subshell/pipeline body propagates back or drops — cwd, exports, definitions',
    label:
      'scope & state propagation across function/eval/subshell/pipeline calls',
    signals: [
      'propagat',
      'cwdafter',
      'trackedcwd',
      'working directory',
      'nested body',
      'nested scope',
      'state-return',
      'state return',
      'does not propagate',
      'carried back',
      'merge back',
    ],
  },
  {
    id: 'resolution-order',
    briefHint:
      'a function shadowing `git`/`cd`, `command`/`builtin` bypass, `export -f` — and the removals `unset -f`/`unalias`/`export -n -f`',
    label:
      'name resolution order (function vs builtin vs external, command/builtin, export -f)',
    signals: [
      'resolution order',
      'shadow',
      'builtin',
      'command git',
      'export -f',
      'function named',
      'dispatch order',
      'shadowing',
    ],
  },
  {
    id: 'inheritance',
    briefHint:
      '`set -a`/allexport into a child or `$(…)`, and its reset `set +a`/`+o`',
    label:
      'option inheritance (set -a / allexport into a child or substitution)',
    signals: [
      'inherit',
      'allexport',
      'set -a',
      'set +a',
      '+o allexport',
      'exported into',
    ],
  },
  {
    id: 'toctou',
    briefHint: 'a planted `.git`, a relink, tar-then-commit — check-then-use',
    label:
      'oracle / filesystem timing (planted .git, relink, tar-then-commit, check-then-use)',
    signals: [
      'toctou',
      'time-of-check',
      'time of check',
      'planted',
      'relink',
      'gitfile',
      'check-then-use',
      'decision time',
    ],
  },
];

/**
 * The taxonomy rendered as the inline layer list the reverse-audit brief hands
 * an auditor — the SINGLE source of truth for the ids the parser reads and the
 * ids the brief asks the auditor to receipt, so the two cannot drift. Each entry
 * is the id in backticks and its hint: `` `lexing` (quoting, …), `expansion` (…) ``.
 * agent-briefs interpolates this into the reverse-audit brief, which is also what
 * makes this module reachable from the shipped bundle.
 *
 * 日本語
 * 逆監査ブリーフが監査役に渡すインラインの層一覧として分類体系を整形したもの。パーサーが読む ID とブリーフが
 * 監査役に受領を求める ID の「唯一の」情報源であり、両者はずれない。各要素はバッククォートで囲んだ ID と
 * そのヒント: `` `lexing` (quoting, …), `expansion` (…) ``。agent-briefs がこれを逆監査ブリーフに埋め込み、
 * それがこのモジュールを出荷バンドルから到達可能にしている理由でもある。
 */
export function renderShellLayerBriefList(
  taxonomy: readonly DefectLayer[] = SHELL_MODEL_LAYERS,
): string {
  return taxonomy.map((l) => `\`${l.id}\` (${l.briefHint})`).join(', ');
}

/** The marker an auditor writes to receipt a walked layer — the `Budget gap:`
 *  analogue. `Layer walked: <id> — <note>`; the note is free text after the id.
 *  （監査役が歩いた層を受領するために書くマーカーで、`Budget gap:` に相当する。
 *  `Layer walked: <id> — <note>` の形で、note は ID の後の自由記述）
 *  【補足】正規表現の構成: 行頭の空白 → 任意の箇条書き記号（`-`/`*`/`+`/`1.`/`1)`）→ 強調記号 `*_~` 最大 3 個 →
 *  `layer walked`（大小無視）→ 半角/全角コロン → 区切り記号 → キャプチャ 1 = 小文字始まりの ID。 */
export const LAYER_RECEIPT_LINE_RE =
  /^[ \t]*(?:[-*+]|\d+[.)])?[ \t]*[*_~]{0,3}layer\s+walked[*_~]{0,3}[ \t]*[:：][\s*_~`]*([a-z][a-z0-9-]*)/i;

/**
 * The receipt marker ANYWHERE in a line — the `INLINE_BUDGET_GAP_RE`
 * analogue: a layer label fused onto the no-issues receipt's own line
 * (`No issues found — Layer walked: lexing`) slips past the line-anchored
 * parser above, and the clause capture would otherwise absorb the label
 * and take its walk verb AND its length from it (#9213). Only for cutting
 * a clause, never for minting receipts — the line form above stays the
 * receipt authority.
 *
 * 日本語
 * 行の「どこにあっても」一致する受領マーカー。`INLINE_BUDGET_GAP_RE` に相当する。no-issues 受領文の同じ行に
 * 層ラベルが連結された場合（`No issues found — Layer walked: lexing`）、上の行頭固定のパーサーをすり抜け、
 * 節（clause）の取り出しがそのラベルを吸収して、歩行を表す動詞と長さをそこから取ってしまう（#9213）。
 * 節を切り出すためだけに使い、受領を生み出すためには使わない。受領の権威は上の行形式のままである。
 * 【補足】利用箇所: lib/retirement.ts。
 */
export const INLINE_LAYER_WALKED_RE = /layer\s+walked[*_~`]{0,3}[ \t]*[:：]/i;

/**
 * Tests the text immediately AFTER a captured id: an optional run of trailing
 * punctuation/symbols followed by either a non-space, non-punctuation code point
 * OR a CONNECTOR (`\p{Pc}`) means the id is STITCHED to more of a visible word
 * GitHub renders as one token (a letter/digit/mark — `toctou_x`, `toctoué` — a
 * punctuation-then-more run — `toctou.x`, `toctou‐x` — the dropped-node sentinel
 * — `` toctou`x` `` — or a lone connector, which UAX#29 joins with no word break:
 * `toctou_` renders one word). A clean receipt has nothing but non-connector
 * trailing punctuation before the next space: `toctou`, `toctou.`, `toctou — note`.
 *
 * 日本語
 * キャプチャした ID の「直後」のテキストを検査する。末尾の句読点／記号の並び（省略可）の後に、空白でも
 * 句読点でもないコードポイント、または連結子（CONNECTOR, `\p{Pc}`）が続く場合、その ID は GitHub が 1 つの
 * トークンとして表示する見た目上の単語の一部に「縫い付けられて」いる。例: 文字／数字／結合記号（`toctou_x`,
 * `toctoué`）、句読点の後にさらに続くもの（`toctou.x`, `toctou‐x`）、落とされたノードの番兵（`` toctou`x` ``）、
 * または単独の連結子（UAX#29 では単語区切りなしで結合されるので `toctou_` は 1 単語に表示される）。
 * 正しい受領は、次の空白までに連結子以外の末尾句読点しか持たない: `toctou`, `toctou.`, `toctou — note`。
 * 【補足】`u` フラグで Unicode プロパティエスケープ（`\p{P}` = 句読点、`\p{S}` = 記号）を使っている。
 */
const TRAILING_STITCH = /^[\p{P}\p{S}]*(?:[^\s\p{P}\p{S}]|\p{Pc})/u;

/**
 * The one CommonMark tokenizer this module uses. A hand-rolled fence/blockquote
 * scanner diverged from the spec round after round — a second parser is a
 * divergence hunt, and this skill's own lesson is that the oracle must come from
 * the authority the code is modelling. So it defers to `markdown-it`, the parser
 * GitHub's own family uses, and reads receipts from the prose it RENDERS (see
 * `usedLines`). `html: true` so raw HTML is tokenized — and thus excluded — too.
 *
 * 日本語
 * このモジュールが使う唯一の CommonMark トークナイザー。自作のフェンス／引用ブロックのスキャナーはラウンドの
 * たびに仕様から乖離した。2 つ目のパーサーを作ることは乖離探しを始めることであり、このスキル自身の教訓は
 * 「正解（oracle）はコードがモデル化している権威から得るべき」というもの。そこで GitHub と同系統のパーサーである
 * `markdown-it` に任せ、それが「描画する」散文から受領を読む（`usedLines` 参照）。`html: true` により生の HTML も
 * トークン化され、したがって除外される。
 */
const MD = new MarkdownIt({ html: true });

// Stands in for a dropped inline node (code span, inline HTML, image) in the
// reconstructed prose. A single NON-whitespace, non-marker code point (U+0000):
// unlike a newline it does not FORGE a line start, and unlike an empty string it
// does not let the text on either side STITCH — the receipt regex's leading
// anchor (`^\s*…`) and its id class (`[\s*_~\`]*[a-z]`) both reject it, so a
// marker only ever begins a reconstructed line when it truly begins a visible one.
// 再構成した散文の中で、落とされたインラインノード（コードスパン、インライン HTML、画像）の代わりに置く文字。
// 空白でもマーカーでもない 1 コードポイント（U+0000）。改行と違って行頭を「偽造」せず、空文字列と違って両側の
// テキストを「縫い合わせ」ない。受領の正規表現の先頭アンカー（`^\s*…`）と ID の文字クラス（`[\s*_~\`]*[a-z]`）の
// どちらもこれを拒否するので、マーカーが再構成行の先頭になるのは、見た目上の行の先頭に本当にある場合だけである。
const DROPPED_INLINE = '\u0000';

// Directionality controls REORDER visible text rather than hide it, so deleting
// them would make the reconstruction the LOGICAL text, not what a human sees
// (`<RLO>Layer walked: toctou` displays reversed — never a readable receipt). Map
// them to the dropped-node sentinel instead: opaque, so they break a match right
// where they disrupt the visible reading. `\p{Bidi_Control}` is the whole family
// (LRM/RLM/ALM, embeddings/overrides U+202A–202E, isolates U+2066–2069),
// property-defined so it cannot drift.
// 双方向制御文字（directionality controls）は表示テキストを隠すのではなく「並べ替える」ので、削除すると再構成が
// 人間の見るものではなく「論理的な」テキストになってしまう（`<RLO>Layer walked: toctou` は逆順に表示され、読める
// 受領にはならない）。そこで削除せず、落としたノードの番兵に置き換える。番兵は不透明なので、見た目の読みを乱す
// まさにその位置で一致を断ち切る。`\p{Bidi_Control}` はこの種類全体（LRM/RLM/ALM、埋め込み／上書き
// U+202A–202E、分離 U+2066–2069）で、プロパティで定義されているのでずれない。
const BIDI_CONTROL = /\p{Bidi_Control}/gu;

// Code points GitHub renders as NOTHING (truly invisible, not reordering): every
// non-bidi format character (`\p{Cf}` — zero-width spaces/joiners, BOM, soft
// hyphen, …) and variation selector, plus VT, FORM FEED (CSS does not collapse it
// to a space), the combining grapheme joiner, and the line/paragraph separators
// (not `\p{Cf}`). A Unicode PROPERTY class, not a hand-enumerated one, so it
// cannot silently MISS a member the way a list does — enumerating by hand is what
// left the bidi isolates open. Same family the sanitizer's `PROMPT_UNSAFE_INVISIBLES`
// (channels/base) guards, the same drift-proof way. markdown-it decodes numeric
// entities at parse time, so any of these can land in a text child (`&#8203;`,
// `&#12;`). Left in the prose view they would glue a marker phrase GitHub shows
// fused (`layerwalked`) or wedge invisibly between an id and following text;
// deleted so the reconstruction is what a human sees (a wedge just before a REAL
// break still leaves a clean receipt). Bidi controls are `\p{Cf}` too, but the
// sentinel map above already replaced them.
//
// 日本語
// GitHub が「何も」表示しない（並べ替えではなく本当に不可視な）コードポイント: 双方向制御以外のすべての書式文字
// （`\p{Cf}`: ゼロ幅スペース／ゼロ幅接合子、BOM、ソフトハイフンなど）と異体字セレクター、それに VT、FORM FEED
// （CSS は空白に畳まない）、結合書記素接合子（CGJ）、行／段落区切り文字（`\p{Cf}` ではない）。手で列挙するのでなく
// Unicode プロパティのクラスなので、リストのように要素を黙って取りこぼさない（手作業の列挙が双方向分離文字を
// 見逃した原因だった）。サニタイザーの `PROMPT_UNSAFE_INVISIBLES`（channels/base）が守るのと同じ種類を、同じく
// ずれない方法で扱う。markdown-it は数値文字参照を解析時にデコードするので、これらはどれもテキストの子ノードに
// 入り得る（`&#8203;`, `&#12;`）。散文に残すと、GitHub が連結して表示するマーカー句（`layerwalked`）をくっつけたり、
// ID と後続テキストの間に不可視のくさびを入れたりする。削除して再構成を人間の見るものにする（本当の区切りの
// 直前のくさびなら、受領は正しいまま残る）。双方向制御文字も `\p{Cf}` だが、上の番兵置換で既に置き換え済み。
// 【補足】下の正規表現リテラル行の行末にある eslint-disable-line は、制御文字・結合文字を含む文字クラスへの警告を抑止している。
const INVISIBLE_FORMAT =
  /[\p{Cf}\p{Variation_Selector}\u000B\u034F\u000C\u2028\u2029]/gu; // eslint-disable-line no-control-regex, no-misleading-character-class

/**
 * The lines an auditor is USING, not quoting — the VISIBLE PROSE markdown-it
 * renders, reconstructed from its token stream. A quoted block (a fenced or
 * indented code block, an HTML block, or anything inside a blockquote) yields
 * nothing; a prose block (paragraph, heading, list item) yields its text nodes
 * and visible line breaks, with inline code spans, raw HTML (tags, comments,
 * attribute values, raw-text elements) and the title/alt attributes of links and
 * images reduced to a non-line-starting sentinel — GitHub renders those as
 * nothing, as monospace, or inline/escaped, never as a line-leading receipt.
 *
 * Reading the rendered prose, not the source lines, is what closes the divergence
 * outright: a block-only pass still leaked a marker hidden in an INLINE construct
 * — a multi-line inline code span, an HTML comment or attribute, a link title, a
 * link-reference continuation — as a live receipt, and enumerating those one by
 * one just opens the next. A parser throw (unconstructed in practice) falls back
 * to the raw source lines, where the anchored receipt regex still holds.
 *
 * 日本語
 * 監査役が引用しているのではなく「使っている」行、つまり markdown-it が描画する「見える散文」を
 * トークン列から再構成したもの。引用ブロック（フェンス付きまたはインデントのコードブロック、HTML ブロック、
 * 引用ブロック内のすべて）は何も生まない。散文ブロック（段落、見出し、リスト項目）はテキストノードと見える改行を
 * 生み、インラインコードスパン、生 HTML（タグ、コメント、属性値、生テキスト要素）、リンクと画像の title/alt 属性は
 * 行頭にならない番兵に縮約する。GitHub はそれらを何も表示しないか、等幅か、インライン／エスケープで表示し、
 * 行頭の受領としては決して表示しないからである。
 *
 * ソースの行ではなく描画された散文を読むことで、乖離を根本から塞ぐ。ブロック単位だけの処理では、インライン
 * 構造（複数行のインラインコードスパン、HTML のコメントや属性、リンクのタイトル、リンク参照の継続行）に隠された
 * マーカーが有効な受領として漏れ続け、1 つずつ列挙しても次の穴が開くだけだった。パーサーが例外を投げた場合
 * （実際には起こさせていない）は生のソース行にフォールバックし、そこでも行頭固定の受領正規表現は有効である。
 *
 * 【補足】`function*` はジェネレーター関数で、`yield` で 1 行ずつ値を返す（Java の Iterator を簡潔に書ける構文）。
 * `yield*` は別の反復可能オブジェクトの要素をすべて順に yield する。
 */
function* usedLines(finalText: string): Generator<string> {
  const src = finalText.replace(/\r\n?/g, '\n');
  let tokens: ReturnType<typeof MD.parse>;
  try {
    tokens = MD.parse(src, {});
  } catch {
    yield* src.split('\n');
    return;
  }
  let blockquoteDepth = 0;
  for (const t of tokens) {
    if (t.type === 'blockquote_open') blockquoteDepth++;
    else if (t.type === 'blockquote_close') blockquoteDepth--;
    else if (t.type === 'inline' && blockquoteDepth === 0) {
      // The visible prose of this inline, reconstructed the way GitHub lays it
      // out. A visible line break — a soft/hard break, or a `<br>` tag, which
      // GitHub renders as one — splits the line. Every OTHER inline node — a code
      // span, other inline HTML (a raw tag, a comment, or a raw-text element like
      // `<script>`/`<title>` whose inner text markdown-it exposes as a child but
      // GitHub shows only inline or escaped), or an image — does NOT start a new
      // visible line on GitHub, so it must not start one here: it is replaced by
      // `DROPPED_INLINE`, a non-whitespace sentinel that neither forges a line
      // start (`x <script>Layer walked: id` stays one line, marker mid-line →
      // rejected, as GitHub renders it) nor lets fragments stitch (`Layer walked:
      // <x>id` → the id capture stops at the sentinel). `text` is prose, except a
      // raw newline in it can only come from a decoded numeric entity (`&#10;`) —
      // a real source break is a `softbreak`/`hardbreak` TOKEN, never text — and
      // GitHub collapses that entity LF to whitespace, so it must not split a line
      // either. Emphasis and link open/close nodes are NEITHER a break nor a
      // sentinel: their visible text children flow through (a link's visible text
      // is a real receipt).
      //
      // 日本語
      // このインラインの見える散文を、GitHub が配置するとおりに再構成する。見える改行（ソフト／ハード改行、
      // または GitHub が改行として描画する `<br>` タグ）は行を分ける。それ以外のインラインノード（コードスパン、
      // その他のインライン HTML（生タグ、コメント、または markdown-it が子として中身を公開するが GitHub は
      // インラインかエスケープでしか表示しない `<script>`/`<title>` のような生テキスト要素）、画像）は GitHub 上で
      // 新しい見える行を始めないので、ここでも始めてはならない。それらは `DROPPED_INLINE` に置き換える。これは
      // 行頭を偽造せず（`x <script>Layer walked: id` は 1 行のまま、マーカーは行の途中 → 拒否。GitHub の描画と同じ）、
      // 断片を縫い合わせもしない（`Layer walked: <x>id` → ID のキャプチャは番兵で止まる）空白以外の番兵である。
      // `text` は散文だが、その中の生の改行は数値文字参照（`&#10;`）のデコードからしか生じない（本当のソース上の
      // 改行は `softbreak`/`hardbreak` トークンであって text にはならない）。GitHub はその文字参照の LF を空白に
      // 畳むので、これも行を分けてはならない。強調やリンクの開始／終了ノードは改行でも番兵でもなく、その見える
      // テキストの子はそのまま流れる（リンクの見えるテキストは本物の受領になる）。
      let prose = '';
      for (const c of t.children ?? []) {
        if (c.type === 'text')
          prose += c.content
            .replace(/[\r\n]+/g, ' ')
            .replace(BIDI_CONTROL, DROPPED_INLINE)
            .replace(INVISIBLE_FORMAT, '');
        else if (c.type === 'softbreak' || c.type === 'hardbreak')
          prose += '\n';
        else if (
          c.type === 'html_inline' &&
          // A real GitHub break: `<br>`, self-closing, or with attributes — but
          // NOT a `<br-…>` custom element (a hyphen keeps the tag name going, and
          // GitHub strips the non-allowlisted tag, leaving no break). After `br`
          // the tag must END, or continue with whitespace/slash then attributes.
          // 本物の GitHub の改行: `<br>`、自己終了形、または属性付き。ただし `<br-…>` のカスタム要素は除く
          // （ハイフンでタグ名が続き、GitHub は許可リスト外のタグを除去するので改行は残らない）。`br` の後で
          // タグが終わるか、空白／スラッシュの後に属性が続く必要がある。
          /^<br(?:[ \t\n\f\r/][^>]*)?>$/i.test(c.content)
        )
          prose += '\n';
        else if (
          c.type === 'code_inline' ||
          c.type === 'html_inline' ||
          c.type === 'image'
        )
          prose += DROPPED_INLINE;
      }
      yield* prose.split('\n');
    }
    // fence, code_block, html_block, and any inline inside a blockquote yield
    // nothing — they are quoted.
    // fence、code_block、html_block、および引用ブロック内のインラインは何も生まない（引用扱い）。
  }
}

/**
 * The layer ids an auditor return RECEIPTS via the structured marker, validated
 * against the taxonomy (an unknown id is ignored, never coined). Reads only the
 * USED lines (`usedLines` strips fenced code, blockquotes and indented code) —
 * this skill reviews its own PRs, and a return that QUOTES the marker is not
 * USING it.
 *
 * 日本語
 * 監査役の返答が構造化マーカーで「受領」した層 ID を、分類体系に照らして検証したうえで返す（未知の ID は無視し、
 * 新たに作り出すことはない）。「使われている」行だけを読む（`usedLines` はフェンス付きコード、引用ブロック、
 * インデントのコードを除く）。このスキルは自身の PR もレビューするので、マーカーを「引用」した返答はそれを
 * 「使って」いない。
 */
export function parseLayerReceipts(
  finalText: string,
  taxonomy: readonly DefectLayer[] = SHELL_MODEL_LAYERS,
): Set<string> {
  const ids = new Set<string>();
  // Cheap pre-filter. It reads RAW text but the parser reads DECODED, markup-joined
  // prose, so it must not veto a marker whose words are split by inline markup —
  // even MID-word, and even when BOTH words are (`La*yer* wal*ked*`) — or are
  // entity-encoded (`Layer&#32;walked`). Strip the inline-markup delimiters first,
  // then skip only when BOTH words are absent from that AND no entity could decode
  // into them; a single surviving word (or any entity) runs the full parse.
  // 安価な事前フィルター。これは生のテキストを読むが、パーサーはデコード済みでマークアップが結合された散文を
  // 読むので、インラインのマークアップで単語が分割されたマーカー（単語の途中でも、両方の単語でも:
  // `La*yer* wal*ked*`）や文字参照でエンコードされたマーカー（`Layer&#32;walked`）を却下してはならない。
  // まずインラインマークアップの区切り記号を除き、そのうえで両方の単語が無く、かつデコードしてそれらになり得る
  // 文字参照も無い場合だけスキップする。片方の単語でも残っていれば（または文字参照が 1 つでもあれば）完全な解析を行う。
  const bare = finalText.replace(/[*_~`[\]()]/g, '');
  if (
    !/layer/i.test(bare) &&
    !/walked/i.test(bare) &&
    !/&[#a-z]/i.test(finalText)
  )
    return ids;
  const known = new Set(taxonomy.map((l) => l.id));
  for (const line of usedLines(finalText)) {
    const m = LAYER_RECEIPT_LINE_RE.exec(line);
    if (!m) continue;
    // Trailing stitch: the id capture is un-anchored at its end, so anything that
    // renders JOINED to the id disqualifies the receipt — GitHub shows one token
    // (`toctoux`, `toctou_x`, `toctou.x`, `toctou‐x`, `toctou` + a dropped node),
    // never a receipt. A clean receipt's id ends its visible word: the run up to
    // the next space must be nothing but trailing PUNCTUATION/symbols (`toctou`,
    // `toctou.`, `toctou — note`). So reject when that run holds any non-space,
    // non-punctuation code point — a letter, digit, mark, connector, OR the
    // dropped-node sentinel — after an optional punctuation prefix. This one rule
    // is the mirror of the leading-stitch guard and subsumes the sentinel check.
    //
    // 日本語
    // 末尾の縫い付け: ID のキャプチャは末尾が固定されていないので、ID に「くっついて」描画されるものがあれば
    // その受領は無効になる。GitHub はそれを 1 つのトークン（`toctoux`, `toctou_x`, `toctou.x`, `toctou‐x`,
    // `toctou` + 落としたノード）として表示し、受領にはならない。正しい受領の ID は見える単語の終わりであり、
    // 次の空白までの並びは末尾の句読点／記号だけでなければならない（`toctou`, `toctou.`, `toctou — note`）。
    // したがって、任意の句読点の接頭部の後に、空白でも句読点でもないコードポイント（文字、数字、結合記号、
    // 連結子、または落としたノードの番兵）がある場合は拒否する。この 1 つの規則は先頭側の縫い付け防止の鏡像であり、
    // 番兵の検査も包含する。
    if (TRAILING_STITCH.test(line.slice(m[0].length))) continue;
    const id = m[1].toLowerCase();
    if (known.has(id)) ids.add(id);
  }
  return ids;
}

/**
 * The layer ids a return's PROSE infers, for the opt-in keyword estimate. Only
 * consulted when `keywordFallback` is on — a marker-less transcript (the A/B
 * baseline) has no receipts, and this is the best coverage guess available for
 * it. Approximate by construction: a receipt is the authority.
 *
 * 日本語
 * オプトインのキーワード推定のために、返答の散文から推定される層 ID。`keywordFallback` が有効なときだけ参照する。
 * マーカーの無いトランスクリプト（A/B の基準値）には受領が無く、これが得られる最善のカバレッジ推測である。
 * 構造上は近似であり、権威は受領にある。
 */
export function inferLayersFromProse(
  finalText: string,
  taxonomy: readonly DefectLayer[] = SHELL_MODEL_LAYERS,
): Set<string> {
  // Over the USED lines only, sharing the receipt parser's quotation view: a
  // signal in a fenced/indented block, a blockquote, OR an inline code span is
  // dropped. For a receipt that is exactly right (a quoted marker is not a
  // receipt); for this estimate it can UNDER-count a layer an auditor named in
  // backticks (`` `set -a` ``), but that only infers FEWER layers → owes more →
  // the over-cap (fail-safe) direction, acceptable for a non-authoritative guess.
  // 受領パーサーと同じ引用の見方を共有し、「使われている」行だけを対象にする。フェンス付き／インデントの
  // ブロック、引用ブロック、インラインコードスパン内の手がかりは落とされる。受領についてはこれがまさに正しい
  // （引用されたマーカーは受領ではない）。この推定では、監査役がバッククォートで書いた層（`` `set -a` ``）を
  // 少なく数えることがあるが、それは推定される層が「減る」→ 要求が増える → 上限側（フェイルセーフ）の方向に
  // 働くだけなので、権威のない推測としては許容できる。
  const lower = [...usedLines(finalText)].join('\n').toLowerCase();
  const ids = new Set<string>();
  for (const layer of taxonomy) {
    if (layer.signals.some((s) => lower.includes(s))) ids.add(layer.id);
  }
  return ids;
}

export interface LayerCoverage {
  /** Layer id → whether any return covered it (receipt, or inferred when on). （層 ID → いずれかの返答がカバーしたか。受領、または有効時は推定による） */
  covered: Record<string, boolean>;
  /** Ids no return covered — the owed scope a converged loop would hide. （どの返答もカバーしなかった ID。収束したループが隠してしまう未対応の範囲） */
  uncovered: string[];
}

/**
 * Coverage of a taxonomy across a run's auditor returns. A layer is covered when
 * a return RECEIPTS it (the authority) or, with `keywordFallback`, when a return's
 * prose infers it (the pre-marker estimate). Order-stable and pure.
 *
 * 日本語
 * ある実行の監査役返答全体にわたる分類体系のカバレッジ。返答が層を受領した場合（権威）、または
 * `keywordFallback` 有効時に返答の散文から推定された場合（マーカー導入前の推定）に、その層はカバー済みとなる。
 * 順序が安定した純粋関数。
 * 【補足】opts は省略可能なオプションオブジェクトで、`= {}` は引数省略時の既定値（Java のオーバーロードの代わり）。
 */
export function layerCoverage(
  finalTexts: readonly string[],
  opts: {
    taxonomy?: readonly DefectLayer[];
    keywordFallback?: boolean;
  } = {},
): LayerCoverage {
  const taxonomy = opts.taxonomy ?? SHELL_MODEL_LAYERS;
  const coveredBy: Record<string, number[]> = {};
  for (const layer of taxonomy) coveredBy[layer.id] = [];
  finalTexts.forEach((text, i) => {
    const ids = parseLayerReceipts(text, taxonomy);
    if (opts.keywordFallback) {
      for (const id of inferLayersFromProse(text, taxonomy)) ids.add(id);
    }
    for (const id of ids) coveredBy[id].push(i);
  });
  const covered: Record<string, boolean> = {};
  const uncovered: string[] = [];
  for (const layer of taxonomy) {
    // `coveredBy` is a local tally only — which returns hit each layer is not a
    // fact any production reader needs, just the boolean that derives from it.
    // `coveredBy` はローカルの集計にすぎない。どの返答が各層に当たったかは本番の読み手が必要とする情報ではなく、
    // 必要なのはそこから導かれる真偽値だけである。
    const hit = coveredBy[layer.id].length > 0;
    covered[layer.id] = hit;
    if (!hit) uncovered.push(layer.id);
  }
  return { covered, uncovered };
}

/** Ids no return covered — the short answer `layerCoverage` wraps. （どの返答もカバーしなかった ID。`layerCoverage` の結果の簡易版） */
export function uncoveredLayers(
  finalTexts: readonly string[],
  opts: { taxonomy?: readonly DefectLayer[]; keywordFallback?: boolean } = {},
): string[] {
  return layerCoverage(finalTexts, opts).uncovered;
}

/**
 * The repository-context `domains` sentinel a maintainer sets to declare a diff
 * a modeled executable system whose reverse audit owes per-layer coverage. It
 * rides an EXISTING manifest field (`domains`) rather than a new schema key, so
 * the strict repository-context validator is untouched: a maintainer adds a
 * matching rule to `.qwen/review-context.json` that emits this domain when the
 * diff touches the guard/interpreter it applies to, and the gate below keys on
 * it. Absent it, the gate is inert — every ordinary review is unaffected.
 *
 * 日本語
 * 差分を「層ごとのカバレッジを逆監査に要求するモデル化された実行可能システム」と宣言するために、メンテナーが
 * 設定するリポジトリコンテキストの `domains` の番兵値。新しいスキーマキーではなく既存のマニフェスト項目
 * （`domains`）に乗るので、厳格なリポジトリコンテキストの検証は変更されない。メンテナーは
 * `.qwen/review-context.json` に、差分が対象のガード／インタープリターに触れたときこのドメインを出す規則を追加し、
 * 下のゲートはそれをキーにする。無ければゲートは何もせず、通常のレビューには一切影響しない。
 * 【補足】参照箇所: lib/layer-audit-gate.ts（ゲート判定）、agent-prompt.ts（チャンク担当への観点付与）。
 */
export const MODELED_SYSTEM_DOMAIN = 'modeled-executable-system';

/**
 * Uncovered layers rendered as ready `unreviewedDimensions` entries — the cap
 * the reverse audit owes when a defect layer of a modeled system was never
 * walked. This is the SAFE direction and the whole point of the staging: it can
 * only withhold an Approve (compose-review caps a would-be Approve to Comment on
 * any `unreviewedDimensions` entry) and discloses the gap; it never ends the
 * loop early, never blocks a Request changes, never touches convergence. An
 * empty return (every layer walked, or nothing to read) caps nothing.
 *
 * The entry opens `reverse-audit layer coverage — ` rather than the bare
 * `reverse audit — ` an orchestrator writes for a whiffed auditor scope: the
 * latter prefix-matches compose-review's `reverse audit` coverage SUBJECT (a
 * delivery gap `verificationGaps` can emit), and the caller-echo dedup would
 * then shadow these per-layer lines out of the rendered "Not reviewed" section
 * in that narrow window. The distinct prefix keeps each layer's disclosure its
 * own line; the verdict cap is unaffected either way (it counts the entry before
 * that filter runs).
 *
 * 日本語
 * カバーされていない層を、そのまま使える `unreviewedDimensions` の項目として整形したもの。モデル化システムの
 * 欠陥層が一度も歩かれなかったときに逆監査が負う上限である。これは「安全な」方向であり、段階的導入の要点でもある:
 * Approve を保留させること（compose-review は `unreviewedDimensions` に項目があれば Approve になるはずの判定を
 * Comment に下げる）と穴を開示することしかできず、ループを早く終わらせることも、Request changes を妨げることも、
 * 収束に触れることもない。空の結果（全層が歩かれた、または読むものが無い）は何も制限しない。
 *
 * 項目は、空振りした監査役の範囲についてオーケストレーターが書く素の `reverse audit — ` ではなく
 * `reverse-audit layer coverage — ` で始める。前者は compose-review の `reverse audit` というカバレッジ主題
 * （`verificationGaps` が出し得る配信の穴）に前方一致し、呼び出し側のエコー重複除去がその狭い時間帯に、
 * これらの層ごとの行を描画された「Not reviewed」節から隠してしまう。異なる接頭辞にすることで各層の開示が
 * 独立した行に保たれる。判定の上限はどちらでも影響を受けない（そのフィルターが走る前に項目を数えるため）。
 * 【補足】呼び出し元: lib/layer-audit-gate.ts。
 */
export function owedLayerDimensions(
  finalTexts: readonly string[],
  opts: { taxonomy?: readonly DefectLayer[]; keywordFallback?: boolean } = {},
): string[] {
  return uncoveredLayers(finalTexts, opts).map(
    (id) =>
      `reverse-audit layer coverage — the ${id} layer of a modeled executable system was never walked`,
  );
}
