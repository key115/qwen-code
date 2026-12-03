/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MermaidBlock — draws a closed ```mermaid fence as Unicode box-drawing art.
 *
 * The renderer (`lovely-mermaid`) is loaded with a dynamic import the first
 * time a mermaid block mounts, so startup and the non-interactive output
 * modes never evaluate it. Until it resolves, and on any failure, the block
 * renders exactly like an ordinary code block:
 *   - the library throws, returns null (unsupported kind), or reports any
 *     warning (it drops unparseable statements and keeps drawing, which would
 *     show a silently wrong diagram);
 *   - the source is empty or larger than MERMAID_MAX_SOURCE_BYTES;
 *   - the art is wider than the available columns or taller than
 *     MERMAID_MAX_ROWS.
 */
// MermaidBlock は閉じた Mermaid フェンスを Unicode の罫線図にする。
// lovely-mermaid は最初にブロックがマウントされたときだけ動的にインポートし、起動時や非対話出力では評価しない。
// 読み込み中や失敗時は通常のコードブロックと同じ表示にする。
// 対象はライブラリの例外、未対応の種類を示す null、解析できない文を捨てて誤った図を描く恐れがある警告、空または MERMAID_MAX_SOURCE_BYTES を超えるソース、表示可能な列数を超える幅または MERMAID_MAX_ROWS を超える高さの図。

// 【補足】このファイルの役割（上の説明の補足）: MarkdownDisplay.tsx から、閉じた ```mermaid フェンスに対して使われる。
// lovely-mermaid（Mermaid 記法を端末用の文字図に変換する外部ライブラリ）を遅延読み込みし、
// 結果をキャッシュして、条件を満たさなければ普通のコードブロック（CodeBlock.tsx の RenderCodeBlock）で表示する。
import React, { createContext, useEffect, useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import type { MermaidArt, Role } from 'lovely-mermaid';
import { runLogger } from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import { CODE_BLOCK_PREFIX_PADDING, RenderCodeBlock } from './CodeBlock.js';

// 【補足】MERMAID_MAX_ROWS: 図の最大行数。MERMAID_MAX_SOURCE_BYTES: 図にするソースの最大サイズ（8 KiB）。
// ART_CACHE_LIMIT: 罫線図キャッシュの最大件数。大きな図の計算や表示で端末が重くなるのを防ぐ上限。
export const MERMAID_MAX_ROWS = 80;
export const MERMAID_MAX_SOURCE_BYTES = 8 * 1024;
const ART_CACHE_LIMIT = 64;

/**
 * Lets a subtree opt out of diagram rendering. Conversation export provides
 * `false` so exported text keeps the mermaid source.
 */
// 部分木ごとに図の描画を無効にできる。
// 会話のエクスポートでは false とし、テキスト内に Mermaid のソースを保持する。
export const MermaidRenderContext = createContext(true);

// ---------------------------------------------------------------------------
// Lazy renderer loading
// ---------------------------------------------------------------------------
// 描画ライブラリの遅延読み込み。

// 【補足】typeof import('...') は「そのモジュールを動的 import したときに得られるオブジェクトの型」。
// 型だけを参照するので、この行でライブラリが読み込まれることはない。
// LoadState はライブラリの読み込み状態を表す文字列リテラルのユニオン型（idle → loading → ready / failed）。
type MermaidModule = typeof import('lovely-mermaid');
type LoadState = 'idle' | 'loading' | 'ready' | 'failed';

// 【補足】読み込み状態はモジュール内の変数（プロセス全体で 1 つ）で共有する。
// 複数の MermaidBlock が同時に表示されてもライブラリの読み込みは 1 回だけで済む。
// loadListeners は状態変化を知らせる購読者の集合で、下の useSyncExternalStore が登録する。
let loadState: LoadState = 'idle';
let mermaidModule: MermaidModule | null = null;
let loadPromise: Promise<void> | null = null;
const loadListeners = new Set<() => void>();

function subscribeLoadState(listener: () => void): () => void {
  loadListeners.add(listener);
  return () => {
    loadListeners.delete(listener);
  };
}

function getLoadState(): LoadState {
  return loadState;
}

function setLoadState(next: LoadState): void {
  loadState = next;
  for (const listener of loadListeners) listener();
}

/** Starts loading the renderer once; later calls return the same promise. */
// 描画ライブラリの読み込みを一度だけ開始し、以降の呼び出しでは同じ Promise を返す。
// 【補足】import('lovely-mermaid') は動的 import（実行時に必要になってから読み込む ESM の機能）で、Promise を返す。
// then の第 1 引数が成功時、第 2 引数が失敗時の処理。失敗してもログを残して 'failed' にするだけで、
// 表示はコードブロックにフォールバックする（例外を外に投げない）。
export function loadMermaidRenderer(): Promise<void> {
  if (loadPromise) return loadPromise;
  setLoadState('loading');
  loadPromise = import('lovely-mermaid').then(
    (module) => {
      mermaidModule = module;
      setLoadState('ready');
    },
    (error: unknown) => {
      runLogger.warn('[MermaidBlock] Failed to load mermaid renderer:', error);
      setLoadState('failed');
    },
  );
  return loadPromise;
}

// ---------------------------------------------------------------------------
// Art cache
// ---------------------------------------------------------------------------
// 罫線図のキャッシュ。

// Keyed by source, not token identity: remounts (virtualized list scrolling,
// width re-keying) and terminal resizes would otherwise re-run layout. `null`
// is a cached result too, so an unsupported diagram is not re-parsed and
// re-logged on every frame. Insertion-order eviction is enough here.
// トークンの参照ではなくソースをキーにする。
// 仮想一覧のスクロールや幅によるキー変更で再マウントした場合や、端末がリサイズされた場合に再計算を避けるため。
// 未対応の図を毎フレーム再解析してログに書かないよう null もキャッシュする。
// 古い項目は追加順に取り除けばよい。
const artCache = new Map<string, MermaidArt | null>();

/** Test hook: drops cached layouts. */
// キャッシュ済みのレイアウトを捨てるテスト用の呼び出し口。
export function clearMermaidArtCache(): void {
  artCache.clear();
}

// 【補足】ソースから罫線図を生成する（キャッシュ付き）。手順:
//   1. 空のソース・サイズ超過は null（図にしない）。
//   2. キャッシュにあればそれを返す（null も「図にできない」という結果として保存されている）。
//   3. mermaid.render() で生成。例外や警告があれば null 扱い。
//   4. キャッシュが上限なら最も古い項目を 1 件消してから保存する（Map は追加順を保つので keys() の先頭が最古）。
function getMermaidArt(
  source: string,
  mermaid: MermaidModule,
): MermaidArt | null {
  if (!source.trim()) return null;
  if (Buffer.byteLength(source, 'utf8') > MERMAID_MAX_SOURCE_BYTES) return null;
  if (artCache.has(source)) return artCache.get(source) ?? null;

  let art: MermaidArt | null = null;
  try {
    art = mermaid.render(source);
  } catch (error) {
    runLogger.warn('[MermaidBlock] Failed to render mermaid diagram:', error);
  }
  if (art && art.warnings.length > 0) art = null;

  if (artCache.size >= ART_CACHE_LIMIT) {
    const oldest = artCache.keys().next().value;
    if (oldest !== undefined) artCache.delete(oldest);
  }
  artCache.set(source, art);
  return art;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
// 図の描画。

/** Theme color for a diagram cell role; `none` stays uncolored. */
// 図のセルの役割に対応するテーマ色。
// none は色を付けない。
// 【補足】lovely-mermaid は図の各文字片に役割（Role: 枠線・テキスト・矢印など）を付けて返すので、
// それを現在のテーマのセマンティックカラー（../semantic-colors.ts の theme）に対応付ける。
export function mermaidRoleColor(role: Role): string | undefined {
  switch (role) {
    case 'border':
      return theme.border.default;
    case 'text':
      return theme.text.primary;
    case 'edge':
    case 'title':
      return theme.text.accent;
    case 'edgeLabel':
      return theme.text.secondary;
    default:
      return undefined;
  }
}

interface MermaidBlockProps {
  /** Fence body, without the fence lines. */
  // 開始と終了のフェンス行を除いた本文。
  source: string;
  /** Info string, passed through to the code-block fallback. */
  // コードブロック表示に戻すときに引き渡す情報文字列。
  lang: string | null;
  terminalWidth: number;
  shrinkToContent?: boolean;
}

// 【補足】描画の流れ:
//   1. useSyncExternalStore で上のモジュール変数 loadState を購読する（外部の状態を React の再描画に結び付ける標準フック）。
//   2. まだ読み込み前（idle）なら useEffect で読み込みを開始する（描画後に実行される副作用）。
//   3. 準備ができていれば図を生成し、幅や高さが収まらなければコードブロック表示に切り替える。
//   4. 収まる場合は行ごと・文字片ごとに色付きの Text を並べて図を描く。
const MermaidBlockInternal: React.FC<MermaidBlockProps> = ({
  source,
  lang,
  terminalWidth,
  shrinkToContent = false,
}) => {
  useThemeRevision();
  const state = useSyncExternalStore(subscribeLoadState, getLoadState);

  useEffect(() => {
    if (state === 'idle') void loadMermaidRenderer();
  }, [state]);

  const contentWidth = terminalWidth - CODE_BLOCK_PREFIX_PADDING;
  const art =
    state === 'ready' && mermaidModule && contentWidth > 0
      ? getMermaidArt(source, mermaidModule)
      : null;

  if (!art || art.width > contentWidth || art.plain.length > MERMAID_MAX_ROWS) {
    return (
      <RenderCodeBlock
        content={source}
        lang={lang}
        terminalWidth={terminalWidth}
        shrinkToContent={shrinkToContent}
      />
    );
  }

  return (
    <Box
      paddingLeft={CODE_BLOCK_PREFIX_PADDING}
      flexDirection="column"
      width={shrinkToContent ? undefined : terminalWidth}
      maxWidth={terminalWidth}
      flexShrink={0}
    >
      {art.styled.map((spans, row) => {
        // Trailing unstyled padding only adds width; drop it.
        // 装飾のない末尾の余白は幅を増すだけなので取り除く。
        const end = spans.findLastIndex((span) => span.role !== 'none') + 1;
        // An empty <Text> can collapse to zero height; keep blank rows.
        // 空の Text は高さがゼロになる場合があるため、空行は維持する。
        if (end === 0) return <Text key={row}> </Text>;
        return (
          // truncate-end: if a wide glyph measures differently in the
          // terminal, losing a column beats reflowing the grid.
          // 末尾で切り詰める。
          // 幅広の文字が端末で異なる幅に計測されても、格子全体を折り返すより 1 列分を省く方がよい。
          <Text key={row} wrap="truncate-end">
            {spans.slice(0, end).map((span, index) => (
              <Text
                key={index}
                color={mermaidRoleColor(span.role)}
                bold={span.role === 'title'}
              >
                {span.text}
              </Text>
            ))}
          </Text>
        );
      })}
    </Box>
  );
};

export const MermaidBlock = React.memo(MermaidBlockInternal);
