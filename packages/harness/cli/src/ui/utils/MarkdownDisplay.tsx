/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MarkdownDisplay — renders markdown content in the terminal via Ink.
 *
 * Architecture (post-migration):
 *   markdown text → marked.lexer() → Token[]
 *     ├─ code tokens  → <RenderCodeBlock> (Ink component, syntax highlighting)
 *     │    └─ closed ```mermaid fences → <MermaidBlock> (box-drawing diagram)
 *     ├─ table tokens → <TableRenderer>   (Ink component, box-drawing layout)
 *     └─ other tokens → formatToken()     → ANSI string → <Text>
 */
// MarkdownDisplay は Ink で端末に Markdown を描画する。
// 移行後は marked.lexer() でトークン列を作り、コードは RenderCodeBlock で構文を強調し、閉じた Mermaid フェンスは MermaidBlock で罫線の図にする。
// 表は TableRenderer で罫線付きに整え、それ以外は formatToken() の ANSI 文字列を Text に渡す。

// 【補足】このファイルの役割（上の説明の補足）: AI の応答テキストを端末向けに組版して表示する中心的なコンポーネント。
// 主な呼び出し元: messages/AssistantMessage.tsx（モデル応答）、ExitPlanModeDialog.tsx、BtwDialog.tsx など。
// isPending（応答をストリーミング受信中か）によって解析方法を切り替え、受信中は差分だけを解析して負荷を抑える。
import React, { useContext, useRef } from 'react';
import { Text, Box } from 'ink';
import type { Token, Tokens } from 'marked';
import { colorizeCode } from './CodeColorizer.js';
import { TableRenderer } from './TableRenderer.js';
import { CODE_BLOCK_PREFIX_PADDING, RenderCodeBlock } from './CodeBlock.js';
import { MermaidBlock, MermaidRenderContext } from './MermaidBlock.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { useAlternateBuffer } from '../hooks/useAlternateBuffer.js';
import {
  createStreamingMarkdownLexerState,
  isFencedCodeClosed,
  isMermaidLang,
  lexMarkdown,
  lexStreamingMarkdown,
} from './markdownTokenizer.js';
import {
  buildMarkdownChunks,
  createMarkdownChunkCache,
} from './markdownChunks.js';

// 【補足】text: 表示する Markdown 本文。isPending: まだ受信途中なら true。
// availableTerminalHeight: 使える高さ（生 Markdown 表示時の行数制限に使う）。
// renderMarkdown: false なら組版せず Markdown のソースを色付きで表示する。
interface MarkdownDisplayProps {
  text: string;
  isPending: boolean;
  availableTerminalHeight?: number;
  terminalWidth: number;
  renderMarkdown?: boolean;
  /** Let a preview frame shrink to its content within terminalWidth. */
  // プレビューの枠を terminalWidth の範囲で内容に合わせて縮められるようにする。
  shrinkToContent?: boolean;
}

const MarkdownDisplayInternal: React.FC<MarkdownDisplayProps> = ({
  text,
  isPending,
  availableTerminalHeight,
  terminalWidth,
  renderMarkdown = true,
  shrinkToContent = false,
}) => {
  useThemeRevision();
  const settings = useSettings();
  const isAlternateBuffer = useAlternateBuffer();
  // 【補足】useRef は再描画をまたいで値を保持する入れ物（再描画の原因にはならない）。
  // ストリーミング用の解析状態と、整形済みチャンクのキャッシュをここに持ち、毎回の全解析を避ける。
  const streamingLexerState = useRef(createStreamingMarkdownLexerState());
  const chunkCache = useRef(createMarkdownChunkCache());
  // 【補足】useContext は親コンポーネントが Provider で渡した値を受け取る仕組み（引数で渡さずに深い子まで値を届ける）。
  // 会話のエクスポート時などは false が渡され、Mermaid 図を描かずソースのまま残す。
  const mermaidAllowed = useContext(MermaidRenderContext);
  // Box-drawing art is noise to assistive tech. Config folds in the
  // --screen-reader flag; many hosts (and test harnesses) render markdown
  // under a partial config, so fall back to the setting when it is absent.
  // 罫線文字の図は支援技術では読みづらい。
  // Config には --screen-reader が反映されるが、ホストやテストによっては Markdown の描画に一部だけの設定を渡すので、Config 側の値がなければ設定値を参照する。
  const config = useContext(ConfigContext);
  const screenReaderEnabled =
    typeof config?.getScreenReader === 'function'
      ? config.getScreenReader()
      : (settings.merged.ui.accessibility?.screenReader ?? false);
  const renderMermaid =
    mermaidAllowed &&
    !screenReaderEnabled &&
    settings.merged.ui.renderMermaid !== false;

  // 【補足】<></> は空の Fragment。何も表示しない要素を返している。
  if (!text) return <></>;

  // Raw markdown mode - display syntax-highlighted markdown without rendering
  // 生の Markdown を表示するモード。
  // 内容を組版せず、Markdown 自体の構文を強調して表示する。
  if (!renderMarkdown) {
    const colorizedMarkdown = colorizeCode({
      code: text,
      language: 'markdown',
      availableHeight: isAlternateBuffer ? undefined : availableTerminalHeight,
      maxWidth: terminalWidth - CODE_BLOCK_PREFIX_PADDING,
      settings,
      hideLineNumbers: true,
    });
    return (
      <Box paddingLeft={CODE_BLOCK_PREFIX_PADDING} flexDirection="column">
        {colorizedMarkdown}
      </Box>
    );
  }

  // Parse markdown into AST tokens
  // Markdown を構文木のトークンに解析する。
  const tokens = isPending
    ? lexStreamingMarkdown(text, streamingLexerState.current)
    : lexMarkdown(text);
  const elements: React.ReactNode[] = [];
  // Keys are derived from token position, never from a running element
  // counter: a run that gains a chunk mid-stream would otherwise shift every
  // later key by one and remount the code blocks below it.
  // キーはトークン位置から求める。
  // 順に増やす要素番号を使うと、受信中にチャンクが増えたとき後続の全キーが一つずつずれ、下にあるコードブロックが再マウントされる。
  let runTokens: Token[] = [];
  let runStartIndex = 0;

  // 【補足】flushRun: 溜めておいた「コードでも表でもないトークン」の連続（run）を
  // buildMarkdownChunks で ANSI 文字列のチャンクにまとめ、Text 要素として elements に追加する。
  // コードブロックや表に出会うたびに先に呼び、表示順を保つ。
  const flushRun = () => {
    if (runTokens.length === 0) return;
    const chunks = buildMarkdownChunks(runTokens, chunkCache.current);
    for (let index = 0; index < chunks.length; index++) {
      elements.push(
        <Text key={`text-${runStartIndex}-${index}`} wrap="wrap">
          {chunks[index]}
        </Text>,
      );
    }
    runTokens = [];
  };

  // 【補足】トークンを先頭から順に見て 3 種類に振り分ける:
  //   1. code  → MermaidBlock（閉じた mermaid フェンスの場合）または RenderCodeBlock
  //   2. table → RenderTable（TableRenderer）
  //   3. それ以外 → runTokens に溜めて、後で flushRun でまとめて文字列化
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type === 'code') {
      // Code blocks are rendered as Ink components for syntax highlighting
      // コードブロックは構文を強調するため Ink コンポーネントとして描画する。
      flushRun();
      const codeToken = token as Tokens.Code;
      const lang = codeToken.lang || null;
      // Mermaid switches to a diagram only once its fence closes. An
      // unclosed fence swallows every later line into this token, so drawing
      // it would hide the rest of the message.
      // Mermaid はフェンスが閉じた後にだけ図に切り替える。
      // 閉じない間は後続の全行が同じトークンに入るので、そこで図を描くとメッセージの残りが隠れる。
      const drawMermaid =
        renderMermaid && isMermaidLang(lang) && isFencedCodeClosed(codeToken);
      elements.push(
        drawMermaid ? (
          <MermaidBlock
            key={`code-${index}`}
            source={codeToken.text}
            lang={lang}
            shrinkToContent={shrinkToContent}
            terminalWidth={terminalWidth}
          />
        ) : (
          <RenderCodeBlock
            key={`code-${index}`}
            content={codeToken.text}
            lang={lang}
            shrinkToContent={shrinkToContent}
            terminalWidth={terminalWidth}
          />
        ),
      );
    } else if (token.type === 'table') {
      // Tables are rendered as Ink components for box-drawing layout
      // 表は Ink コンポーネントで罫線付きに配置する。
      flushRun();
      const tableToken = token as Tokens.Table;
      // Pass raw text to TableRenderer — it handles inline formatting
      // via parseMarkdownToANSI internally. Passing pre-formatted ANSI
      // strings would cause double-processing.
      // TableRenderer 内で parseMarkdownToANSI が行内書式を処理するので、生のテキストを渡す。
      // 整形済みの ANSI 文字列を渡すと二重に処理してしまう。
      const headers = tableToken.header.map((cell) => cell.text);
      const rows = tableToken.rows.map((row) => row.map((cell) => cell.text));
      elements.push(
        <RenderTable
          key={`table-${index}`}
          headers={headers}
          rows={rows}
          terminalWidth={terminalWidth}
        />,
      );
    } else {
      // Everything else → one or more ANSI chunks via buildMarkdownChunks
      // その他は buildMarkdownChunks を通じ、一つ以上の ANSI チャンクにする。
      if (runTokens.length === 0) runStartIndex = index;
      runTokens.push(token);
    }
  }
  flushRun();

  // flexShrink={0} is load-bearing, not cosmetic. Every <Text wrap="wrap">
  // carries flexShrink: 1, which on a column is the main axis: under a
  // height-constrained ancestor yoga spreads the shrink across all siblings,
  // so k chunks would each lose interior rows and overpaint each other where
  // one <Text> merely lost its tail. Pinning the whole message as a single
  // non-shrinking unit matches what RenderCodeBlock already declares.
  // flexShrink を 0 にするのは表示を維持するため。
  // 折り返す Text の flexShrink は 1 で、列方向では縦が主軸になる。
  // 祖先の高さに制約があると Yoga が縮小量を全兄弟に分配するため、単独の Text なら末尾が欠けるだけの場所で、複数のチャンクはそれぞれの内部の行が消えて描画が重なる。
  // RenderCodeBlock と同様、メッセージ全体を一つの縮まない単位に固定する。
  return (
    <Box
      flexDirection="column"
      width={shrinkToContent ? undefined : terminalWidth}
      maxWidth={terminalWidth}
      flexShrink={0}
    >
      {elements}
    </Box>
  );
};

// ---------------------------------------------------------------------------
// Table wrapper (delegates to TableRenderer)
// ---------------------------------------------------------------------------
// 表の処理を TableRenderer に委ねるラッパー。

interface RenderTableProps {
  headers: string[];
  rows: string[][];
  terminalWidth: number;
}

const RenderTableInternal: React.FC<RenderTableProps> = ({
  headers,
  rows,
  terminalWidth,
}) => (
  <TableRenderer headers={headers} rows={rows} terminalWidth={terminalWidth} />
);

// 【補足】React.memo で包み、headers/rows/terminalWidth が変わらない限り表の再レイアウトを省く。
const RenderTable = React.memo(RenderTableInternal);

export const MarkdownDisplay = React.memo(MarkdownDisplayInternal);
