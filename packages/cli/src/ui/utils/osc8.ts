/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OSC 8 hyperlink helpers.
 *
 * The shared primitives — `sanitizeForOsc`, `osc8Hyperlink`,
 * `supportsHyperlinks`, `wrapForMultiplexer`, `HYPERLINK_ENV_KEYS` — now live
 * in `@qwen-code/qwen-code-core` so core-side emitters (e.g. the Qwen OAuth
 * device-flow fallback message) can wrap a URL in a single clickable link.
 * They are re-exported here so existing CLI imports of this module keep
 * resolving unchanged. The markdown-link and label-deception helpers below are
 * CLI-renderer-specific and stay here.
 *
 * Supported terminals (iTerm2 ≥ 3.1, WezTerm ≥ 20200620, Kitty, Ghostty,
 * Windows Terminal, VS Code ≥ 1.72, GNOME Terminal / VTE ≥ 0.50, …) render
 * an OSC 8 envelope as a clickable link that survives line wrapping.
 * Terminals without OSC 8 support ignore the escapes and print the visible
 * label as-is.
 *
 * 日本語
 * OSC 8 ハイパーリンクのヘルパー群。
 *
 * 共通の基本部品 — `sanitizeForOsc`、`osc8Hyperlink`、`supportsHyperlinks`、`wrapForMultiplexer`、
 * `HYPERLINK_ENV_KEYS` — は現在 `@qwen-code/qwen-code-core` にあり、core 側で出力する箇所
 * （例: Qwen OAuth のデバイスフローのフォールバックメッセージ）でも URL を 1 つのクリック可能な
 * リンクで包めるようになっている。既存の CLI からのこのモジュールの import がそのまま解決できるよう、
 * ここで再エクスポートしている。下にある Markdown リンク用と、ラベルによる偽装検出用のヘルパーは
 * CLI のレンダラー固有なのでここに残している。
 *
 * 対応端末（iTerm2 ≥ 3.1、WezTerm ≥ 20200620、Kitty、Ghostty、Windows Terminal、VS Code ≥ 1.72、
 * GNOME Terminal / VTE ≥ 0.50 など）は、OSC 8 の囲み（envelope）を、行の折り返しをまたいでも有効な
 * クリック可能リンクとして表示する。OSC 8 非対応の端末はエスケープを無視し、見えるラベルをそのまま表示する。
 */
// 【補足】このファイルの役割: Markdown のリンク `[label](url)` や裸の URL を、端末でクリックできる
// OSC 8 ハイパーリンク（ESC ] 8 ;; URL BEL ラベル ESC ] 8 ;; BEL）として出力するための部品と、
// LLM 出力によるリンク偽装（プロンプトインジェクション）を防ぐ安全判定を提供する。
// 主な利用箇所: ./InlineMarkdownRenderer.tsx（インライン Markdown の描画）、./TableRenderer.tsx（表のセル）、
// ui/opentui/osc8-parity.ts・ui/opentui/link-click.ts（OpenTUI 版）、ui/components/mcp/steps/AuthenticateStep.tsx
// （MCP 認証 URL）、./windowTitle.ts（sanitizeForOsc）。

import {
  osc8Hyperlink,
  sanitizeForOsc,
  supportsHyperlinks,
  wrapForMultiplexer,
  HYPERLINK_ENV_KEYS,
} from '@qwen-code/qwen-code-core/utils/osc8.js';
import { INLINE_CODE_SPAN_PATTERN_SOURCE } from './inline-math.js';

export {
  osc8Hyperlink,
  sanitizeForOsc,
  supportsHyperlinks,
  wrapForMultiplexer,
  HYPERLINK_ENV_KEYS,
};

/**
 * Open half of an OSC 8 hyperlink envelope. Pair with `osc8Close()` to wrap
 * a styled label without losing the surrounding SGR resets — OSC 8 and SGR
 * are orthogonal so nested color styling is preserved by terminals that
 * honor the hyperlink sequence.
 *
 * 日本語
 * OSC 8 ハイパーリンクの囲みの「開始」部分。`osc8Close()` と組で使い、装飾付きのラベルを
 * 周囲の SGR リセット（色・装飾の解除）を失わずに包む。OSC 8 と SGR は互いに独立しているので、
 * ハイパーリンクのシーケンスを解釈する端末では、内側の色付けもそのまま保たれる。
 * 【補足】URL は sanitizeForOsc で制御文字を除去してから埋め込み、tmux / screen 内では
 * wrapForMultiplexer でパススルー用に包む（どちらも core の packages/core/src/utils/osc8.ts）。
 */
export function osc8Open(url: string): string {
  return wrapForMultiplexer(`\x1b]8;;${sanitizeForOsc(url)}\x07`);
}

/** Close half of an OSC 8 hyperlink envelope. （OSC 8 ハイパーリンクの囲みの「終了」部分） */
export function osc8Close(): string {
  return wrapForMultiplexer(`\x1b]8;;\x07`);
}

/**
 * Schemes safe to embed in an OSC 8 target. Restricting to network and mail
 * schemes prevents prompt-injection attacks from producing a one-click
 * `javascript:` / `data:` / `file:` trap whose target is hidden behind the
 * link label. Anything outside this set falls back to legacy `label (url)`
 * rendering so the user sees the suspicious URL before any click.
 *
 * When OSC 8 wrapping IS active the renderer drops the parenthesized URL
 * suffix and shows only the label — long URLs would otherwise clutter the
 * stream. Capable terminals expose the target via hover / status bar /
 * right-click "copy link", so the URL is still inspectable without
 * polluting the visible bytes. The scheme allowlist remains the front-line
 * defense against the click-deception case.
 *
 * 日本語
 * OSC 8 のリンク先に埋め込んでも安全なスキーム。ネットワーク系とメール系のスキームに限定することで、
 * プロンプトインジェクション攻撃によって、リンク先がラベルの背後に隠された `javascript:` / `data:` /
 * `file:` のワンクリック罠が作られるのを防ぐ。この集合に含まれないものは従来の `label (url)` 表示に
 * フォールバックするので、ユーザーはクリック前に怪しい URL を目にできる。
 *
 * OSC 8 で包む場合、レンダラーは括弧付きの URL の後置表示を省き、ラベルだけを表示する（そうしないと
 * 長い URL が出力を散らかすため）。対応端末はホバー／ステータスバー／右クリックの「リンクをコピー」で
 * リンク先を見せるので、表示上のバイト列を汚さずに URL を確認できる。クリック偽装への第一の防御線は
 * 引き続きこのスキームの許可リストである。
 */
const SAFE_OSC8_SCHEMES = new Set([
  'http:',
  'https:',
  'mailto:',
  'ftp:',
  'ftps:',
  'sftp:',
  'ssh:',
]);

/**
 * Return true if `url` carries an explicit allowlisted scheme. URLs without
 * a scheme (relative paths, `#anchor`, empty) are rejected — terminals can't
 * resolve them anyway, and rejecting them avoids creating un-clickable links.
 *
 * 日本語
 * `url` が許可リストにあるスキームを明示的に持っていれば true を返す。スキームの無い URL
 * （相対パス、`#anchor`、空文字列）は拒否する。端末はそれらをどのみち解決できず、拒否することで
 * クリックできないリンクを作らずに済む。
 */
export function isSafeOscScheme(url: string): boolean {
  const match = url.match(/^([a-z][a-z0-9+.-]*:)/i);
  if (!match) return false;
  return SAFE_OSC8_SCHEMES.has(match[1]!.toLowerCase());
}

// 【補足】裸の URL の終わりとみなす CJK・全角の句読点の文字範囲（正規表現の文字クラス用の文字列）。
// 例: 、。「」【】（全角括弧）！？ など。々（U+3005）〆（U+3006）〇（U+3007）は語を構成する文字なので
// 意図的に範囲から外している（下の BARE_URL_PATTERN の説明を参照）。ui/opentui/link-click.ts でも共有される。
export const BARE_URL_BREAK_CHARACTERS = String.raw`\u3001-\u3004\u3008-\u3020\u302e-\u3030\u3036-\u3037\u303d-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\ufe10-\ufe1f\ufe30-\ufe32\ufe35-\ufe6f`;
// The escaped CJK ranges do not contain literal combining characters.
// エスケープ表記した CJK の範囲には、結合文字そのものは含まれていない（下の lint 抑止の理由）。
// eslint-disable-next-line no-misleading-character-class
const BARE_URL_BREAK_PATTERN = new RegExp(`[${BARE_URL_BREAK_CHARACTERS}]`);

/**
 * Trim trailing sentence punctuation off a bare URL run before it becomes
 * an OSC 8 target. Models routinely produce `see https://example.com.` and
 * the inline regex greedily swallows the period; clicking the wrapped link
 * then opens a 404. The trailing characters stay in the visible text — only
 * the OSC 8 *target* is trimmed, so byte-output for unsupported terminals
 * is unchanged.
 *
 * The set of trimmable trailing characters matches GitHub / GitLab linkifier
 * behavior. We additionally rebalance a trailing `)` against opening `(` in
 * the URL so URLs that legitimately end with `)` (Wikipedia disambiguation,
 * MSDN) aren't truncated.
 *
 * 日本語
 * 裸の URL が OSC 8 のリンク先になる前に、末尾の文の句読点を取り除く。モデルはよく
 * `see https://example.com.` のように書き、インラインの正規表現は貪欲にピリオドまで飲み込むため、
 * 包んだリンクをクリックすると 404 になってしまう。末尾の文字は表示テキストには残る — 切り詰めるのは
 * OSC 8 の*リンク先*だけなので、非対応端末への出力バイト列は変わらない。
 *
 * 取り除く末尾文字の集合は GitHub / GitLab のリンク化処理の挙動に合わせている。さらに、末尾の `)` を
 * URL 内の開き `(` と釣り合わせることで、正当に `)` で終わる URL（Wikipedia の曖昧さ回避ページ、
 * MSDN）が切り詰められないようにしている。
 *
 * @param url 対象の URL（BARE_URL_PATTERN にマッチした部分）
 * @param nextCharacter URL の直後にある文字（無ければ空文字列）
 * 【補足】例: 'https://x.com).' → 'https://x.com'（括弧が釣り合わないので ) も除去）、
 * 'https://en.wikipedia.org/wiki/Foo_(bar)' → そのまま（括弧が釣り合っている）。
 */
export function trimTrailingUrlPunctuation(
  url: string,
  nextCharacter = '',
): string {
  // Count `( [ {` opens once up-front; we then
  // decrement running `)`/`]`/`}` close counts as we trim, keeping the whole
  // trim O(n) instead of O(n²) for adversarial inputs like `https://x.com))))…`.
  //
  // 日本語
  // `( [ {` の開き括弧の数は最初に 1 回だけ数える。その後、取り除くたびに `)`/`]`/`}` の閉じ括弧の
  // カウントを減らしていくことで、`https://x.com))))…` のような悪意ある入力でも、切り詰め全体を
  // O(n²) ではなく O(n) に保つ。
  let openParen = 0;
  let openBracket = 0;
  let openBrace = 0;
  let closeParen = 0;
  let closeBracket = 0;
  let closeBrace = 0;
  for (let i = 0; i < url.length; i++) {
    const cc = url.charCodeAt(i);
    if (cc === 0x28) openParen++;
    else if (cc === 0x5b) openBracket++;
    else if (cc === 0x7b) openBrace++;
    else if (cc === 0x29) closeParen++;
    else if (cc === 0x5d) closeBracket++;
    else if (cc === 0x7d) closeBrace++;
  }

  let end = url.length;
  // 【補足】URL が `_`（0x5f）で終わり、直後が CJK・全角の句読点なら `_` を 1 つ除く。
  // 例: `见 https://b.com/y_。` → リンク先は https://b.com/y（表示上の `_` は残る）。
  // InlineMarkdownRenderer.test.tsx の「does not treat underscores around a later URL as emphasis」で検証。
  // 【推測】強調記法の閉じ `_` のつもりで書かれた `_` が URL に取り込まれるのを防ぐため。
  if (
    url.charCodeAt(end - 1) === 0x5f &&
    BARE_URL_BREAK_PATTERN.test(nextCharacter)
  ) {
    end--;
  }
  while (end > 0) {
    const c = url.charCodeAt(end - 1);
    // .,;:!?'"`> — `>` covers CommonMark autolinks (`<https://x.com>`)
    // where the inline regex greedily eats the trailing `>` into `\S+`.
    // 対象は .,;:!?'"`> 。`>` は CommonMark の自動リンク（`<https://x.com>`）で、インラインの正規表現が
    // 末尾の `>` まで `\S+` で貪欲に食べてしまうケースに対応するため。
    if (
      c === 0x2e ||
      c === 0x2c ||
      c === 0x3b ||
      c === 0x3a ||
      c === 0x21 ||
      c === 0x3f ||
      c === 0x27 ||
      c === 0x22 ||
      c === 0x60 ||
      c === 0x3e
    ) {
      end--;
      continue;
    }
    // Trailing `)`/`]`/`}` only when unbalanced against opens in the prefix.
    // 末尾の `)`/`]`/`}` は、前方の開き括弧と釣り合っていない場合にだけ取り除く。
    if (c === 0x29 && closeParen > openParen) {
      closeParen--;
      end--;
      continue;
    }
    if (c === 0x5d && closeBracket > openBracket) {
      closeBracket--;
      end--;
      continue;
    }
    if (c === 0x7d && closeBrace > openBrace) {
      closeBrace--;
      end--;
      continue;
    }
    break;
  }
  return url.slice(0, end);
}

// ── Markdown link regex shared between the React and ANSI renderers ──────
// ── React レンダラーと ANSI レンダラーで共有する Markdown リンクの正規表現 ──

/**
 * Inline link pattern allowing one level of balanced parens in the URL
 * group so `[wiki](https://en.wikipedia.org/wiki/Foo_(bar))` isn't truncated
 * at the inner `)`. Mirrors CommonMark's cap. Exposed for both the React
 * markdown renderer and the ANSI table renderer to keep them in lockstep.
 *
 * 日本語
 * インラインリンクのパターン。URL 部分に 1 段までの釣り合った括弧を許すので、
 * `[wiki](https://en.wikipedia.org/wiki/Foo_(bar))` が内側の `)` で切れない。CommonMark の上限に倣う。
 * React の Markdown レンダラーと ANSI の表レンダラーの両方に公開し、両者の挙動をそろえる。
 * 【補足】String.raw はバックスラッシュをエスケープとして解釈しないテンプレートリテラル
 * （正規表現の文字列を読みやすく書くため）。new RegExp() に渡して使われる。
 */
export const MD_LINK_PATTERN = String.raw`\[.*?\]\((?:[^()]|\([^()]*\))*\)`;

/**
 * Capture the label and URL out of a single matched link token. Anchored
 * with `^...$` because callers pass the whole match string.
 *
 * 日本語
 * マッチした 1 つのリンクトークンからラベルと URL を取り出す。呼び出し側はマッチ文字列全体を
 * 渡すので、`^...$` で両端を固定している。
 */
export const MD_LINK_CAPTURE = /^\[(.*?)\]\(((?:[^()]|\([^()]*\))*)\)$/;

/**
 * Bare-URL pattern shared between the React and ANSI renderers. Unlike a
 * plain `\S+` run it stops at CJK / full-width punctuation: Chinese prose
 * routinely glues `（…）`/`。` onto a URL with no space
 * (`https://x.com（2 commits）`), and `\S` swallows the punctuation plus
 * everything up to the next ASCII space, turning the OSC 8 target into a
 * 404. Raw CJK ideographs, U+3005 々, U+3006 〆, and U+3007 〇 stay in the
 * match because they are word-forming IRI characters. The exclusion also
 * covers punctuation in CJK Compatibility Forms and Vertical Forms while
 * preserving their word-forming repeat marks and vertical low lines. ASCII
 * and other typographic punctuation stays matched and is left to
 * `trimTrailingUrlPunctuation`.
 *
 * 日本語
 * React と ANSI のレンダラーで共有する裸の URL のパターン。単純な `\S+` の連続と異なり、CJK・全角の
 * 句読点で止まる: 中国語の文章では `（…）`/`。` が空白なしで URL に密着することがよくあり
 * （`https://x.com（2 commits）`）、`\S` だとその句読点から次の ASCII 空白までをすべて飲み込み、
 * OSC 8 のリンク先が 404 になってしまう。CJK の漢字そのもの、U+3005 々、U+3006 〆、U+3007 〇 は
 * 語を構成する IRI（国際化 URI）の文字なのでマッチに残す。除外範囲は CJK 互換形（Compatibility Forms）と
 * 縦書き形（Vertical Forms）の句読点も対象にしつつ、語を構成する繰り返し記号と縦書き用の下線は残す。
 * ASCII やその他の印刷用の句読点はマッチに残り、`trimTrailingUrlPunctuation` に処理を任せる。
 */
export const BARE_URL_PATTERN = String.raw`https?:\/\/[^\s${BARE_URL_BREAK_CHARACTERS}]+`;

// 【補足】Ink 版のインライン Markdown 記法をまとめて検出する正規表現の文字列。次のいずれかにマッチする:
// **太字**、*斜体*、_斜体_（前後が英数字や漢字でない場合のみ。snake_case 等の誤検出防止）、~~取り消し線~~、
// [label](url) リンク、`インラインコード`、<u>下線</u>、裸の URL。
// ./InlineMarkdownRenderer.tsx がこれで文字列を分割し、トークンごとに描画方法を決める。
export const INK_INLINE_MARKDOWN_PATTERN =
  String.raw`(\*\*.*?\*\*|\*.*?\*|(?<![\w\u3400-\u9fff])_(?!_)[^_]*_(?![\w\u3400-\u9fff])|~~.*?~~|${MD_LINK_PATTERN}|` +
  String.raw`${INLINE_CODE_SPAN_PATTERN_SOURCE}|<u>.*?<\/u>|${BARE_URL_PATTERN})`;

/**
 * Should the markdown renderers wrap a `[label](url)` token in an OSC 8
 * envelope? Returns true only when (a) the host terminal advertises OSC 8,
 * (b) the URL uses an allowlisted network/mail scheme, and (c) the URL
 * contains no whitespace — every terminal rejects or silently truncates a
 * whitespace-bearing OSC 8 target, which would turn the whole region into
 * an un-clickable trap on capable terminals.
 *
 * Centralizing the predicate keeps the React renderer and the ANSI table
 * renderer in lockstep; if a future scheme is allowlisted, both pick it up.
 *
 * 日本語
 * Markdown レンダラーは `[label](url)` トークンを OSC 8 の囲みで包むべきか? 次のすべてを満たすときだけ
 * true を返す: (a) ホスト端末が OSC 8 対応を示している、(b) URL が許可リストにあるネットワーク／メール系の
 * スキームを使っている、(c) URL に空白が含まれない。空白を含む OSC 8 のリンク先は、どの端末でも拒否されるか
 * 黙って切り詰められ、対応端末では領域全体がクリックできない罠になってしまうため。
 *
 * この判定を 1 か所にまとめることで、React レンダラーと ANSI の表レンダラーの挙動をそろえる。
 * 将来スキームが許可リストに追加されれば、両方が自動的にそれを反映する。
 * 【補足】canHyperlink は呼び出し側が supportsHyperlinks() 等で判定した端末の対応可否。
 */
export function shouldWrapMarkdownLink(
  url: string,
  canHyperlink: boolean,
): boolean {
  return canHyperlink && isSafeOscScheme(url) && !/\s/.test(url);
}

/**
 * True if the visible label could deceive the user about where the link
 * actually points. The OSC 8 branch hides the URL target behind a clickable
 * label, so a model-emitted `[https://google.com](https://attacker.com)`
 * shows a label that *looks* like a different host than the click resolves
 * to — pre-OSC-8 rendering always kept `(url)` visible, so the deception
 * couldn't land. The fix is: when the label contains a URL-shaped substring
 * AND it doesn't equal the actual target, keep the `(url)` suffix visible
 * even though OSC 8 wrapping is otherwise active. The label is still
 * clickable (envelope is still emitted), but the user sees the real target.
 *
 * Three patterns trip the heuristic:
 *   1. Label contains `scheme://…` — covers `[https://google.com](https://evil.com)`.
 *   2. Label *starts* with a `scheme:` — covers `[mailto:x](mailto:y)`.
 *   3. Label contains a bare host token (`name.tld`) that doesn't equal the
 *      URL's hostname — covers the most common spoof shape an attacker
 *      would actually use: `[google.com](https://attacker.com)`.
 *
 * Heuristic is intentionally permissive: false positives just append a
 * harmless `(url)` suffix to niche labels (e.g. Python attrs like
 * `os.path` happen to look like a host); false negatives let a real spoof
 * through. ASCII-only hostname matching means an IDN-homograph attack
 * (Cyrillic `о` in `gооgle.com`) escapes the bare-host check, but the
 * fully-qualified-URL form of that same attack is still caught by pattern 1.
 *
 * 日本語
 * 表示されるラベルが、リンクの実際の行き先についてユーザーを欺く可能性があれば true。OSC 8 の分岐では
 * URL のリンク先がクリック可能なラベルの背後に隠れるため、モデルが出力した
 * `[https://google.com](https://attacker.com)` は、クリックで実際に開くのとは別のホストに*見える*
 * ラベルを表示してしまう。OSC 8 以前の描画では常に `(url)` が見えていたので、この偽装は成立しなかった。
 * 対策: ラベルに URL のような部分文字列が含まれ、かつそれが実際のリンク先と一致しない場合は、OSC 8 で
 * 包む場合でも `(url)` の後置表示を残す。ラベルは引き続きクリックできる（囲みは出力される）が、
 * ユーザーには本当のリンク先が見える。
 *
 * 次の 3 パターンでこのヒューリスティックが反応する:
 *   1. ラベルに `scheme://…` が含まれる — `[https://google.com](https://evil.com)` に対応。
 *   2. ラベルが `scheme:` で*始まる* — `[mailto:x](mailto:y)` に対応。
 *   3. ラベルに URL のホスト名と一致しない裸のホスト名トークン（`name.tld`）が含まれる — 攻撃者が
 *      実際に最もよく使う偽装の形 `[google.com](https://attacker.com)` に対応。
 *
 * ヒューリスティックは意図的に緩くしている: 誤検知（false positive）は、ニッチなラベル（たまたまホスト名に
 * 見える Python の属性 `os.path` など）に無害な `(url)` が付くだけだが、見逃し（false negative）は本物の
 * 偽装を通してしまう。ホスト名の照合は ASCII のみなので、IDN ホモグラフ攻撃（`gооgle.com` にキリル文字の
 * `о`）は裸のホスト名のチェックをすり抜けるが、同じ攻撃の完全な URL の形はパターン 1 で捕捉される。
 */
// 【注意: 実装との差異】上の JSDoc は内容的には下の labelMayDeceive() の説明だが、HOST_LIKE_RE 定数の
// 直前に置かれているため、エディタのホバー表示などでは HOST_LIKE_RE の説明として扱われる。
// 【補足】HOST_LIKE_RE は「ラベル.ラベル….英字 2 文字以上の TLD」の形のホスト名らしき文字列を探す（各ラベルは
// 英数字とハイフン、最大 63 文字）。'g' フラグなので match() で全件を取得できる。
const HOST_LIKE_RE =
  /\b[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)*\.[a-z]{2,}\b/gi;

// Dotted-quad IPv4 in a label: `[1.1.1.1](https://attacker.com)` is the
// same class of click-deception as a bare hostname but `HOST_LIKE_RE`'s
// alphabetic-TLD anchor skips it. Each octet is loosely bounded to 1-3
// digits; over-permissive (e.g. `999.999.999.999`) is fine — false
// positives just keep an extra `(url)` suffix.
//
// 日本語
// ラベル中のドット区切り 4 つ組の IPv4 アドレス: `[1.1.1.1](https://attacker.com)` は裸のホスト名と
// 同じ種類のクリック偽装だが、`HOST_LIKE_RE` は英字の TLD を要求するので検出できない。各オクテットは
// 1〜3 桁とゆるく制限するだけ。緩すぎる（例: `999.999.999.999`）のは問題ない — 誤検知しても `(url)` の
// 後置表示が余分に付くだけ。
const IPV4_LIKE_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

// 【補足】リンク先 URL のホスト名を小文字で取り出す。URL として解析できなければ undefined
// （new URL() は不正な URL で例外を投げるので try/catch で受ける）。
function targetHostname(url: string): string | undefined {
  try {
    const u = new URL(url);
    // `mailto:` URLs report an empty `hostname` — pull the domain out of
    // the email address after the `@` so labels like `[support@example.com]
    // (mailto:support@example.com)` don't trip the bare-host check.
    //
    // 日本語
    // `mailto:` の URL は `hostname` が空になる — そこで `@` の後ろのメールアドレスのドメインを取り出し、
    // `[support@example.com](mailto:support@example.com)` のようなラベルが裸のホスト名チェックに
    // 引っかからないようにする。
    if (u.protocol === 'mailto:') {
      const at = u.pathname.lastIndexOf('@');
      return at >= 0
        ? u.pathname.slice(at + 1).toLowerCase() || undefined
        : undefined;
    }
    return u.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

// 【補足】判定手順（説明は上の HOST_LIKE_RE 直前の JSDoc）:
//   1. ラベルと URL が完全一致 → false（偽装ではない）
//   2. ラベルに "://" を含む、または "scheme:" で始まる → true
//   3. ラベル中のホスト名・IPv4 らしき文字列を集める。無ければ false
//   4. リンク先のホスト名が取れなければ true（安全側に倒す）、取れたら 1 つでも不一致があれば true
// 呼び出し元: ./InlineMarkdownRenderer.tsx、./TableRenderer.tsx、ui/opentui/osc8-parity.ts。
export function labelMayDeceive(label: string, url: string): boolean {
  if (label === url) return false;
  if (/:\/\//.test(label) || /^[a-z][a-z0-9+.-]*:/i.test(label.trim())) {
    return true;
  }
  const lower = label.toLowerCase();
  const labelHosts = [
    ...(lower.match(HOST_LIKE_RE) ?? []),
    ...(lower.match(IPV4_LIKE_RE) ?? []),
  ];
  if (labelHosts.length === 0) return false;
  const target = targetHostname(url);
  if (!target) return true;
  return labelHosts.some((h) => h !== target);
}
