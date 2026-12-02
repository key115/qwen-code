/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigContext } from '../contexts/ConfigContext.js';
import path from 'node:path';
import React from 'react';
import { Box, Text, useIsScreenReaderEnabled } from 'ink';
import type { Config, TerminalImageDisplay } from '@qwen-code/qwen-code-core';
import type { InlineImageData } from '../types.js';
import { MaxSizedBox } from './shared/MaxSizedBox.js';
import { useTerminalOutput } from '../contexts/TerminalOutputContext.js';
import {
  markKittyImageWritten,
  prepareInlineTerminalImage,
  renderTerminalImage,
  wasKittyImageWritten,
  type TerminalImageRenderResult,
} from '../utils/terminal-image-renderer.js';
import { theme } from '../semantic-colors.js';
import {
  sanitizeMultilineForDisplay,
  sanitizeTerminalText,
} from '../utils/textUtils.js';

// 【補足】このファイルの役割: 画像をターミナル内に直接表示するコンポーネント。
// 2 種類の入力に対応する:
// - ファイル画像: ツール結果（TerminalImageDisplay: ファイルパス + MIME 型）。
//   呼び出し元 packages/cli/src/ui/components/messages/ToolMessage.tsx。
// - インライン画像: 会話メッセージに添付された base64 画像（InlineImageData）。
//   呼び出し元 packages/cli/src/ui/components/messages/ConversationMessages.tsx。
// 実際の変換（Kitty グラフィックスプロトコル用エスケープシーケンス生成、または chafa による
// ANSI 文字アート化、キャッシュ）は ui/utils/terminal-image-renderer.ts が担当し、
// ここでは結果の種類に応じた描画とセキュリティ上の制限（ワークスペース外・サンドボックス）を扱う。

// 【補足】共通 props: contentWidth = 使える桁数、availableTerminalHeight = 使える行数（省略時は無制限）。
interface SharedTerminalImageProps {
  contentWidth: number;
  availableTerminalHeight?: number;
}

// 【補足】`extends` で共通 props を継承したインターフェース（Java のインターフェース継承と同様）。
interface FileTerminalImageProps extends SharedTerminalImageProps {
  data: TerminalImageDisplay;
  config: Config;
}

interface InlineTerminalImageProps extends SharedTerminalImageProps {
  image: InlineImageData;
}

// 【補足】2 つの props 型のユニオン型。どちらかの形で渡される。実行時には 'image' in props で判別する
// （TypeScript はこの `in` チェックで型を絞り込む＝型ガード（type guard）として扱う）。
type TerminalImageProps = FileTerminalImageProps | InlineTerminalImageProps;

// 【補足】レンダリング結果（TerminalImageRenderResult）の種類ごとに描画する内部コンポーネント:
// - 'kitty': Kitty プロトコル対応ターミナル。画像本体のエスケープシーケンスを生の stdout に書き込み、
//   Ink 側には画像を配置するためのプレースホルダー文字だけを描画する。
// - 'ansi': 文字と色で近似した画像（chafa の出力行）を描画する。
// - 'unavailable': 表示できない理由のテキストを描画する。
const RenderedTerminalImage: React.FC<
  SharedTerminalImageProps & {
    result: TerminalImageRenderResult;
    unavailableText: string;
  }
> = ({ result, unavailableText, contentWidth, availableTerminalHeight }) => {
  // 【補足】writeRaw は Ink を経由せず端末へ直接書き込む関数（TerminalOutputContext 経由。既定は process.stdout.write）。
  const writeRaw = useTerminalOutput();

  // 【補足】Kitty の場合のみ、描画後（useEffect）に画像データを端末へ送信する。
  // - 同じ画像（key）を既に送信済みなら再送しない。Ink の Static 領域への移動やリサイズで再マウントされても、
  //   端末側は画像 ID を保持しているのでプレースホルダーの再描画だけで済む（数 MB の base64 再送を避ける）。
  // - 送信済みマークを先に付けてから process.nextTick() で書き込むのは、Ink の今回の描画出力が
  //   済んだ後にシーケンスを書き込み、描画内容と混ざらないようにするため【推測】。
  React.useEffect(() => {
    if (result.kind !== 'kitty') return;
    if (wasKittyImageWritten(result.key)) return;
    markKittyImageWritten(result.key);
    const sequence = result.sequence;
    process.nextTick(() => writeRaw(sequence));
  }, [result, writeRaw]);

  if (result.kind === 'unavailable') {
    return (
      <Text color={theme.text.secondary} wrap="wrap">
        {unavailableText}
      </Text>
    );
  }
  // 【補足】MaxSizedBox は指定の最大幅・高さを超える部分を切り取る共通部品。overflowDirection="bottom" は
  // 下側を切り取ることを意味する。空行は ' ' に置き換えて行の高さを保つ。
  if (result.kind === 'ansi') {
    return (
      <MaxSizedBox
        maxHeight={availableTerminalHeight}
        maxWidth={contentWidth}
        overflowDirection="bottom"
      >
        {result.lines.map((line, index) => (
          <Box key={index}>
            <Text>{line || ' '}</Text>
          </Box>
        ))}
      </MaxSizedBox>
    );
  }
  // 【補足】ここに来るのは 'kitty' の場合。Kitty の Unicode プレースホルダー方式では、
  // 色（前景色に画像 ID を埋め込む）付きの特殊文字の並びを描くと、端末がその位置に送信済みの画像を表示する。
  return (
    <MaxSizedBox
      maxHeight={availableTerminalHeight}
      maxWidth={contentWidth}
      overflowDirection="bottom"
    >
      {result.placeholder.lines.map((line, index) => (
        <Box key={index}>
          <Text color={result.placeholder.color} wrap="truncate-end">
            {line}
          </Text>
        </Box>
      ))}
    </MaxSizedBox>
  );
};

const FileTerminalImage: React.FC<FileTerminalImageProps> = ({
  data,
  config,
  contentWidth,
  availableTerminalHeight,
}) => {
  // 【補足】セキュリティ: ツール結果で渡されたパスを絶対パスに正規化し、ワークスペース内かを確認する。
  // ワークスペース外のファイル（例: ~/.ssh 配下の画像やシステムファイル）を表示のために読み込まないための制限。
  const filePath = path.resolve(data.filePath);
  const safePath = config.getWorkspaceContext().isPathWithinWorkspace(filePath);
  // 【補足】レンダリングは同期処理（Ink の Static 領域に入る行は同期的に描画する必要があるため）で、
  // 結果は useMemo でメモ化し、幅・高さ・ファイルが変わったときだけ再計算する。
  // useMemo<T> の <T> はジェネリクスで戻り値の型を明示している。
  // 注意: フックの呼び出し順を固定するため、safePath が false でも useMemo 自体は呼び、中で null を返す。
  const result = React.useMemo<TerminalImageRenderResult | null>(
    () =>
      safePath
        ? renderTerminalImage({
            display: {
              type: 'terminal_image',
              filePath,
              mimeType: data.mimeType,
            },
            contentWidth,
            availableTerminalHeight,
          })
        : null,
    [availableTerminalHeight, contentWidth, data.mimeType, filePath, safePath],
  );

  if (!safePath) {
    return (
      <Text color={theme.status.error}>
        Refusing to display an image outside the current workspace.
      </Text>
    );
  }
  if (!result) return null;
  // 【補足】表示不可の理由メッセージ。ファイル名や理由文字列に制御文字（端末エスケープシーケンス）が
  // 含まれていても端末を操作されないよう、sanitize* で無害化してから表示する。
  const unavailableText =
    result.kind === 'unavailable'
      ? `${sanitizeMultilineForDisplay(path.basename(filePath))}: ${sanitizeTerminalText(result.reason)}`
      : '';

  return (
    <RenderedTerminalImage
      result={result}
      unavailableText={unavailableText}
      contentWidth={contentWidth}
      availableTerminalHeight={availableTerminalHeight}
    />
  );
};

const InlineTerminalImage: React.FC<InlineTerminalImageProps> = ({
  image,
  contentWidth,
  availableTerminalHeight,
}) => {
  // 【補足】インライン画像（base64 データ）を表示用に準備する。スクリーンリーダー利用時は画像描画を
  // 無効化（disabled）し、代替テキスト（fallbackText）だけを表示する。
  // prepared.result が無い場合（無効化・デコード不可など）は代替テキストのみを返す。
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const prepared = React.useMemo(
    () =>
      prepareInlineTerminalImage({
        data: image.data,
        mimeType: image.mimeType,
        contentWidth,
        availableTerminalHeight,
        disabled: isScreenReaderEnabled,
      }),
    [
      availableTerminalHeight,
      contentWidth,
      image.data,
      image.mimeType,
      isScreenReaderEnabled,
    ],
  );

  if (!prepared.result) {
    return <Text color={theme.text.secondary}>{prepared.fallbackText}</Text>;
  }
  return (
    <RenderedTerminalImage
      result={prepared.result}
      unavailableText={
        prepared.result.kind === 'unavailable'
          ? `${prepared.fallbackText}: ${sanitizeTerminalText(prepared.result.reason)}`
          : prepared.fallbackText
      }
      contentWidth={contentWidth}
      availableTerminalHeight={availableTerminalHeight}
    />
  );
};

// 【補足】公開コンポーネント。処理の流れ:
// 1. Config を props（ファイル画像の場合）または ConfigContext から取得する。
// 2. シェル実行サンドボックス（tool sandbox）が有効なら画像プレビューを出さない
//    （画像描画には外部コマンド chafa の起動やファイル読み込みを伴うため【推測】）。
//    `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し。
// 3. props に 'image' があればインライン画像、無ければファイル画像として描画する。
export const TerminalImage: React.FC<TerminalImageProps> = (props) => {
  const contextConfig = React.useContext(ConfigContext);
  const config = 'config' in props ? props.config : contextConfig;
  if (config?.getShellExecutionSandbox?.()) {
    return (
      <Text color={theme.text.secondary}>
        Image preview unavailable in tool sandbox.
      </Text>
    );
  }
  return 'image' in props ? (
    <InlineTerminalImage {...props} />
  ) : (
    <FileTerminalImage {...props} />
  );
};
