/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the OSC 8 hyperlink security constraints from the ink
 * renderers (ui/utils/osc8.ts + InlineMarkdownRenderer + TableRenderer):
 * scheme allowlist, label-deception defense, unsafe/whitespace fallback to
 * the legacy `label (url)` spelling, and bare-URL target trimming. Output is
 * a plain string (envelope + visible text) that an OpenTUI text renderable
 * can emit unchanged, so both renderers stay in lockstep.
 *
 * 日本語
 * ink レンダラー（ui/utils/osc8.ts + InlineMarkdownRenderer + TableRenderer）が持つ
 * OSC 8 ハイパーリンクのセキュリティ制約を OpenTUI 側でも同等に再現する。具体的には、
 * スキームの許可リスト（allowlist）、ラベルによる偽装への対策、安全でない URL や空白を含む
 * URL では従来の `label (url)` 表記へフォールバックすること、そして裸の URL の
 * リンク先末尾のトリミングである。出力は（エンベロープ + 表示テキストからなる）単なる
 * 文字列で、OpenTUI のテキスト描画要素がそのまま出力できるため、両レンダラーの挙動が
 * 常に一致する。
 */

// 【補足】このファイルの役割: OSC 8（端末にクリック可能なハイパーリンクを埋め込む
// エスケープシーケンス `ESC ] 8 ;; URL ESC \ 表示文字 ESC ] 8 ;; ESC \`）の描画ロジックを
// OpenTUI 向けに提供する。安全性判定などの本体は ../utils/osc8.ts にあり、ここでは
// それを re-export しつつ、Markdown リンクと裸 URL を 1 トークンずつ文字列化する
// renderMarkdownLink() / renderBareUrl() を追加している。
// 【補足】基準コミット時点で、このファイルを import しているのは osc8-parity.test.ts のみ
// （grep 結果）。ink と OpenTUI の挙動一致（パリティ）をテストで固定する目的と思われる（【推測】）。

import {
  osc8Open,
  osc8Close,
  isSafeOscScheme,
  trimTrailingUrlPunctuation,
  shouldWrapMarkdownLink,
  labelMayDeceive,
  sanitizeForOsc,
  supportsHyperlinks,
  osc8Hyperlink,
  wrapForMultiplexer,
  HYPERLINK_ENV_KEYS,
  MD_LINK_PATTERN,
  MD_LINK_CAPTURE,
} from '../utils/osc8.js';
import { unescapeMarkdownDollars } from '../utils/inline-math.js';

// 【補足】import したものをそのまま再エクスポートしている。OpenTUI 側のコードが
// ../utils/osc8.js を直接参照せず、このモジュール 1 つから必要な関数を取れるようにするため。
export {
  osc8Open,
  osc8Close,
  isSafeOscScheme,
  trimTrailingUrlPunctuation,
  shouldWrapMarkdownLink,
  labelMayDeceive,
  sanitizeForOsc,
  supportsHyperlinks,
  osc8Hyperlink,
  wrapForMultiplexer,
  HYPERLINK_ENV_KEYS,
  MD_LINK_PATTERN,
  MD_LINK_CAPTURE,
};

export interface Osc8LinkRender {
  /** Bytes to emit: optional OSC 8 envelope around the visible text. （出力するバイト列。表示テキストを OSC 8 エンベロープで囲む場合と囲まない場合がある） */
  text: string;
  /** True when the OSC 8 envelope was applied. （OSC 8 エンベロープを適用したとき true） */
  wrapped: boolean;
  /** True when the anti-deception `(url)` suffix was appended. （偽装対策の `(url)` 接尾辞を付けたとき true） */
  deceptionSuffix: boolean;
}

/**
 * Render one markdown `[label](url)` token with the ink
 * InlineMarkdownRenderer semantics:
 *  - OSC 8 active (capable terminal + allowlisted scheme + no whitespace):
 *    emit only the clickable label; an empty label falls back to the URL so
 *    the link stays discoverable. When the label could deceive about the
 *    real target (it looks like a different URL/host), keep the `(url)`
 *    suffix visible even though wrapping is active.
 *  - Otherwise: byte-identical legacy `label (url)` spelling so the user
 *    sees the suspicious target before any click.
 *
 * 日本語
 * Markdown の `[label](url)` トークン 1 つを、ink の InlineMarkdownRenderer と同じ意味論で描画する。
 *  - OSC 8 が有効な場合（対応端末 + 許可リストにあるスキーム + 空白を含まない）:
 *    クリック可能なラベルだけを出力する。ラベルが空ならリンクを見つけられるよう URL を
 *    代わりに表示する。ラベルが実際のリンク先を偽装しうる（別の URL やホストに見える）場合は、
 *    エンベロープで囲んでいても `(url)` 接尾辞を表示したままにする。
 *  - それ以外: 従来の `label (url)` 表記をバイト単位で同一に出力し、ユーザーがクリック前に
 *    怪しいリンク先を目にできるようにする。
 *
 * 【補足】例: ラベル "https://good.example" / URL "https://evil.example" の場合、
 * labelMayDeceive が true となり、表示は「https://good.example (https://evil.example)」になる。
 */
export function renderMarkdownLink(
  label: string,
  url: string,
  canHyperlink: boolean,
): Osc8LinkRender {
  // Ink unescapes backslash-dollars in BOTH branches before use (the
  // math-enabled markdown pipeline emits '\$' labels routinely).
  // ink はどちらの分岐でも使用前にバックスラッシュ付きドル記号を元に戻す
  // （数式対応の Markdown パイプラインは '\$' を含むラベルを日常的に出力するため）。
  const renderedLabel = unescapeMarkdownDollars(label);
  const wrap = shouldWrapMarkdownLink(url, canHyperlink);
  if (!wrap) {
    return {
      text: `${renderedLabel} (${url})`,
      wrapped: false,
      deceptionSuffix: false,
    };
  }
  // 【補足】sanitizeForOsc で制御文字を除去し、エンベロープを途中で閉じるような
  // 注入（ESC や BEL の混入）を防いでから組み立てる。
  const safeLabel = sanitizeForOsc(renderedLabel);
  const safeUrl = sanitizeForOsc(url);
  const showSuffix = labelMayDeceive(safeLabel, safeUrl);
  const envelope = `${osc8Open(url)}${safeLabel || safeUrl}${osc8Close()}`;
  return {
    text: showSuffix ? `${envelope} (${safeUrl})` : envelope,
    wrapped: true,
    deceptionSuffix: showSuffix,
  };
}

/**
 * Render a bare `https://…` URL run with the ink InlineMarkdownRenderer
 * semantics: the OSC 8 *target* drops trailing sentence punctuation (so the
 * click resolves), while the visible text keeps it byte-for-byte for
 * terminals without OSC 8.
 *
 * 日本語
 * 裸の `https://…` URL の連なりを ink の InlineMarkdownRenderer と同じ意味論で描画する。
 * OSC 8 の *リンク先* からは文末の句読点を落とす（クリックで正しく開けるように）一方、
 * 表示テキストは OSC 8 非対応端末のためにバイト単位でそのまま残す。
 *
 * 【補足】nextCharacter は URL 直後の文字。trimTrailingUrlPunctuation（../utils/osc8.ts）は
 * これが区切り文字のとき末尾の "_" も落とす。末尾の ")" などは URL 内の "(" と
 * 釣り合わない場合だけ落とす。canHyperlink が false ならトリミング自体を行わない。
 */
export function renderBareUrl(
  url: string,
  canHyperlink: boolean,
  nextCharacter = '',
): Osc8LinkRender {
  const trimmed = canHyperlink
    ? trimTrailingUrlPunctuation(url, nextCharacter)
    : url;
  const wrap = canHyperlink && isSafeOscScheme(trimmed);
  if (!wrap) {
    return { text: url, wrapped: false, deceptionSuffix: false };
  }
  return {
    text: `${osc8Open(trimmed)}${url}${osc8Close()}`,
    wrapped: true,
    deceptionSuffix: false,
  };
}
