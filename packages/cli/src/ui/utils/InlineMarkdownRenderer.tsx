/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Text } from 'ink';
import { theme } from '../semantic-colors.js';
import stringWidth from 'string-width';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { renderInlineLatex } from './latexRenderer.js';
import {
  INK_INLINE_MARKDOWN_PATTERN,
  MD_LINK_CAPTURE,
  isSafeOscScheme,
  labelMayDeceive,
  osc8Close,
  osc8Open,
  sanitizeForOsc,
  shouldWrapMarkdownLink,
  supportsHyperlinks,
  trimTrailingUrlPunctuation,
} from './osc8.js';
import {
  mergeInlineMathMatches,
  unescapeMarkdownBeforeMath,
  unescapeMarkdownDollars,
} from './inline-math.js';

// 【補足】このファイルの役割: 1 行（または 1 段落）の中のインライン Markdown 記法
// （**太字**、*斜体*/_斜体_、~~取り消し線~~、`コード`、[ラベル](URL)、<u>下線</u>、生の URL、
// 設定で有効なら $数式$）を Ink の <Text> 要素の並びに変換する React コンポーネント RenderInline と、
// 表の列幅計算用に「記法を除いた表示幅」を求める getPlainTextLength() を提供する。
// 主な呼び出し元: ./MarkdownDisplay.tsx（段落・見出し・リスト項目・引用）、
// ../components/messages/StatusMessages.tsx・ToolConfirmationMessage.tsx。
// なお表のセルは ./TableRenderer.tsx が独自の文字列版（renderMarkdownToAnsi）で描画しており、ここは使わない。
// 関連: ./osc8.js（端末のハイパーリンク OSC 8 と正規表現の定義）、./inline-math.js（$...$ の検出と
// \$ のエスケープ解除）、./latexRenderer.js（LaTeX を Unicode 文字に変換）。
// 【補足】OSC 8 は端末に「この範囲はリンク」と伝えるエスケープシーケンス
// （ESC ] 8 ;; URL ESC \ … ESC ] 8 ;; ESC \）。対応端末ではラベルをクリックして URL を開ける。

// Constants for Markdown parsing
// Markdown 解析用の定数（各記法の記号の文字数）
const BOLD_MARKER_LENGTH = 2; // For "**" （"**" 用）
const ITALIC_MARKER_LENGTH = 1; // For "*" or "_" （"*" または "_" 用）
const STRIKETHROUGH_MARKER_LENGTH = 2; // For "~~") （"~~" 用）
const INLINE_CODE_MARKER_LENGTH = 1; // For "`" （"`" 用）
const UNDERLINE_TAG_START_LENGTH = 3; // For "<u>" （"<u>" 用）
const UNDERLINE_TAG_END_LENGTH = 4; // For "</u>" （"</u>" 用）
// 【補足】すべてのインライン記法をまとめた正規表現（osc8.ts の INK_INLINE_MARKDOWN_PATTERN）。
// `g` フラグ付きの RegExp は lastIndex という内部状態を持つため、mergeInlineMathMatches() 側が
// 毎回 lastIndex を 0 にリセットしてから使う。
const INLINE_MARKDOWN_REGEX = new RegExp(INK_INLINE_MARKDOWN_PATTERN, 'g');

const debugLogger = createDebugLogger('INLINE_MARKDOWN');

// 【補足】RenderInline の props。
// - text: 描画するテキスト（Markdown 記法を含みうる）
// - textColor: 記法の無いプレーンテキストだけの場合の文字色（既定はテーマの主文字色）
// - enableInlineMath: true なら $...$ を数式として描画する
interface RenderInlineProps {
  text: string;
  textColor?: string;
  enableInlineMath?: boolean;
}

// 【補足】処理の流れ:
//   1. 記法や URL が含まれないなら、そのまま 1 つの <Text> で返す（高速パス）。
//   2. mergeInlineMathMatches() が Markdown の一致と数式の一致を出現順に 1 つずつ返す
//      （generator 関数。for...of で順に取り出せる。Java の Iterator に近い）。
//   3. 一致の前の地の文を <Text> として追加し、一致部分は記法の種類ごとに装飾した <Text> にする。
//   4. 最後の一致より後ろの地の文を追加し、Fragment（<>…</>）でまとめて返す。
// key には文字位置を使い、React が各要素を区別できるようにする。
const RenderInlineInternal: React.FC<RenderInlineProps> = ({
  text,
  textColor = theme.text.primary,
  enableInlineMath = false,
}) => {
  // Early return for plain text without markdown or URLs
  // Markdown 記法も URL も含まないプレーンテキストなら早期に返す。
  // 【補足】\$（エスケープされたドル記号）を含む場合は、数式無効でもエスケープ解除が必要なので通常経路へ進む。
  if (
    !/[*_~`<[]|https?:/.test(text) &&
    !(enableInlineMath && text.includes('$')) &&
    !text.includes('\\$')
  ) {
    return <Text color={textColor}>{text}</Text>;
  }

  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  // Capability is stable for the duration of a single render — read it once
  // here so each matched link/URL doesn't re-walk the env-var table.
  //
  // 日本語
  // 端末がハイパーリンクに対応しているかは 1 回の描画中に変わらないので、ここで 1 回だけ読む。
  // こうすれば、一致したリンクや URL ごとに環境変数の表を調べ直さずに済む。
  const canHyperlink = supportsHyperlinks();
  for (const token of mergeInlineMathMatches(
    text,
    INLINE_MARKDOWN_REGEX,
    enableInlineMath,
  )) {
    const index =
      token.kind === 'math' ? token.span.index : (token.match.index ?? 0);

    // 【補足】直前の一致からこの一致までの地の文。数式の直前では、数式を開く $ の直前にある
    // バックスラッシュの扱いが変わるため unescapeMarkdownBeforeMath() を使う。
    if (index > lastIndex) {
      const prose = text.slice(lastIndex, index);
      nodes.push(
        <Text key={`t-${lastIndex}`}>
          {token.kind === 'math'
            ? unescapeMarkdownBeforeMath(prose)
            : unescapeMarkdownDollars(prose)}
        </Text>,
      );
    }

    if (token.kind === 'math') {
      nodes.push(
        <Text key={`m-${index}`} color={theme.text.accent}>
          {renderInlineLatex(unescapeMarkdownDollars(token.span.content))}
        </Text>,
      );
      lastIndex = index + token.span.raw.length;
      continue;
    }

    const match = token.match;
    const fullMatch = match[0];
    let renderedNode: React.ReactNode = null;
    const key = `m-${index}`;

    // 【補足】一致した文字列の先頭・末尾の記号で記法の種類を判定する。どの分岐にも当てはまらない
    // （または例外が出た）場合は renderedNode が null のままになり、下で元の文字列をそのまま描画する。
    try {
      if (
        fullMatch.startsWith('**') &&
        fullMatch.endsWith('**') &&
        fullMatch.length > BOLD_MARKER_LENGTH * 2
      ) {
        renderedNode = (
          <Text key={key} bold>
            {unescapeMarkdownDollars(
              fullMatch.slice(BOLD_MARKER_LENGTH, -BOLD_MARKER_LENGTH),
            )}
          </Text>
        );
        // 【補足】斜体の判定条件。誤検出（例: snake_case の変数名、`a*b*c` の掛け算、
        // `path/_dir_/file` のようなパス）を避けるため、次をすべて満たす場合だけ斜体にする:
        //   - 記号の直前・直後が単語文字（\w）でない
        //   - 直前 2 文字が「非空白 + . / \」でない、直後 2 文字が「. / \ + 非空白」でない
      } else if (
        fullMatch.length > ITALIC_MARKER_LENGTH * 2 &&
        ((fullMatch.startsWith('*') && fullMatch.endsWith('*')) ||
          (fullMatch.startsWith('_') && fullMatch.endsWith('_'))) &&
        !/\w/.test(text.substring(index - 1, index)) &&
        !/\w/.test(
          text.substring(
            index + fullMatch.length,
            index + fullMatch.length + 1,
          ),
        ) &&
        !/\S[./\\]/.test(text.substring(index - 2, index)) &&
        !/[./\\]\S/.test(
          text.substring(
            index + fullMatch.length,
            index + fullMatch.length + 2,
          ),
        )
      ) {
        renderedNode = (
          <Text key={key} italic>
            {unescapeMarkdownDollars(
              fullMatch.slice(ITALIC_MARKER_LENGTH, -ITALIC_MARKER_LENGTH),
            )}
          </Text>
        );
      } else if (
        fullMatch.startsWith('~~') &&
        fullMatch.endsWith('~~') &&
        fullMatch.length > STRIKETHROUGH_MARKER_LENGTH * 2
      ) {
        renderedNode = (
          <Text key={key} strikethrough>
            {unescapeMarkdownDollars(
              fullMatch.slice(
                STRIKETHROUGH_MARKER_LENGTH,
                -STRIKETHROUGH_MARKER_LENGTH,
              ),
            )}
          </Text>
        );
      } else if (
        fullMatch.startsWith('`') &&
        fullMatch.endsWith('`') &&
        fullMatch.length > INLINE_CODE_MARKER_LENGTH
      ) {
        // 【補足】開きと閉じで同じ数のバッククォートに囲まれた中身を取り出す（\1 は後方参照）。
        // `s` フラグで `.` が改行にも一致する。コード内ではドル記号のエスケープ解除はしない。
        const codeMatch = fullMatch.match(/^(`+)(.+?)\1$/s);
        if (codeMatch && codeMatch[2]) {
          renderedNode = (
            <Text key={key} color={theme.text.code}>
              {codeMatch[2]}
            </Text>
          );
        }
      } else if (
        fullMatch.startsWith('[') &&
        fullMatch.includes('](') &&
        fullMatch.endsWith(')')
      ) {
        const linkMatch = fullMatch.match(MD_LINK_CAPTURE);
        if (linkMatch) {
          const linkText = linkMatch[1] ?? '';
          const url = linkMatch[2] ?? '';
          const wrapOsc8 = shouldWrapMarkdownLink(url, canHyperlink);
          // When OSC 8 is active, render ONLY the markdown label — the
          // clickable target lives in the envelope, so repeating a long URL
          // in plain text would just clutter the output. Empty labels
          // (`[](url)`) fall back to showing the URL so the link stays
          // discoverable.
          //
          // When OSC 8 is NOT active (unsupported terminal, unsafe scheme,
          // whitespace in URL) we emit byte-identical legacy `label (url)`
          // rendering so the user can still read and copy the target.
          // The label is rendered inside the clickable region, so any bidi /
          // C0 / C1 byte the model embedded would still spoof the visible
          // text even though the OSC target is sanitized. Run the same
          // sanitizer over both the visible label AND any URL bytes that
          // end up as visible text (empty-label fallback, anti-deception
          // `(url)` suffix) when OSC 8 is active. The legacy `label (url)`
          // branch leaves both intact so today's unsupported-terminal
          // output stays byte-identical.
          //
          // 日本語
          // OSC 8 が有効なときは Markdown のラベルだけを描画する。クリック先は OSC 8 の囲み（envelope）に
          // 入っているので、長い URL を平文でも繰り返すと出力が散らかるだけ。ラベルが空（`[](url)`）の場合は、
          // リンクに気付けるよう URL を表示する。
          //
          // OSC 8 が有効でない場合（非対応端末、安全でないスキーム、URL に空白を含む）は、従来どおり
          // バイト単位で同一の `label (url)` 形式で出力し、ユーザーがリンク先を読んでコピーできるようにする。
          // ラベルはクリック可能な領域の中に描画されるため、OSC のリンク先を無害化（サニタイズ）しても、
          // モデルが埋め込んだ bidi（双方向テキスト制御）/ C0 / C1 制御文字のバイトがあれば表示テキストを
          // 偽装できてしまう。そこで OSC 8 有効時は、表示されるラベルと、表示テキストになる URL のバイト
          // （ラベルが空のときの代替表示や、偽装防止の `(url)` 接尾辞）の両方に同じサニタイザーをかける。
          // 従来の `label (url)` 分岐では両方とも手を加えず、現在の非対応端末向け出力をバイト単位で同一に保つ。
          const renderedLinkText = unescapeMarkdownDollars(linkText);
          const safeLabel = wrapOsc8
            ? sanitizeForOsc(renderedLinkText)
            : renderedLinkText;
          const safeUrl = wrapOsc8 ? sanitizeForOsc(url) : url;
          // Keep the `(url)` suffix visible when the label itself looks
          // like a (mismatched) URL — pre-OSC-8 rendering always showed the
          // target; eliding it now would let `[https://google.com](https://attacker.com)`
          // present a clickable "google.com" that resolves elsewhere.
          //
          // 日本語
          // ラベル自体が（リンク先と食い違う）URL のように見える場合は、`(url)` 接尾辞を表示したままにする。
          // OSC 8 導入前の描画は常にリンク先を表示していた。ここで省略すると、
          // `[https://google.com](https://attacker.com)` が「google.com」をクリック可能な表示にしつつ
          // 別の場所に飛ばせてしまう（フィッシング対策）。
          const showUrlSuffix = wrapOsc8 && labelMayDeceive(safeLabel, safeUrl);
          renderedNode = wrapOsc8 ? (
            <Text key={key}>
              <Text color={theme.text.link}>
                {osc8Open(url)}
                {safeLabel || safeUrl}
                {osc8Close()}
              </Text>
              {showUrlSuffix ? (
                <Text color={theme.text.link}> ({safeUrl})</Text>
              ) : null}
            </Text>
          ) : (
            <Text key={key}>
              {renderedLinkText}
              <Text color={theme.text.link}> ({url})</Text>
            </Text>
          );
        }
      } else if (
        fullMatch.startsWith('<u>') &&
        fullMatch.endsWith('</u>') &&
        fullMatch.length >
          UNDERLINE_TAG_START_LENGTH + UNDERLINE_TAG_END_LENGTH - 1 // -1 because length is compared to combined length of start and end tags （開始タグと終了タグを合わせた長さと比較するので -1 する）
      ) {
        renderedNode = (
          <Text key={key} underline>
            {unescapeMarkdownDollars(
              fullMatch.slice(
                UNDERLINE_TAG_START_LENGTH,
                -UNDERLINE_TAG_END_LENGTH,
              ),
            )}
          </Text>
        );
      } else if (fullMatch.match(/^https?:\/\//)) {
        // The bare-URL regex greedily eats trailing punctuation (`.`, `)`,
        // `,`, …). Trim that off the OSC 8 *target* so the clickable link
        // resolves correctly, while leaving the visible bytes unchanged so
        // unsupported terminals see today's output exactly. The bare-URL
        // alternative is anchored on `https?://`, so `isSafeOscScheme` is
        // redundant but kept as a cheap defense-in-depth assertion.
        //
        // 日本語
        // 生の URL を拾う正規表現は末尾の句読点（`.`、`)`、`,` など）まで貪欲に取り込んでしまう。
        // そこで OSC 8 のリンク先からはそれを取り除いてクリック時に正しく開けるようにしつつ、
        // 表示されるバイトは変えず、非対応端末では現在とまったく同じ出力になるようにする。
        // 生の URL の候補は `https?://` で始まるよう固定されているので `isSafeOscScheme` は冗長だが、
        // 安価な多層防御（defense-in-depth）の確認として残している。
        const trimmedUrl = canHyperlink
          ? trimTrailingUrlPunctuation(
              fullMatch,
              text[index + fullMatch.length],
            )
          : fullMatch;
        const wrapOsc8 = canHyperlink && isSafeOscScheme(trimmedUrl);
        renderedNode = (
          <Text key={key} color={theme.text.link}>
            {wrapOsc8 ? osc8Open(trimmedUrl) : null}
            {fullMatch}
            {wrapOsc8 ? osc8Close() : null}
          </Text>
        );
      }
    } catch (e) {
      debugLogger.error('Error parsing inline markdown part:', fullMatch, e);
      renderedNode = null;
    }

    nodes.push(
      renderedNode ?? (
        <Text key={key}>{unescapeMarkdownDollars(fullMatch)}</Text>
      ),
    );
    lastIndex = index + fullMatch.length;
  }

  if (lastIndex < text.length) {
    nodes.push(
      <Text key={`t-${lastIndex}`}>
        {unescapeMarkdownDollars(text.slice(lastIndex))}
      </Text>,
    );
  }

  return <>{nodes.filter((node) => node !== null)}</>;
};

// 【補足】React.memo で包み、props（text など）が変わらない限り再描画を省く。
// ストリーミング中は親が頻繁に再描画されるため、確定済みの行の再計算を避ける目的。
export const RenderInline = React.memo(RenderInlineInternal);

/**
 * Utility function to get the plain text length of a string with markdown formatting
 * This is useful for calculating column widths in tables
 *
 * 日本語
 * Markdown 記法を含む文字列について、記法を取り除いたプレーンテキストの長さを求めるユーティリティ関数。
 * 表の列幅を計算するのに役立つ。
 * 【補足】「長さ」は文字数ではなく stringWidth による端末上の表示幅（全角文字は 2）。
 * 手順: (1) RenderInline と同じトークン分割で数式を描画後の文字に、コードを中身に置き換え、
 * (2) 残った記法を正規表現で除去して、(3) 表示幅を測る。
 * 【補足】調査時点では packages/cli/src 内にテスト以外の呼び出し元は見当たらない
 * （TableRenderer.tsx は独自の幅計算を使っている）。
 * 【推測】最後のリンク除去の正規表現 `/.*\[(.*?)\]\(.*\)/` は先頭の `.*` がリンクより前の文字も
 * 消すため、リンクを含むセルでは幅を小さく見積もる可能性がある。
 */
export const getPlainTextLength = (
  text: string,
  enableInlineMath = false,
): number => {
  let normalizedText = '';
  let lastIndex = 0;

  for (const token of mergeInlineMathMatches(
    text,
    INLINE_MARKDOWN_REGEX,
    enableInlineMath,
  )) {
    const index =
      token.kind === 'math' ? token.span.index : (token.match.index ?? 0);
    const prose = text.slice(lastIndex, index);
    normalizedText +=
      token.kind === 'math'
        ? unescapeMarkdownBeforeMath(prose)
        : unescapeMarkdownDollars(prose);

    if (token.kind === 'math') {
      normalizedText += renderInlineLatex(
        unescapeMarkdownDollars(token.span.content),
      );
      lastIndex = index + token.span.raw.length;
      continue;
    }

    const match = token.match;
    const fullMatch = match[0];
    const codeMatch = fullMatch.match(/^(`+)(.+?)\1$/s);

    if (codeMatch?.[2]) {
      normalizedText += codeMatch[2];
    } else {
      normalizedText += unescapeMarkdownDollars(fullMatch);
    }
    lastIndex = index + fullMatch.length;
  }
  normalizedText += unescapeMarkdownDollars(text.slice(lastIndex));

  const cleanText = normalizedText
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/_(.*?)_/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/<u>(.*?)<\/u>/g, '$1')
    .replace(/.*\[(.*?)\]\(.*\)/g, '$1');
  return stringWidth(cleanText);
};
