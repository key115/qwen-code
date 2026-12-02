/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { unified } from 'unified';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';

// 【補足】このファイルの役割: エクスポート（HTML トランスクリプト）に含める Markdown を
// 安全な形に変換する「無害化（sanitize）ポリシー」の実装。
// - sanitizeMarkdownDocument(): リンク/画像/リンク定義の URL を検査し、危険なものを置換・除去する
// - transformRichMarkdownTasks()/countRichMarkdownTasks(): mermaid 等の「リッチ描画」が必要な
//   コードフェンスを数え、上限を超えた分を普通のテキストコードブロックに降格する
// - parseMarkdown()/walkMarkdown(): 予算（サイズ・深さ）付きの Markdown パースと AST 走査
// 主な呼び出し元: ./export-transcript-document.ts（Markdown ブロックの生成時）、
// packages/cli/src/services/display-translation-mod.ts（parseMarkdown/walkMarkdown を動的 import）。
// 【補足】パーサーは unified + remark（Markdown を mdast という AST に変換するライブラリ群）を使う。

// 【補足】remark が返す mdast ノードのうち、このファイルが使うプロパティだけを定義した最小の型。
// position.offset はソース文字列中の文字位置で、元テキストの部分置換（Replacement）に使う。
interface MarkdownPoint {
  offset?: number;
}

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  identifier?: string;
  lang?: string | null;
  meta?: string | null;
  children?: MarkdownNode[];
  position?: { start: MarkdownPoint; end: MarkdownPoint };
}

// 【補足】元の Markdown 文字列の [start, end) 区間を value で置き換える指示。
// AST から Markdown を再生成するのではなく、元テキストを部分的に書き換える方式を取っているため、
// 変更しない部分の書式はそのまま保たれる。
interface Replacement {
  start: number;
  end: number;
  value: string;
}

// 【補足】無害化の判断を呼び出し側に委ねるためのコールバック集（Strategy パターンに近い）。
// - normalizeUrl: 安全な URL を返す（不許可なら undefined）。元と異なる値なら「書き換えられた」扱い
// - replaceImage: 画像を置き換える Markdown 文字列を返す（許可されたデータ URL だけ残す等）
// - onUrlChange: URL を拒否/書き換えたことの通知（診断情報の記録用）
// - onComplexityLimit: Markdown が複雑すぎてパースを諦めたときの通知（`?` 付きなので省略可能）
// export-transcript-document.ts ではこれらが診断（diagnostics）や truncated フラグの更新に使われる。
export interface MarkdownDocumentPolicy {
  normalizeUrl(source: string): string | undefined;
  replaceImage(alt: string, source: string | undefined): string;
  onUrlChange(code: 'url_rejected' | 'url_sanitized'): void;
  onComplexityLimit?(): void;
}

// 【補足】悪意ある/巨大な Markdown でパーサーが極端に遅くなる・スタックを使い果たす事態を防ぐための上限値。
// どれかを超えると Markdown 全体を MARKDOWN_COMPLEXITY_FALLBACK の固定文言に置き換える。
// - SOURCE_CHARACTERS: 文字数（400K 文字）
// - INLINE_DELIMITERS: 強調等の区切り記号（* _ ~ $）の総数
// - BRACKET_DEPTH / BLOCKQUOTE_DEPTH: `[` のネストと `>` 引用のネストの深さ
// - AST_NODES / AST_DEPTH: パース後の AST のノード数と深さ
// - LEADING_INDENT: 行頭インデント幅（タブは 4 として数える。上限は AST 深さの 2 倍。
//   【推測】深いインデントは深いリストのネストに相当するため）
const MARKDOWN_COMPLEXITY_FALLBACK =
  '[markdown omitted: complexity limit exceeded]';
const MAX_MARKDOWN_SOURCE_CHARACTERS = 400 * 1024;
const MAX_MARKDOWN_INLINE_DELIMITERS = 2_048;
const MAX_MARKDOWN_BRACKET_DEPTH = 512;
const MAX_MARKDOWN_BLOCKQUOTE_DEPTH = 512;
const MAX_MARKDOWN_AST_NODES = 20_000;
const MAX_MARKDOWN_AST_DEPTH = 512;
const MAX_MARKDOWN_LEADING_INDENT = 2 * MAX_MARKDOWN_AST_DEPTH;

const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath);

// 【補足】パース前の安価な事前判定。リンク/画像/自動リンク/HTML の手がかりになる文字が
// 一つも無ければ URL を含み得ないので、高価なパースを省略して元の文字列をそのまま返せる。
function mayContainNavigableMarkdown(value: string): boolean {
  return (
    value.includes(']') ||
    value.includes('@') ||
    /www\.|(?:https?|mailto|javascript|data):/i.test(value) ||
    (value.includes('<') && value.includes('>'))
  );
}

function mayContainFencedCode(value: string): boolean {
  return value.includes('```') || value.includes('~~~');
}

// 【補足】予算付きの Markdown パース。
// 1. まずソース文字列を走査して上限内か判定（isMarkdownSourceWithinBudget）
// 2. remark でパース
// 3. 生成された AST のノード数・深さを判定（isMarkdownTreeWithinBudget）
// どこかで上限超過・例外が起きたら undefined を返し、呼び出し側が「複雑すぎる」扱いにする。
// `as unknown as MarkdownNode` は、ライブラリの型から自前の最小型へ強制変換する二段キャスト。
export function parseMarkdown(value: string): MarkdownNode | undefined {
  if (!isMarkdownSourceWithinBudget(value)) return undefined;
  try {
    const root = markdownParser.parse(value) as unknown as MarkdownNode;
    return isMarkdownTreeWithinBudget(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】パース前に、行単位の簡易スキャンで「パーサーを重くする構造」が上限内かを調べる。
// 各行について:
// 1. 行頭の `>`（引用マーカー）を数えて引用の深さを求める（深すぎれば false）
// 2. コードフェンス（``` や ~~~）の内側はインライン記号を数えない（コード中の * 等は無害なため）。
//    フェンスは同じ文字で同じ以上の長さの行で閉じる（CommonMark の規則に合わせている）
// 3. HTML ブロック内もフェンス開始と見なさない（保守的に HTML ブロックの開始を検出）
// 4. 行頭インデント幅、`[` のネスト深さ、強調記号の総数を数え、上限超過で false
// バックスラッシュでエスケープされた記号は数えない。
function isMarkdownSourceWithinBudget(value: string): boolean {
  if (value.length > MAX_MARKDOWN_SOURCE_CHARACTERS) return false;
  const source = value.replace(/\r\n?/g, '\n');
  let inlineDelimiters = 0;
  let bracketDepth = 0;
  let fence:
    | { character: string; length: number; blockquoteDepth: number }
    | undefined;
  let htmlBlockDepth: number | undefined;
  // 【補足】正規表現の `y`（sticky）フラグは「lastIndex の位置からのみマッチを試す」指定。
  // 行頭から `>` マーカーを 1 つずつ連続して読み進めるために使う。
  const blockquoteMarkerPattern = / {0,3}>[ \t]?/y;
  for (const line of source.split('\n')) {
    const blockquoteOffsets = [0];
    let contentOffset = 0;
    let blockquoteDepth = 0;
    while (!fence || blockquoteDepth < fence.blockquoteDepth) {
      blockquoteMarkerPattern.lastIndex = contentOffset;
      const blockquoteMarker = blockquoteMarkerPattern.exec(line);
      if (!blockquoteMarker) break;
      contentOffset = blockquoteMarkerPattern.lastIndex;
      blockquoteDepth += 1;
      blockquoteOffsets.push(contentOffset);
      if (!fence && blockquoteDepth > MAX_MARKDOWN_BLOCKQUOTE_DEPTH) {
        return false;
      }
    }
    const contentLine = line.slice(contentOffset);
    if (fence && blockquoteDepth < fence.blockquoteDepth) fence = undefined;
    const fenceText = (
      fence ? line.slice(blockquoteOffsets[fence.blockquoteDepth]) : contentLine
    ).replace(/^ {0,3}/, '');
    const fenceRun = /^(`+|~+)/.exec(fenceText)?.[1];
    if (fence) {
      if (
        fenceRun?.[0] === fence.character &&
        fenceRun.length >= fence.length &&
        fenceText.slice(fenceRun.length).trim() === ''
      ) {
        fence = undefined;
      }
      continue;
    }
    if (
      htmlBlockDepth !== undefined &&
      (blockquoteDepth < htmlBlockDepth ||
        line.slice(blockquoteOffsets[htmlBlockDepth]).trim() === '')
    ) {
      htmlBlockDepth = undefined;
    }
    if (
      htmlBlockDepth === undefined &&
      startsConservativeHtmlBlock(contentLine)
    ) {
      htmlBlockDepth = blockquoteDepth;
    }
    if (htmlBlockDepth === undefined && fenceRun && fenceRun.length >= 3) {
      const character = fenceRun[0];
      const info = fenceText.slice(fenceRun.length);
      if (character !== '`' || !info.includes('`')) {
        fence = { character, length: fenceRun.length, blockquoteDepth };
        continue;
      }
    }

    let leadingIndent = 0;
    for (const character of contentLine) {
      if (character === ' ') leadingIndent += 1;
      else if (character === '\t') leadingIndent += 4;
      else break;
      if (leadingIndent > MAX_MARKDOWN_LEADING_INDENT) return false;
    }
    let escaped = false;
    for (const character of contentLine) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (character === '\\') {
        escaped = true;
        continue;
      }
      if (character === '[') {
        bracketDepth += 1;
        if (bracketDepth > MAX_MARKDOWN_BRACKET_DEPTH) return false;
      } else if (character === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (
        character === '*' ||
        character === '_' ||
        character === '~' ||
        character === '$'
      ) {
        inlineDelimiters += 1;
        if (inlineDelimiters > MAX_MARKDOWN_INLINE_DELIMITERS) {
          return false;
        }
      }
    }
  }
  return true;
}

function startsConservativeHtmlBlock(line: string): boolean {
  return /^ {0,3}<(?:\/?[A-Za-z][A-Za-z0-9-]*(?:\s|\/?>|$)|!--|\?|!\[CDATA\[|![A-Z])/.test(
    line,
  );
}

// 【補足】AST を深さ優先・前順（親→子、子は左から）で走査する。再帰ではなく明示的なスタックを使い、
// 深い木でもコールスタック溢れを起こさない。visit が false を返すとそのノードの子は辿らない
// （コードブロック内や置換済みノードの中を見ないために使う）。
export function walkMarkdown(
  node: MarkdownNode,
  visit: (node: MarkdownNode) => boolean | void,
): void {
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visit(current) === false) continue;
    const children = current.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
}

function isMarkdownTreeWithinBudget(root: MarkdownNode): boolean {
  const stack: Array<{ node: MarkdownNode; depth: number }> = [
    { node: root, depth: 0 },
  ];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    nodes += 1;
    if (
      nodes > MAX_MARKDOWN_AST_NODES ||
      current.depth > MAX_MARKDOWN_AST_DEPTH
    ) {
      return false;
    }
    for (const child of current.node.children ?? []) {
      stack.push({ node: child, depth: current.depth + 1 });
    }
  }
  return true;
}

function rangeOf(
  node: MarkdownNode,
): { start: number; end: number } | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return typeof start === 'number' && typeof end === 'number'
    ? { start, end }
    : undefined;
}

// 【補足】置換指示を元文字列に適用する。開始位置の降順（後ろから）に適用することで、
// 前方の置換によって後方のオフセットがずれる問題を避ける。直前に適用した区間と重なる置換は捨てる。
function applyReplacements(value: string, replacements: Replacement[]): string {
  let result = value;
  let previousStart = Number.POSITIVE_INFINITY;
  for (const replacement of replacements.sort(
    (left, right) => right.start - left.start,
  )) {
    if (replacement.end > previousStart) continue;
    result =
      result.slice(0, replacement.start) +
      replacement.value +
      result.slice(replacement.end);
    previousStart = replacement.start;
  }
  return result;
}

function normalizedIdentifier(node: MarkdownNode): string | undefined {
  return node.identifier?.trim().toLowerCase();
}

function markdownText(node: MarkdownNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return node.value ?? '';
  }
  if (node.type === 'image') return node.alt ?? '';
  return (node.children ?? []).map(markdownText).join('');
}

function escapeLabel(value: string): string {
  return value.replace(/([\\[\]])/g, '\\$1');
}

// 【補足】危険/変更されたリンクの置換文字列を作る。
// - 安全な URL が無い: `[label](...)` 形式ならラベル文字列だけ残し、自動リンク等なら `[link omitted]`
// - 安全な URL がある: `[label](<安全な URL>)` に組み直す（自動リンクなら URL だけ）
function safeLinkReplacement(
  original: string,
  node: MarkdownNode,
  safe: string | undefined,
): string {
  if (!safe) {
    return original.trimStart().startsWith('[')
      ? escapeLabel(markdownText(node))
      : '[link omitted]';
  }
  if (!original.trimStart().startsWith('[')) return safe;
  return `[${escapeLabel(markdownText(node))}](${markdownDestination(safe)})`;
}

// 【補足】URL を `<...>` 形式のリンク先にする。中の `<` `>` をパーセントエンコードして、
// 括弧や空白を含む URL でも Markdown の構文を壊さないようにする。
function markdownDestination(value: string): string {
  return `<${value.replaceAll('<', '%3C').replaceAll('>', '%3E')}>`;
}

// 【補足】Markdown 中のリンク・画像の URL を policy に従って無害化した文字列を返す。
// 処理の流れ:
// 1. URL を含み得なければそのまま返す。パースが予算超過なら固定文言を返す
// 2. 1 回目の走査: リンク定義（`[id]: url`）を集め、画像参照/リンク参照で使われる id を分類
// 3. 2 回目の走査で置換指示を作る:
//    - code/inlineCode: 中は触らない
//    - image / imageReference / `<img>` を含む HTML: policy.replaceImage() の結果に置換
//    - 画像からしか参照されない定義: 削除（画像側で処理済みのため）
//    - それ以外の定義・リンク: normalizeUrl() で検査し、変わった場合だけ置換して onUrlChange() で通知
// 4. applyReplacements() で元の文字列に反映
export function sanitizeMarkdownDocument(
  value: string,
  policy: MarkdownDocumentPolicy,
): string {
  if (!mayContainNavigableMarkdown(value)) return value;
  const root = parseMarkdown(value);
  if (!root) {
    policy.onComplexityLimit?.();
    return MARKDOWN_COMPLEXITY_FALLBACK;
  }
  const definitions = new Map<string, MarkdownNode>();
  const imageDefinitionIds = new Set<string>();
  const linkDefinitionIds = new Set<string>();
  walkMarkdown(root, (node) => {
    if (node.type === 'definition') {
      const identifier = normalizedIdentifier(node);
      if (identifier && !definitions.has(identifier)) {
        definitions.set(identifier, node);
      }
    } else if (node.type === 'imageReference') {
      const identifier = normalizedIdentifier(node);
      if (identifier) imageDefinitionIds.add(identifier);
    } else if (node.type === 'linkReference') {
      const identifier = normalizedIdentifier(node);
      if (identifier) linkDefinitionIds.add(identifier);
    }
  });

  const replacements: Replacement[] = [];
  walkMarkdown(root, (node) => {
    const range = rangeOf(node);
    if (!range) return;
    if (node.type === 'code' || node.type === 'inlineCode') return false;
    if (node.type === 'image') {
      replacements.push({
        ...range,
        value: policy.replaceImage(node.alt ?? '', node.url),
      });
      return false;
    }
    if (node.type === 'imageReference') {
      const definition = definitions.get(normalizedIdentifier(node) ?? '');
      replacements.push({
        ...range,
        value: policy.replaceImage(node.alt ?? '', definition?.url),
      });
      return false;
    }
    if (node.type === 'html' && /<img\b/i.test(node.value ?? '')) {
      replacements.push({
        ...range,
        value: policy.replaceImage('', undefined),
      });
      return false;
    }
    if (node.type === 'definition') {
      const identifier = normalizedIdentifier(node);
      if (
        identifier &&
        imageDefinitionIds.has(identifier) &&
        !linkDefinitionIds.has(identifier)
      ) {
        replacements.push({ ...range, value: '' });
        return false;
      }
      const source = node.url ?? '';
      const safe = policy.normalizeUrl(source);
      if (safe === source) return false;
      policy.onUrlChange(safe ? 'url_sanitized' : 'url_rejected');
      replacements.push({
        ...range,
        value:
          safe && identifier
            ? `[${escapeLabel(identifier)}]: ${markdownDestination(safe)}`
            : '',
      });
      return false;
    }
    if (node.type === 'link') {
      const source = node.url ?? '';
      const safe = policy.normalizeUrl(source);
      if (safe === source) return;
      policy.onUrlChange(safe ? 'url_sanitized' : 'url_rejected');
      replacements.push({
        ...range,
        value: safeLinkReplacement(
          value.slice(range.start, range.end),
          node,
          safe,
        ),
      });
      return false;
    }
    return undefined;
  });
  return applyReplacements(value, replacements);
}

// 【補足】コードブロックの言語名を小文字で返す。言語指定なし・text/plain 系は「リッチ描画不要」として undefined。
// 【推測】ここで言語を持つブロックは、ビューア側でシンタックスハイライトや mermaid 等の描画処理（リッチ描画タスク）の対象になる。
function richLanguage(node: MarkdownNode): string | undefined {
  if (node.type !== 'code' || !node.lang) return undefined;
  const language = node.lang.trim().toLowerCase();
  return ['text', 'plain', 'plaintext'].includes(language)
    ? undefined
    : language;
}

// 【補足】コードフェンスの開始行だけを書き換えて「普通のテキストブロック」に降格する置換を作る。
// 例: "```mermaid" → "```text [source fallback: mermaid]"（言語名は 32 文字で切る）。
// 中身のコードは残るので、描画はされないがソースとしては読める。
function demoteFence(
  value: string,
  node: MarkdownNode,
  language: string,
): Replacement | undefined {
  const range = rangeOf(node);
  if (!range) return undefined;
  const relativeLineEnd = value.slice(range.start, range.end).search(/[\r\n]/);
  const end =
    relativeLineEnd === -1 ? range.end : range.start + relativeLineEnd;
  const opening = value.slice(range.start, end);
  const match = /^(`{3,}|~{3,})[ \t]*(\S+)(.*)$/.exec(opening);
  if (!match) return undefined;
  return {
    start: range.start,
    end,
    value: `${match[1]}text${match[3]} [source fallback: ${language.slice(0, 32)}]`,
  };
}

// 【補足】言語付きコードブロックごとに keepTask(language) を呼び、false が返ったものを降格する。
// export-transcript-document.ts では keepTask がリッチ描画数の上限（maxRichRenderTasks）を数えており、
// 上限を超えた分だけが text ブロックになる。
export function transformRichMarkdownTasks(
  value: string,
  keepTask: (language: string) => boolean,
  onComplexityLimit?: () => void,
): string {
  if (!mayContainFencedCode(value)) return value;
  const replacements: Replacement[] = [];
  const root = parseMarkdown(value);
  if (!root) {
    onComplexityLimit?.();
    return MARKDOWN_COMPLEXITY_FALLBACK;
  }
  walkMarkdown(root, (node) => {
    const language = richLanguage(node);
    if (!language || keepTask(language)) return;
    const replacement = demoteFence(value, node, language);
    if (replacement) replacements.push(replacement);
  });
  return applyReplacements(value, replacements);
}

// 【補足】リッチ描画対象のコードブロック数を数えるだけの関数（文字列は変更しない）。
// パースが予算超過の場合は 0 を返す。
export function countRichMarkdownTasks(value: string): number {
  if (!mayContainFencedCode(value)) return 0;
  let count = 0;
  const root = parseMarkdown(value);
  if (!root) return 0;
  walkMarkdown(root, (node) => {
    if (richLanguage(node)) count += 1;
  });
  return count;
}
