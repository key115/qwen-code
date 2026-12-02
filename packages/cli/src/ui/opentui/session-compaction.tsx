/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink compaction notice
 * (ui/components/messages/CompressionMessage.tsx): the /compress and
 * auto-compact history row — pending spinner text, final token counts, and
 * the failure-mode messages, with the diamond marker replacing the spinner
 * once the run settles.
 *
 * 日本語
 * ink の圧縮通知（ui/components/messages/CompressionMessage.tsx）と同等の OpenTUI 版。
 * /compress コマンドと自動圧縮（auto-compact）の履歴行を表す。実行中はスピナーと文言、
 * 完了後は最終的なトークン数、失敗時は失敗理由ごとのメッセージを表示し、処理が確定すると
 * スピナーがダイヤ（◆）マーカーに置き換わる。
 */

// 【補足】このファイルの役割: 会話履歴の圧縮（コンテキストウィンドウ節約のために過去の会話を要約で
// 置き換える処理）の進行状況・結果を 1 行で表示する部品。
//   - compactionText: 圧縮ステータス（core の CompressionStatus）→ 表示文言（i18n の t() で翻訳）
//   - compactionView: 文言に色やマーカーを加えた表示用データ（ビューモデル）を作る
//   - CompressionNotice: そのビューモデルを描画する React コンポーネント
// 先頭の `@jsxImportSource @opentui/react` は、このファイルの JSX を ink ではなく OpenTUI の
// React レンダラー用（<box>/<text> 要素）として変換させる指定。
// 【推測】現時点では本番コードからの import は見当たらず、テストから参照されている。
import { useEffect, useState } from 'react';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { t } from '../../i18n/index.js';
import { ICON, SPINNER_FRAMES, SPINNER_INTERVAL_MS } from '../constants.js';
import { C } from './theme.js';

// 【補足】表示に必要な入力。isPending=圧縮実行中か、original/newTokenCount=圧縮前後のトークン数
// （未確定なら null）、compressionStatus=結果の種別（成功・各種失敗・NOOP）。
export interface CompactionViewProps {
  isPending: boolean;
  originalTokenCount: number | null;
  newTokenCount: number | null;
  compressionStatus: CompressionStatus | null;
}

// 【補足】圧縮しても減らなかった場合、元のトークン数がこれ未満なら「履歴が小さいので圧縮の効果が
// なかった」という穏当な文言に、以上なら「圧縮プロンプトに問題があるかも」という警告文言にする。
const COMPRESSION_NOT_BENEFICIAL_TOKEN_LIMIT = 50000;

/** Parity of CompressionMessage.getCompressionText. （ink の CompressionMessage.getCompressionText と同じ文言を返す） */
export function compactionText(props: CompactionViewProps): string {
  const { isPending, originalTokenCount, newTokenCount, compressionStatus } =
    props;
  const originalTokens = originalTokenCount ?? 0;
  const newTokens = newTokenCount ?? 0;

  if (isPending) {
    return t('Compressing chat history');
  }

  switch (compressionStatus) {
    case CompressionStatus.COMPRESSED:
      return t(
        'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.',
        {
          originalTokens: String(originalTokens),
          newTokens: String(newTokens),
        },
      );
    case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
      if (originalTokens < COMPRESSION_NOT_BENEFICIAL_TOKEN_LIMIT) {
        return t('Compression was not beneficial for this history size.');
      }
      return t(
        'Chat history compression did not reduce size. This may indicate issues with the compression prompt.',
      );
    case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
      return t(
        'Could not compress chat history due to a token counting error.',
      );
    case CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY:
      return t(
        'Could not compress chat history because the compression summary was empty.',
      );
    case CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED:
      return t(
        'Could not compress chat history because the compression summary was truncated.',
      );
    case CompressionStatus.COMPRESSION_FAILED_API_ERROR:
      return t('Could not compress chat history due to an API error.');
    case CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE:
      return t(
        'Could not compress chat history because it is too large for the context window.',
      );
    case CompressionStatus.NOOP:
      return 'Nothing to compress.';
    default:
      return '';
  }
}

export interface CompactionView {
  text: string;
  pending: boolean;
  /** Parity colors: accent while pending, success once settled. （ink と同じ配色: 実行中はアクセント色、確定後は成功色） */
  color: string;
  markerColor: string;
  marker: 'diamond';
  iconGlyph: string;
}

export function compactionView(props: CompactionViewProps): CompactionView {
  return {
    text: compactionText(props),
    pending: props.isPending,
    color: props.isPending ? C.accent : C.green,
    markerColor: C.accent,
    marker: 'diamond',
    iconGlyph: ICON.DIAMOND,
  };
}

/** The compaction history row: spinner (pending) or diamond, then the text. （圧縮の履歴行: 実行中はスピナー、確定後はダイヤを表示し、その後に文言を並べる） */
export function CompressionNotice(props: { view: CompactionView }) {
  const { view } = props;
  const [frame, setFrame] = useState(0);

  // 【補足】実行中（pending）の間だけ setInterval でスピナーのコマ番号を進める。
  // useEffect の戻り値はクリーンアップ関数で、pending が false になる/アンマウント時にタイマーを止める
  // （止めないとタイマーが残り続けてリークする）。
  useEffect(() => {
    if (!view.pending) return;
    const handle = setInterval(
      () => setFrame((f) => (f + 1) % SPINNER_FRAMES.length),
      SPINNER_INTERVAL_MS,
    );
    return () => clearInterval(handle);
  }, [view.pending]);

  return (
    <box flexDirection="row">
      <box width={2} flexShrink={0}>
        {view.pending ? (
          <text fg={view.color}>{SPINNER_FRAMES[frame]}</text>
        ) : (
          <text fg={view.markerColor}>{view.iconGlyph}</text>
        )}
      </box>
      <text fg={view.color}>{view.text}</text>
    </box>
  );
}
