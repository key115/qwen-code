/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { LoadingIndicator } from './LoadingIndicator.js';
import { StreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import { vi } from 'vitest';
import * as useTerminalSize from '../hooks/useTerminalSize.js';

// 【補足】このファイルの役割: LoadingIndicator.tsx（LLM の応答待ち・生成中に
// 入力欄の上に出る「スピナー + フレーズ + (経過時間 · ↓ トークン数 · esc to cancel)」
// の行）のテスト。検証の柱は次の 4 つ。
//   1. StreamingState（Idle / Responding / WaitingForConfirmation）ごとの表示有無
//   2. 経過時間の書式（17s, 1m, 2m 5s など）と esc ヒントの出し分け
//   3. 端末幅 80 桁を境にした横並び / 縦積みレイアウトの切り替え
//   4. トークン数（↓ 受信中 / ↑ 送信待ち）と t/s（毎秒トークン数）の計算
// LoadingIndicator は packages/cli/src/ui/components/Composer.tsx などから描画される。

// Mock RespondingSpinner
// 日本語: RespondingSpinner をモックに差し替える。
// 【補足】本物のスピナーはタイマーでアニメーションするためフレームが不安定になる。
// モックは Responding 中なら固定文字列「MockRespondingSpinner」、それ以外なら
// nonRespondingDisplay（確認待ち時の静止文字 '⠏' など）を出すだけにして、
// 「どの状態でどちらが出るか」を文字列で検証できるようにしている。
vi.mock('./RespondingSpinner.js', () => ({
  RespondingSpinner: ({
    nonRespondingDisplay,
  }: {
    nonRespondingDisplay?: string;
  }) => {
    const streamingState = React.useContext(StreamingContext)!;
    if (streamingState === StreamingState.Responding) {
      return <Text>MockRespondingSpinner</Text>;
    } else if (nonRespondingDisplay) {
      return <Text>{nonRespondingDisplay}</Text>;
    }
    return null;
  },
}));

vi.mock('../hooks/useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(),
}));

const useTerminalSizeMock = vi.mocked(useTerminalSize.useTerminalSize);

// 【補足】テスト用の描画ヘルパー。
// - width で端末幅を偽装する（useTerminalSize フックのモック戻り値を差し替え）。
// - LoadingIndicator は StreamingContext（React Context = 親から子孫へ値を暗黙に渡す仕組み）
//   から現在の状態を読むため、Provider で包んで状態を注入する。
// 既定の幅 120 は「広い端末」（横 1 行レイアウト）を意味する。
const renderWithContext = (
  ui: React.ReactElement,
  streamingStateValue: StreamingState,
  width = 120,
) => {
  useTerminalSizeMock.mockReturnValue({ columns: width, rows: 24 });
  const contextValue: StreamingState = streamingStateValue;
  return render(
    <StreamingContext.Provider value={contextValue}>
      {ui}
    </StreamingContext.Provider>,
  );
};

describe('<LoadingIndicator />', () => {
  const defaultProps = {
    currentLoadingPhrase: 'Loading...',
    elapsedTime: 5,
  };

  // 【補足】Idle（何も処理していない）ときはインジケーター自体を出さない。
  // 出てしまうと入力待ちなのに「処理中」に見えてしまう。
  it('should not render when streamingState is Idle', () => {
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...defaultProps} />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toBe('');
  });

  it('should render spinner, phrase, and time when streamingState is Responding', () => {
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...defaultProps} />,
      StreamingState.Responding,
    );
    const output = lastFrame();
    expect(output).toContain('MockRespondingSpinner');
    expect(output).toContain('Loading...');
    expect(output).toContain('5s');
    expect(output).toContain('esc to cancel');
  });

  // 【補足】WaitingForConfirmation（ツール実行の許可をユーザーに求めている状態）では
  // モデルは動いていないので、静止スピナーとフレーズだけを出し、経過時間と
  // 「esc to cancel」は出さないことを確認する。
  it('should render spinner (static), phrase but no time/cancel when streamingState is WaitingForConfirmation', () => {
    const props = {
      currentLoadingPhrase: 'Confirm action',
      elapsedTime: 10,
    };
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...props} />,
      StreamingState.WaitingForConfirmation,
    );
    const output = lastFrame();
    expect(output).toContain('⠏'); // Static char for WaitingForConfirmation （確認待ち用の静止文字）
    expect(output).toContain('Confirm action');
    expect(output).not.toContain('(esc to cancel)');
    expect(output).not.toContain('10s');
  });

  // 【補足】showCancelHint={false} は「今は esc で中断できない」場面用。
  // 中断できないのにヒントを出すとユーザーを誤解させるので、ヒントだけ消え、
  // スピナーと経過時間は残ることを確認する。
  it('keeps the spinner and timer without the hint when cancellation is blocked', () => {
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...defaultProps} showCancelHint={false} />,
      StreamingState.Responding,
    );
    expect(lastFrame()).toContain('Loading...');
    expect(lastFrame()).toContain('(5s)');
    expect(lastFrame()).not.toContain('esc to cancel');
  });

  it('should display the currentLoadingPhrase correctly', () => {
    const props = {
      currentLoadingPhrase: 'Processing data...',
      elapsedTime: 3,
    };
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...props} />,
      StreamingState.Responding,
    );
    expect(lastFrame()).toContain('Processing data...');
  });

  // 【補足】1 分未満の経過時間は小数を切り捨てた整数秒で表示する（17.5 → 17s）。
  // 四捨五入だと表示が 1 秒先走るため Math.floor 相当の動作を固定している。
  it('should display whole elapsed seconds below one minute', () => {
    const half = renderWithContext(
      <LoadingIndicator currentLoadingPhrase="Working..." elapsedTime={17.5} />,
      StreamingState.Responding,
    );
    expect(half.lastFrame()).toContain('(17s · esc to cancel)');

    const whole = renderWithContext(
      <LoadingIndicator currentLoadingPhrase="Working..." elapsedTime={18} />,
      StreamingState.Responding,
    );
    expect(whole.lastFrame()).toContain('(18s · esc to cancel)');

    // Timer start / reset publishes exactly 0.
    // 日本語: タイマー開始・リセット直後はちょうど 0 が渡される（その場合も 0s と表示する）。
    const zero = renderWithContext(
      <LoadingIndicator currentLoadingPhrase="Working..." elapsedTime={0} />,
      StreamingState.Responding,
    );
    expect(zero.lastFrame()).toContain('(0s · esc to cancel)');
  });

  // 【補足】60 秒以上は分単位の人が読みやすい形式（1m, 2m 5s）になることを確認する。
  it('should display the elapsedTime correctly when Responding', () => {
    const props = {
      currentLoadingPhrase: 'Working...',
      elapsedTime: 60,
    };
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...props} />,
      StreamingState.Responding,
    );
    expect(lastFrame()).toContain('(1m · esc to cancel)');
  });

  it('should display the elapsedTime correctly in human-readable format', () => {
    const props = {
      currentLoadingPhrase: 'Working...',
      elapsedTime: 125,
    };
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...props} />,
      StreamingState.Responding,
    );
    expect(lastFrame()).toContain('(2m 5s · esc to cancel)');
  });

  // 【補足】rightContent は行の右側に置く任意の追加表示（呼び出し側が渡す React 要素）。
  it('should render rightContent when provided', () => {
    const rightContent = <Text>Extra Info</Text>;
    const { lastFrame } = renderWithContext(
      <LoadingIndicator {...defaultProps} rightContent={rightContent} />,
      StreamingState.Responding,
    );
    expect(lastFrame()).toContain('Extra Info');
  });

  // 【補足】同じコンポーネントのまま状態だけを Idle → Responding → 確認待ち → Idle と
  // 切り替え（rerender）、表示が前の状態を引きずらずに追従することを確認する。
  // 実際の CLI でも 1 つのインジケーターが状態変化に合わせて再描画されるため。
  it('should transition correctly between states using rerender', () => {
    const { lastFrame, rerender } = renderWithContext(
      <LoadingIndicator {...defaultProps} />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toBe(''); // Initial: Idle （最初は Idle の状態）

    // Transition to Responding
    // 日本語: Responding（応答生成中）へ遷移
    rerender(
      <StreamingContext.Provider value={StreamingState.Responding}>
        <LoadingIndicator
          currentLoadingPhrase="Now Responding"
          elapsedTime={2}
        />
      </StreamingContext.Provider>,
    );
    let output = lastFrame();
    expect(output).toContain('MockRespondingSpinner');
    expect(output).toContain('Now Responding');
    expect(output).toContain('(2s · esc to cancel)');

    // Transition to WaitingForConfirmation
    // 日本語: WaitingForConfirmation（ユーザーの確認待ち）へ遷移
    rerender(
      <StreamingContext.Provider value={StreamingState.WaitingForConfirmation}>
        <LoadingIndicator
          currentLoadingPhrase="Please Confirm"
          elapsedTime={15}
        />
      </StreamingContext.Provider>,
    );
    output = lastFrame();
    expect(output).toContain('⠏');
    expect(output).toContain('Please Confirm');
    expect(output).not.toContain('(esc to cancel)');
    expect(output).not.toContain('15s');

    // Transition back to Idle
    // 日本語: Idle に戻す（表示が消えること）
    rerender(
      <StreamingContext.Provider value={StreamingState.Idle}>
        <LoadingIndicator {...defaultProps} />
      </StreamingContext.Provider>,
    );
    expect(lastFrame()).toBe('');
  });

  // 【補足】長いフレーズは折り返さず切り詰める（…）ことを、スナップショット
  // （__snapshots__ に保存された期待出力との比較）で確認する。折り返すと
  // インジケーターの行数が増えて入力欄が上下にガタつくため。
  it('should truncate long primary text instead of wrapping', () => {
    const { lastFrame } = renderWithContext(
      <LoadingIndicator
        {...defaultProps}
        currentLoadingPhrase={
          'This is an extremely long loading phrase that should be truncated in the UI to keep the primary line concise.'
        }
      />,
      StreamingState.Responding,
      80,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】端末幅によるレイアウト切り替えのテスト群。isNarrowWidth()
  // （packages/cli/src/ui/utils/isNarrowWidth.ts）で 80 桁未満を「狭い」と判定し、
  // 狭いときは要素を縦に積む。境界値 80 / 79 を両方確認している。
  describe('responsive layout', () => {
    it('should render on a single line on a wide terminal', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          {...defaultProps}
          rightContent={<Text>Right</Text>}
        />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      // Check for single line output
      //
      // 日本語
      // 出力が1行に収まることを確かめる。
      expect(output?.includes('\n')).toBe(false);
      expect(output).toContain('Loading...');
      expect(output).toContain('(5s · esc to cancel)');
      expect(output).toContain('Right');
    });

    it('should render on multiple lines on a narrow terminal', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          {...defaultProps}
          rightContent={<Text>Right</Text>}
        />,
        StreamingState.Responding,
        79,
      );
      const output = lastFrame();
      const lines = output?.split('\n');
      // Expecting 3 lines:
      // 1. Spinner + Primary Text
      // 2. Cancel + Timer
      // 3. Right Content
      //
      // 日本語
      // 3 行になることを期待する:
      // 1. スピナー + メインのフレーズ
      // 2. 中断ヒント + 経過時間
      // 3. 右側コンテンツ（rightContent）
      expect(lines).toHaveLength(3);
      if (lines) {
        expect(lines[0]).toContain('Loading...');
        expect(lines[0]).not.toContain('5s');
        expect(lines[1]).toContain('5s');
        expect(lines[2]).toContain('Right');
      }
    });

    it('should use wide layout at 80 columns', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} />,
        StreamingState.Responding,
        80,
      );
      expect(lastFrame()?.includes('\n')).toBe(false);
    });

    it('should use narrow layout at 79 columns', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} />,
        StreamingState.Responding,
        79,
      );
      expect(lastFrame()?.includes('\n')).toBe(true);
    });

    // 【補足】フレーズが無い場合は狭い端末でも縦積みにする必要がない
    // （実装の stackCancelAndTimer = isNarrow && primaryText あり）ので 1 行のまま。
    it('keeps spinner and timer on a single line on a narrow terminal when no phrase is shown', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator elapsedTime={5} />,
        StreamingState.Responding,
        79,
      );
      const output = lastFrame();
      expect(output?.includes('\n')).toBe(false);
      expect(output).toContain('(5s · esc to cancel)');
    });
  });

  // 【補足】トークン数表示のテスト群。
  // - candidatesTokens: API から報告された出力トークン数
  // - streamingCharsRef: ストリーミング中に受信した文字数（ref で受け取り、文字数 / 4 で
  //   トークン数を推定して上乗せする）
  // - 矢印: isReceivingContent が true なら ↓（受信中）、false なら ↑（送信してモデル応答待ち）
  // - t/s（毎秒トークン数）は showResponseTokensPerSecond 指定時のみ表示
  // - 狭い端末（80 桁未満）ではトークン表示自体を省く
  describe('token display', () => {
    it('should display output tokens inline with arrow notation', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} candidatesTokens={847} />,
        StreamingState.Responding,
      );
      const output = lastFrame();
      expect(output).toContain('↓ 847 tokens');
      expect(output).not.toContain('↑');
      expect(output).toContain('5s');
      expect(output).toContain('esc to cancel');
    });

    it('should not display tokens when output tokens is 0', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} candidatesTokens={0} />,
        StreamingState.Responding,
      );
      const output = lastFrame();
      expect(output).not.toContain('↓');
      expect(output).not.toContain('tokens');
    });

    it('should not display tokens when props are undefined', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} />,
        StreamingState.Responding,
      );
      const output = lastFrame();
      expect(output).not.toContain('↓');
      expect(output).not.toContain('tokens');
    });

    it('should hide tokens in narrow terminal', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} candidatesTokens={500} />,
        StreamingState.Responding,
        79,
      );
      const output = lastFrame();
      expect(output).not.toContain('↓');
      expect(output).not.toContain('tokens');
      expect(output).toContain('esc to cancel');
    });

    it('should show tokens in wide terminal with inline format', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} candidatesTokens={5400} />,
        StreamingState.Responding,
        80,
      );
      const output = lastFrame();
      expect(output).toContain('↓ 5.4k tokens');
    });

    it('should format tokens inline with time and cancel', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} candidatesTokens={5400} />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      expect(output).toContain('(5s · ↓ 5.4k tokens · esc to cancel)');
    });

    it('should not show response tokens/sec by default', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} candidatesTokens={500} />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      expect(output).toContain('↓ 500 tokens');
      expect(output).not.toContain('t/s');
    });

    // 【補足】500 トークン / 経過 5 秒 = 100 t/s となることを確認する。
    it('should show response tokens/sec when enabled', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          {...defaultProps}
          candidatesTokens={500}
          showResponseTokensPerSecond
        />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      expect(output).toContain('↓ 500 tokens');
      expect(output).toContain('100 t/s');
    });

    // 【補足】t/s はタイマーリセット後に増えた分だけで計算することを確認する。具体例:
    //   1. 表示トークン数 = candidatesTokens 550 + 受信文字 400 / 4 = 100 → 650
    //   2. タイマー開始時点 = taskStartTokens 500 + taskStartStreamingChars 200 / 4 = 50 → 550
    //   3. 今回のタスクで増えた分 = 650 - 550 = 100 → 100 / 5 秒 = 20 t/s
    // 差し引かないと 650 / 5 = 130 t/s と過大表示になるため、130 が出ないことも確認する。
    it('should calculate response tokens/sec from tokens produced after the timer reset', () => {
      const streamingCharsRef = { current: 400 };
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          {...defaultProps}
          candidatesTokens={550}
          taskStartTokens={500}
          taskStartStreamingChars={200}
          streamingCharsRef={streamingCharsRef}
          isStreaming
          showResponseTokensPerSecond
        />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      expect(output).toContain('↓ 650 tokens');
      expect(output).toContain('20 t/s');
      expect(output).not.toContain('130 t/s');
    });

    // 【補足】ツール出力などタイマー開始前から計上済みのトークン（taskStartTokens 8000）は
    // t/s に含めない。表示は 8000 + 400 / 4 = 8100（8.1k）だが、t/s は増分 100 / 5 秒 = 20。
    // 含めてしまうと 8100 / 5 = 1620 t/s という非現実的な値になる。
    it('should not count excluded tool tokens toward response tokens/sec', () => {
      const streamingCharsRef = { current: 400 };
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          {...defaultProps}
          candidatesTokens={8000}
          taskStartTokens={8000}
          streamingCharsRef={streamingCharsRef}
          isStreaming
          showResponseTokensPerSecond
        />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      expect(output).toContain('↓ 8.1k tokens');
      expect(output).toContain('20 t/s');
      expect(output).not.toContain('1620 t/s');
    });

    // 【補足】10 未満の t/s は小数 1 桁で表示する（25 / 8 秒 = 3.125 → 3.1）。
    // 10 以上は整数に丸める（formatTokensPerSecond の仕様）。
    it('should format sub-10 response tokens/sec with one decimal place', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          currentLoadingPhrase="Working..."
          elapsedTime={8}
          candidatesTokens={25}
          showResponseTokensPerSecond
        />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      expect(output).toContain('3.1 t/s');
    });

    // 【補足】まだ応答本文が届いていない（↑ 送信待ち）段階では、生成速度が
    // 意味を持たないので t/s を出さない。
    it('should not show response tokens/sec before content arrives', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          {...defaultProps}
          candidatesTokens={500}
          showResponseTokensPerSecond
          isReceivingContent={false}
        />,
        StreamingState.Responding,
        120,
      );
      const output = lastFrame();
      expect(output).toContain('↑ 500 tokens');
      expect(output).not.toContain('t/s');
    });

    it('should show ↑ arrow when waiting for API response', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator
          {...defaultProps}
          candidatesTokens={500}
          isReceivingContent={false}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame();
      expect(output).toContain('↑ 500 tokens');
      expect(output).not.toContain('↓');
    });

    it('should show ↓ arrow when receiving content (default)', () => {
      const { lastFrame } = renderWithContext(
        <LoadingIndicator {...defaultProps} candidatesTokens={500} />,
        StreamingState.Responding,
      );
      const output = lastFrame();
      expect(output).toContain('↓ 500 tokens');
      expect(output).not.toContain('↑');
    });
  });
});
