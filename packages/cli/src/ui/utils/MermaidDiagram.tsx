/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigContext } from '../contexts/ConfigContext.js';
import React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { MaxSizedBox } from '../components/shared/MaxSizedBox.js';
import { renderMermaidVisual } from './mermaidVisualRenderer.js';
import {
  renderMermaidImageAsync,
  type MermaidImageRenderResult,
} from './mermaidImageRenderer.js';
import { useTerminalOutput } from '../contexts/TerminalOutputContext.js';

// 【補足】このファイルの役割: Markdown 内の ```mermaid コードブロックを端末上に図として表示する
// React コンポーネント。表示方法は次の優先順位で決まる:
//   1. 画像レンダリング（./mermaidImageRenderer.js。mermaid-cli 等で PNG を作る外部処理）に成功し、
//      Kitty 端末のグラフィックスプロトコル（Unicode プレースホルダー方式）が使える → 画像として表示
//   2. 画像レンダリングが ANSI 文字列（色付きテキストの図）を返した → それを表示
//   3. それ以外 → ./mermaidVisualRenderer.js が作るテキストの簡易図（フォールバック）
// 呼び出し元: ./MarkdownDisplay.tsx の RenderCodeBlock（描画モードが 'render' で、確定済みの場合）。
// 【補足】ストリーミング中（isPending）やシェルのサンドボックス実行中は画像レンダリングを行わない
// （外部プロセスを起動するため、と【推測】）。

// 【補足】props: source は Mermaid のソース、sourceCopyCommand は見出しに添える `/copy mermaid N`、
// contentWidth は使える幅、isPending はストリーミング中か、availableTerminalHeight は高さ上限。
interface MermaidDiagramProps {
  source: string;
  sourceCopyCommand?: string;
  contentWidth: number;
  isPending: boolean;
  availableTerminalHeight?: number;
}

const MERMAID_PADDING = 1;

// 【補足】非同期の画像レンダリング結果を、どの入力（key）に対する結果かと一緒に保持する。
// 入力が変わった後に古い結果を誤って表示しないため、表示時に key を照合する。
interface MermaidImageState {
  key: string;
  result: MermaidImageRenderResult;
}

// 【補足】catch した値（unknown 型。JS では Error 以外も throw できる）を表示用の文字列にする。
function getRenderErrorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MermaidDiagramInternal: React.FC<MermaidDiagramProps> = ({
  source,
  sourceCopyCommand,
  contentWidth,
  isPending,
  availableTerminalHeight,
}) => {
  // 【補足】writeRaw は Ink を経由せず端末に生のバイト列を書き込む関数（画像のエスケープシーケンス送信用）。
  const writeRaw = useTerminalOutput();
  const config = React.useContext(ConfigContext);
  const sandboxed = Boolean(config?.getShellExecutionSandbox?.());
  // 【補足】useRef は再描画をまたいで値を保持する入れ物（変更しても再描画は起きない）。
  // 同じ画像データを端末に二重送信しないよう、最後に送ったシーケンスを覚えておく。
  const preparedTerminalImageSequence = React.useRef<string | null>(null);
  const [imageState, setImageState] = React.useState<MermaidImageState | null>(
    null,
  );
  const innerWidth = Math.max(8, contentWidth - MERMAID_PADDING);
  // 【補足】キャッシュキー。ソース・幅・高さのどれかが変わると別の画像として再レンダリングする。
  // 区切りに \0（NUL 文字）を使い、ソース中の文字と衝突しないようにしている。
  const imageKey = `${source}\0${innerWidth}\0${
    availableTerminalHeight ?? 'auto'
  }`;
  const image =
    imageState?.key === imageKey && !isPending && !sandboxed
      ? imageState.result
      : null;
  // 【補足】テキスト版の図（フォールバック兼タイトル取得用）は同期的に作り、ソースと幅が変わったときだけ再計算する。
  const visual = React.useMemo(
    () => renderMermaidVisual(source, innerWidth),
    [source, innerWidth],
  );

  // 【補足】画像レンダリングを非同期で実行する副作用（effect）。
  // - 依存値が変わる・アンマウントされると、return したクリーンアップ関数が呼ばれ、cancelled フラグを
  //   立てて AbortController で実行中のレンダリングを中断する。これにより、古いリクエストの結果が後から
  //   届いても state を上書きしない（競合状態の防止）。
  // - 失敗時も 'unavailable' の結果として保存し、理由をテキスト図の下に表示する。
  React.useEffect(() => {
    if (isPending || sandboxed) {
      setImageState(null);
      return;
    }

    let cancelled = false;
    const abortController = new AbortController();
    void renderMermaidImageAsync({
      source,
      contentWidth: innerWidth,
      availableTerminalHeight,
      signal: abortController.signal,
    }).then(
      (result) => {
        if (!cancelled) {
          setImageState({ key: imageKey, result });
        }
      },
      (error: unknown) => {
        if (!cancelled) {
          setImageState({
            key: imageKey,
            result: {
              kind: 'unavailable',
              reason: getRenderErrorReason(error),
            },
          });
        }
      },
    );

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [
    availableTerminalHeight,
    imageKey,
    innerWidth,
    isPending,
    source,
    sandboxed,
  ]);

  // 【補足】Kitty グラフィックスプロトコルの Unicode プレースホルダー方式:
  // 画像データ本体（sequence）はエスケープシーケンスとして端末に 1 回だけ送り、画面上には特殊な
  // プレースホルダー文字（色で画像 ID を表す）を通常のテキストとして並べる。端末はその文字の位置に
  // 画像を描く。こうすると Ink の通常のテキスト描画・レイアウトのまま画像を表示できる。
  // iTerm2 方式や、プレースホルダーの無い Kitty の結果はここでは使わず、テキスト図にフォールバックする。
  const kittySequence =
    image?.kind === 'terminal-image' &&
    image.protocol === 'kitty' &&
    image.placeholder
      ? image.sequence
      : null;

  // 【補足】入力（imageKey）が変わったら「送信済み」の記録をリセットする。
  React.useEffect(() => {
    preparedTerminalImageSequence.current = null;
  }, [imageKey]);

  // 【補足】未送信の画像シーケンスがあれば端末に書き込む。process.nextTick で現在の処理（Ink の描画）が
  // 終わった直後に送り、Ink の出力と混ざらないようにしている【推測】。
  React.useEffect(() => {
    if (
      !kittySequence ||
      preparedTerminalImageSequence.current === kittySequence
    ) {
      return;
    }
    preparedTerminalImageSequence.current = kittySequence;
    process.nextTick(() => writeRaw(kittySequence));
  }, [kittySequence, writeRaw]);

  const titleWithSourceHint = (title: string) =>
    sourceCopyCommand ? `${title} · source: ${sourceCopyCommand}` : title;

  // 【補足】以下 3 通りの描画: (1) Kitty 画像（プレースホルダー文字の行を並べる）、(2) ANSI の図、
  // (3) テキストの簡易図（警告や画像化できなかった理由も併せて表示）。いずれも MaxSizedBox で
  // 高さ・幅を制限し、はみ出した分は下側を省略する（overflowDirection="bottom"）。
  // `image.placeholder!` の `!` は、if 条件で存在を確認済みだがコールバック内では型の絞り込みが
  // 引き継がれないため、非 null を明示している。
  if (
    image?.kind === 'terminal-image' &&
    image.protocol === 'kitty' &&
    image.placeholder
  ) {
    return (
      <Box
        paddingLeft={MERMAID_PADDING}
        flexDirection="column"
        width={contentWidth}
        flexShrink={0}
      >
        <Text bold color={theme.text.accent}>
          {titleWithSourceHint(visual.title)}
        </Text>
        <MaxSizedBox
          maxHeight={availableTerminalHeight}
          maxWidth={innerWidth}
          overflowDirection="bottom"
        >
          {image.placeholder.lines.map((line, index) => (
            <Box key={index}>
              <Text color={image.placeholder!.color} wrap="truncate-end">
                {line}
              </Text>
            </Box>
          ))}
        </MaxSizedBox>
      </Box>
    );
  }

  if (image?.kind === 'ansi') {
    return (
      <Box
        paddingLeft={MERMAID_PADDING}
        flexDirection="column"
        width={contentWidth}
        flexShrink={0}
      >
        <Text bold color={theme.text.accent}>
          {titleWithSourceHint(visual.title)}
        </Text>
        <MaxSizedBox
          maxHeight={availableTerminalHeight}
          maxWidth={innerWidth}
          overflowDirection="bottom"
        >
          {image.lines.map((line, index) => (
            <Box key={index}>
              <Text>{line || ' '}</Text>
            </Box>
          ))}
        </MaxSizedBox>
      </Box>
    );
  }

  return (
    <Box
      paddingLeft={MERMAID_PADDING}
      flexDirection="column"
      width={contentWidth}
      flexShrink={0}
    >
      <Text bold color={theme.text.accent}>
        {titleWithSourceHint(visual.title)}
      </Text>
      <MaxSizedBox
        maxHeight={availableTerminalHeight}
        maxWidth={innerWidth}
        overflowDirection="bottom"
      >
        {visual.lines.map((line, index) => (
          <Box key={index}>
            <Text color={theme.text.primary}>{line || ' '}</Text>
          </Box>
        ))}
      </MaxSizedBox>
      {visual.warning && (
        <Text color={theme.text.secondary} wrap="wrap">
          {visual.warning}
        </Text>
      )}
      {!isPending &&
        image?.kind === 'unavailable' &&
        image.showReason !== false && (
          <Text color={theme.text.secondary} wrap="wrap">
            Image rendering unavailable: {image.reason}
          </Text>
        )}
    </Box>
  );
};

// 【補足】props が変わらない限り再描画しないよう memo 化して公開する。
export const MermaidDiagram = React.memo(MermaidDiagramInternal);
