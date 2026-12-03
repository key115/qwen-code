/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI compaction notice reproduces the ink
 * CompressionMessage texts exactly: pending spinner text, compressed token
 * counts, the two inflated-token branches around the 50k boundary, the
 * token-counting error, NOOP, and the pending/settled color + marker view.
 *
 * 日本語
 * OpenTUI 版の「会話履歴の圧縮（compaction）通知」が、ink 版 UI の CompressionMessage と
 * まったく同じ文言を出すことを検証する。対象: 圧縮中のスピナー文言、圧縮前後のトークン数、
 * 5 万トークン境界を挟んだ「圧縮後にトークンが増えた」2 分岐、トークン計数エラー、NOOP（何もしない）、
 * および圧縮中/完了後の色とマーカーの表示モデル。
 */

// 【補足】このファイルの役割: session-compaction.tsx の純粋関数 compactionText()（表示文言）と
// compactionView()（色・マーカー等の表示モデル）を単体テストする。
// 圧縮処理そのもの（core の ChatCompressionService 等）が返す CompressionStatus ごとに、
// 利用者に見える文言が ink 版（packages/cli/src/ui/components/messages/CompressionMessage.tsx）と
// 一致すること＝「パリティ（parity: 同等性）」を固定するのが目的。文言が片方だけ変わると
// 2 つの UI でユーザー体験がずれるため、ここで回帰を検出する。

import { describe, it, expect, vi } from 'vitest';

// 【補足】@opentui/core はネイティブ描画ライブラリで、テスト環境で読み込むと端末/ネイティブ依存が
// 動いてしまう。theme.js などが import 時に参照する SyntaxStyle / MouseButton だけを
// ダミーに差し替え、純粋関数のテストに集中できるようにしている。
// vi.mock は vitest が import より先に実行するよう巻き上げ（hoist）る。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import { CompressionStatus } from '@qwen-code/qwen-code-core';
import { compactionText, compactionView } from './session-compaction.js';
import { C } from './theme.js';
import type { CompactionViewProps } from './session-compaction.js';

// 【補足】テスト用の props を作るヘルパー。既定値は「圧縮成功（1000 → 200 トークン）」。
// Partial<T> は T の全プロパティを省略可能にした型で、各テストは変えたい項目だけ上書きする
// （スプレッド構文 `...overrides` で後勝ちマージ）。Java のビルダーで一部だけ set するイメージ。
function props(
  overrides: Partial<CompactionViewProps> = {},
): CompactionViewProps {
  return {
    isPending: false,
    originalTokenCount: 1000,
    newTokenCount: 200,
    compressionStatus: CompressionStatus.COMPRESSED,
    ...overrides,
  };
}

// 【補足】文言テスト群。CompressionStatus の各値（成功・各種失敗・NOOP・null）について、
// compactionText() が ink 版と同じ英語メッセージを返すことを 1 件ずつ確認する。
describe('session-compaction texts (CompressionMessage parity)', () => {
  // 【補足】isPending=true のときはステータスに関係なく「圧縮中」の文言が優先される。
  it('shows the pending text while compressing', () => {
    expect(compactionText(props({ isPending: true }))).toBe(
      'Compressing chat history',
    );
  });

  it('reports the compressed token counts', () => {
    expect(
      compactionText(props({ originalTokenCount: 12000, newTokenCount: 3000 })),
    ).toBe('Chat history compressed from 12000 to 3000 tokens.');
  });

  // 【補足】トークン数が null（未計測）でも "null" と表示せず 0 として扱うことを確認。
  it('defaults missing token counts to zero', () => {
    expect(
      compactionText(props({ originalTokenCount: null, newTokenCount: null })),
    ).toBe('Chat history compressed from 0 to 0 tokens.');
  });

  // 【補足】「圧縮したらかえってトークンが増えた（INFLATED）」場合は元の履歴サイズで文言が分かれる。
  // 50000 未満（境界値 49999）→ 履歴が小さいので圧縮の効果が無かっただけ、という穏当な文言。
  // 次のテストは 50000 ちょうど → 大きな履歴でも縮まないのは圧縮プロンプトの問題かもしれない、という警告文言。
  // 境界の両側（49999 / 50000）を押さえることで、比較演算子（< と <=）の取り違えを検出できる。
  it('reports "not beneficial" for small inflated histories', () => {
    expect(
      compactionText(
        props({
          originalTokenCount: 49999,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        }),
      ),
    ).toBe('Compression was not beneficial for this history size.');
  });

  it('reports the prompt issue for large inflated histories', () => {
    expect(
      compactionText(
        props({
          originalTokenCount: 50000,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        }),
      ),
    ).toBe(
      'Chat history compression did not reduce size. This may indicate issues with the compression prompt.',
    );
  });

  it('reports the token counting error', () => {
    expect(
      compactionText(
        props({
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
        }),
      ),
    ).toBe('Could not compress chat history due to a token counting error.');
  });

  it('reports NOOP', () => {
    expect(
      compactionText(props({ compressionStatus: CompressionStatus.NOOP })),
    ).toBe('Nothing to compress.');
  });

  it('reports the empty summary failure', () => {
    expect(
      compactionText(
        props({
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        }),
      ),
    ).toBe(
      'Could not compress chat history because the compression summary was empty.',
    );
  });

  it('reports the truncated output failure', () => {
    expect(
      compactionText(
        props({
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        }),
      ),
    ).toBe(
      'Could not compress chat history because the compression summary was truncated.',
    );
  });

  it('reports the API error failure', () => {
    expect(
      compactionText(
        props({
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        }),
      ),
    ).toBe('Could not compress chat history due to an API error.');
  });

  // 【補足】#9455 は対応した GitHub Issue 番号。圧縮対象の履歴自体がモデルのコンテキストウィンドウに
  // 収まらず、要約リクエストを送れなかったケースの文言。
  it('reports the input-too-large failure (#9455)', () => {
    expect(
      compactionText(
        props({
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
        }),
      ),
    ).toBe(
      'Could not compress chat history because it is too large for the context window.',
    );
  });

  // 【補足】ステータス未確定（null）かつ非 pending のときは何も表示しない（空文字）。
  it('returns an empty text for null', () => {
    expect(compactionText(props({ compressionStatus: null }))).toBe('');
  });
});

// 【補足】表示モデル（view model）テスト群。compactionView() は描画コンポーネントに渡す
// pending フラグ・色（theme.ts の C）・マーカー種別・アイコン文字・文言をまとめて返す。
// 圧縮中はアクセント色＋スピナー、完了後は緑＋ダイヤモンド記号に切り替わることを確認する。
describe('session-compaction view model', () => {
  it('uses the accent color and spinner state while pending', () => {
    const view = compactionView(props({ isPending: true }));
    expect(view.pending).toBe(true);
    expect(view.color).toBe(C.accent);
  });

  it('switches to the success color and diamond marker once settled', () => {
    const view = compactionView(props());
    expect(view.pending).toBe(false);
    expect(view.color).toBe(C.green);
    expect(view.marker).toBe('diamond');
    expect(view.iconGlyph.length).toBeGreaterThan(0);
    expect(view.text).toContain('compressed');
  });
});
