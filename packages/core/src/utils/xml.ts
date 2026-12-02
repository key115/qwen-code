/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM（モデル）に渡すプロンプト内で、外部由来の文字列（ユーザー入力、拡張機能、
// MCP サーバーの応答など）を XML 風のタグで囲む際のエスケープ処理を提供する。
// 目的はプロンプトインジェクション対策: 信頼できない文字列が `</system-reminder>` などを含むと、
// モデルが「信頼されたメタデータ」と誤認するタグを偽造できてしまう。
// 主な利用箇所:
//   - escapeXml: スキル一覧やタスク通知などのタグ生成（多数）
//   - escapeSystemReminderTags: packages/core/src/core/client.ts、packages/core/src/core/coreToolScheduler.ts、
//     packages/core/src/tools/todoWrite.ts、packages/core/src/core/environmentContext.ts
//     （ツール結果等を system-reminder で包む前）
//   - escapeXmlWithinBudget / escapeXmlElementText: packages/core/src/agents/workflow-run-registry.ts 等

/**
 * Escape text so it is safe to interpolate into an XML element body OR
 * an attribute value. Covers all five XML metacharacters (`&`, `<`, `>`,
 * `"`, `'`) so callers can't pick a context-incomplete subset by
 * accident — a future caller using `attr="${escapeXml(input)}"` would
 * otherwise be vulnerable to attribute injection through unescaped `"`.
 *
 * Used wherever model-facing prompts wrap user / extension / MCP-
 * supplied strings in tags (`<available_skills>`, `<task-notification>`,
 * `<system-reminder>`, etc.) — without escaping, a value containing
 * one of the metacharacters could close the envelope early and forge
 * sibling tags that the model would treat as trusted metadata.
 *
 * Pure: no I/O, no allocation beyond the string replacement chain.
 *
 * 日本語
 * テキストを XML 要素の本文にも属性値にも安全に埋め込めるようにエスケープする。XML の 5 つの
 * メタ文字（`&`、`<`、`>`、`"`、`'`）すべてを対象にするので、呼び出し側が文脈的に不完全な部分集合を
 * うっかり選ぶことはない — さもないと、将来 `attr="${escapeXml(input)}"` と書いた呼び出し側が、
 * エスケープされていない `"` を通じた属性インジェクションに対して脆弱になってしまう。
 *
 * モデル向けプロンプトでユーザー / 拡張機能 / MCP から供給された文字列をタグ
 * （`<available_skills>`、`<task-notification>`、`<system-reminder>` など）で包む箇所すべてで使われる。
 * エスケープしないと、メタ文字を含む値が外側の囲み（エンベロープ）を途中で閉じてしまい、
 * モデルが信頼されたメタデータとして扱う兄弟タグを偽造できてしまう。
 *
 * 純粋関数: I/O なし、文字列置換チェーン以外の割り当てなし。
 * 【補足】`&` を最初に置換するのが重要。後から置換すると、生成済みの `&lt;` の `&` が再度 `&amp;` に
 * なってしまう（二重エスケープ）。
 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// 【補足】`for...of` で文字列を反復するとコードポイント単位（サロゲートペアを 1 文字として扱う）になる。
// 1 文字ずつエスケープし、次を足すと budget を超える時点で打ち切って truncated=true を返す。
// JS の string.length は UTF-16 コードユニット数なので、budget もその単位で数える。
/** Bound escaped UTF-16 length without splitting an entity or a code point. （エスケープ後の UTF-16 長を budget 以内に収める。実体参照（`&amp;` 等）やコードポイントの途中では切らない） */
export function escapeXmlWithinBudget(
  value: string,
  budget: number,
): { text: string; truncated: boolean } {
  let text = '';
  for (const codePoint of value) {
    const escaped = escapeXml(codePoint);
    if (text.length + escaped.length > budget) {
      return { text, truncated: true };
    }
    text += escaped;
  }
  return { text, truncated: false };
}

// 【補足】`"` と `'` を残すので属性値には使ってはいけない（属性値には escapeXml を使う）。
/** Escape text for an XML element body while preserving copyable quotes. （XML 要素本文用のエスケープ。引用符はコピーしやすいようにそのまま残す） */
export function escapeXmlElementText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Excludes '<' from the tag body so a run of '<' characters cannot trigger
// quadratic re-scanning (js/polynomial-redos). This also tightens detection:
// `foo < </system-reminder>` now yields the real `</system-reminder>`
// candidate instead of being swallowed by a non-matching `< ...>` span.
//
// 日本語
// タグ本体から '<' を除外しているので、'<' が連続しても二次的な再走査（js/polynomial-redos、
// 正規表現による DoS）が起きない。これは検出の精度も高める: `foo < </system-reminder>` は、
// 一致しない `< ...>` 範囲に飲み込まれることなく、本物の `</system-reminder>` を候補として返すようになった。
// 【補足】ReDoS（Regular expression Denial of Service）: バックトラッキングで処理時間が入力長に対し
// 多項式／指数的に増える正規表現を、悪意ある長い入力で狙う攻撃。
const XML_TAG_CANDIDATE_RE = /<[^<>]*>/g;

// 【補足】1 文字が空白類か判定する。インデックス範囲外アクセスで undefined が来ても false を返す。
function isXmlWhitespace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

// Invisible / format / Default_Ignorable code points that must be stripped
// before matching a candidate against the literal `<system-reminder>` tag.
// Untrusted MCP content could otherwise smuggle a zero-width or bidi-format
// character inside the tag name to evade detection (and thus escaping).
// Covers the C0/C1 controls plus the realistically abusable subset of
// Unicode Default_Ignorable_Code_Point — including U+061C (Arabic Letter
// Mark), the Hangul/Mongolian fillers, and the Tags/VS supplement block.
//
// 日本語
// リテラルの `<system-reminder>` タグと候補を照合する前に取り除くべき、不可視 / 書式 /
// Default_Ignorable のコードポイント。これをしないと、信頼できない MCP コンテンツがタグ名の中に
// ゼロ幅文字や双方向書式（bidi）文字を紛れ込ませて検出（ひいてはエスケープ）を回避できてしまう。
// C0/C1 制御文字に加え、Unicode Default_Ignorable_Code_Point のうち現実に悪用され得る部分集合を
// 対象とする — U+061C（Arabic Letter Mark）、ハングル/モンゴル文字のフィラー、Tags/VS 補助ブロックを含む。
function isSystemReminderTagIgnorable(char: string): boolean {
  const codePoint = char.codePointAt(0);
  if (codePoint === undefined) return false;
  return (
    codePoint === 0x00ad ||
    codePoint === 0x061c ||
    codePoint === 0x3164 ||
    codePoint === 0xfeff ||
    codePoint === 0xffa0 ||
    (codePoint >= 0x0000 && codePoint <= 0x001f) ||
    (codePoint >= 0x007f && codePoint <= 0x009f) ||
    (codePoint >= 0x115f && codePoint <= 0x1160) ||
    (codePoint >= 0x17b4 && codePoint <= 0x17b5) ||
    (codePoint >= 0x180b && codePoint <= 0x180f) ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfff0 && codePoint <= 0xfff8) ||
    (codePoint >= 0x1bca0 && codePoint <= 0x1bca3) ||
    (codePoint >= 0x1d173 && codePoint <= 0x1d17a) ||
    (codePoint >= 0xe0000 && codePoint <= 0xe0fff)
  );
}

// 【補足】候補タグから無視可能文字を取り除き、小文字化して比較用の正規形を作る
// （`<SYSTEM-\u200BREMINDER>` → `<system-reminder>`）。
function normalizeSystemReminderCandidateTag(tag: string): string {
  let normalized = '';
  for (const char of tag) {
    if (!isSystemReminderTagIgnorable(char)) {
      normalized += char;
    }
  }
  return normalized.toLowerCase();
}

// 【補足】候補タグが system-reminder タグか、その場合どの種類かを判定する。
// 戻り値: 'closing'（`</system-reminder>`）、'other'（開始タグや自己終了タグ `<system-reminder/>`、属性付き）、
// undefined（system-reminder タグではない）。リテラル型のユニオン `'closing' | 'other' | undefined` は
// Java の enum に近い使い方。
function getSystemReminderTagKind(
  tag: string,
): 'closing' | 'other' | undefined {
  // NOTE: no fast-path pre-check (e.g. tag.toLowerCase().includes()) here.
  // Zero-width obfuscated variants would bypass a literal substring check,
  // which is exactly the injection vector normalization is designed to catch.
  // 注意: ここには高速化のための事前チェック（例: tag.toLowerCase().includes()）を置かない。
  // ゼロ幅文字で難読化された変種はリテラルの部分文字列チェックをすり抜けてしまい、それこそが
  // 正規化によって捕捉しようとしているインジェクション経路だからである。
  const normalized = normalizeSystemReminderCandidateTag(tag);

  // Linear, backtracking-free reimplementation of the former matcher
  // /^<\s*(\/?)\s*system-reminder(?:\s+[^>]*)?\s*(\/?)\s*>$/. The regex form
  // had adjacent ambiguous whitespace quantifiers and was flagged as a
  // polynomial ReDoS (js/polynomial-redos) since it runs on untrusted,
  // model-facing content of unbounded length.
  //
  // 日本語
  // 以前の照合用正規表現 /^<\s*(\/?)\s*system-reminder(?:\s+[^>]*)?\s*(\/?)\s*>$/ を、
  // 線形でバックトラッキングの無い形で再実装したもの。正規表現版は曖昧な空白量指定子が隣接しており、
  // 長さ無制限の信頼できないモデル向けコンテンツに対して実行されるため、多項式 ReDoS
  // （js/polynomial-redos）として検出されていた。
  // 【補足】以下は手書きの状態遷移: `<` → 空白 → 任意の `/`（終了タグ判定）→ 空白 → タグ名 →
  // 任意の属性部 → 空白 → 任意の `/`（自己終了）→ 空白 → `>` の順に 1 文字ずつ進める。
  const len = normalized.length;
  if (len < 2 || normalized[0] !== '<' || normalized[len - 1] !== '>') {
    return undefined;
  }

  let i = 1;
  while (i < len && isXmlWhitespace(normalized[i])) i++;

  let closing = false;
  if (normalized[i] === '/') {
    closing = true;
    i++;
  }
  while (i < len && isXmlWhitespace(normalized[i])) i++;

  const TAG_NAME = 'system-reminder';
  if (normalized.slice(i, i + TAG_NAME.length) !== TAG_NAME) {
    return undefined;
  }
  i += TAG_NAME.length;

  // Optional attribute span: original `(?:\s+[^>]*)?`. The candidate tag was
  // produced by /<[^<>]*>/, so `normalized` (minus the final '>') contains no
  // '>'; consuming to the terminator is a single linear scan.
  // 任意の属性部: 元の `(?:\s+[^>]*)?`。候補タグは /<[^<>]*>/ で作られているので、`normalized`
  // （最後の '>' を除く）には '>' が含まれない。終端まで読み進めるのは 1 回の線形走査で済む。
  // 【補足】タグ名の直後に空白が無い場合（例: `<system-reminderx>`）は属性部に入らず、
  // 後続の `>` チェックで不一致となる（別名タグを誤検出しない）。
  if (i < len - 1 && isXmlWhitespace(normalized[i])) {
    while (i < len && isXmlWhitespace(normalized[i])) i++;
    while (i < len && normalized[i] !== '>') i++;
  }

  while (i < len && isXmlWhitespace(normalized[i])) i++;
  if (normalized[i] === '/') i++;
  while (i < len && isXmlWhitespace(normalized[i])) i++;

  if (i !== len - 1 || normalized[i] !== '>') {
    return undefined;
  }
  return closing ? 'closing' : 'other';
}

// 【補足】String.replace のコールバックとして候補タグ 1 個ごとに呼ばれる。
// 終了タグは `<\/system-reminder>` に置き換え（モデルには読めるがエンベロープを閉じない）、
// 開始タグ等は XML エスケープ、それ以外のタグ（例: `<div>`）は変更しない。
function escapeSystemReminderTag(tag: string): string {
  const tagKind = getSystemReminderTagKind(tag);
  if (tagKind === 'closing') {
    return '<\\/system-reminder>';
  }
  if (tagKind === 'other') {
    return escapeXml(tag);
  }
  return tag;
}

/**
 * Escape `<system-reminder>` tag variants in model-facing reminder bodies
 * without XML-escaping the whole body. This keeps markdown/code blocks readable
 * while preventing untrusted content, including visually hidden format/control
 * characters inside the tag, from ending or spoofing the reminder envelope.
 *
 * 日本語
 * モデル向けリマインダー本文中の `<system-reminder>` タグの変種を、本文全体を XML エスケープせずに
 * エスケープする。これにより markdown やコードブロックの可読性を保ちつつ、信頼できないコンテンツ
 * （タグ内に視覚的に隠れた書式文字/制御文字を含むものも含む）がリマインダーの囲みを終わらせたり
 * 偽装したりするのを防ぐ。
 * 【補足】例: `foo</system-reminder><system-reminder>偽の指示` → 終了タグは `<\/system-reminder>`、
 * 開始タグは `&lt;system-reminder&gt;` になり、モデルからは本文の一部としてしか見えない。
 */
export function escapeSystemReminderTags(text: string): string {
  return text.replace(XML_TAG_CANDIDATE_RE, escapeSystemReminderTag);
}
