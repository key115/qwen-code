/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolElapsedTime（ツール実行中に経過時間を表示する小さなコンポーネント。
// messages/ToolGroupMessage.tsx や messages/CompactToolGroupDisplay.tsx から使われる）のテスト。
// 仕様: 実行中（Executing）以外は何も出さない。タイムアウト未設定なら 3 秒未満は表示せず、
// 以降は経過秒を表示。タイムアウト設定時は 0 秒から「(経過 · timeout N)」形式で表示する。
// vi.useFakeTimers()/setSystemTime() で時計を固定し、advanceTimersByTime() で時間を進めて検証する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { ToolCallStatus } from '../../types.js';
import { ToolElapsedTime } from './ToolElapsedTime.js';

describe('<ToolElapsedTime />', () => {
  const NOW = 1_700_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders nothing for non-executing status', () => {
    const { lastFrame } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Success}
        executionStartTime={NOW}
      />,
    );
    expect(lastFrame()).toBe('');
  });

  // 【補足】短時間で終わるツールでいちいち経過時間がちらつかないよう、最初の 3 秒は表示しない。
  it('stays quiet for the first 3s when no timeout is set', () => {
    const { lastFrame, rerender } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
      />,
    );
    expect(lastFrame()).toBe('');

    vi.advanceTimersByTime(2_000);
    rerender(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
      />,
    );
    expect(lastFrame()).toBe('');
  });

  it('shows elapsed seconds past the 3s threshold (no timeout)', () => {
    const { lastFrame, rerender } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
      />,
    );
    vi.advanceTimersByTime(5_000);
    rerender(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
      />,
    );
    expect(lastFrame()).toContain('5s');
  });

  // 【補足】タイムアウトがある場合は、残り時間の目安になるので最初から表示する。
  it('renders combined (elapsed · timeout N) from t=0 when timeout is set', () => {
    const { lastFrame } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
        timeoutMs={30_000}
      />,
    );
    expect(lastFrame()).toContain('(0s · timeout 30s)');
  });

  it('keeps fractional timeout precision', () => {
    const { lastFrame } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
        timeoutMs={5_500}
      />,
    );
    expect(lastFrame()).toContain('(0s · timeout 5.5s)');
  });

  it('advances elapsed inside the combined format', () => {
    const { lastFrame, rerender } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
        timeoutMs={30_000}
      />,
    );
    vi.advanceTimersByTime(7_000);
    rerender(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
        timeoutMs={30_000}
      />,
    );
    expect(lastFrame()).toContain('(7s · timeout 30s)');
  });

  it('formats combined output once elapsed crosses into the minute range', () => {
    const { lastFrame, rerender } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
        timeoutMs={5 * 60 * 1000}
      />,
    );
    vi.advanceTimersByTime(65_000);
    rerender(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
        timeoutMs={5 * 60 * 1000}
      />,
    );
    expect(lastFrame()).toContain('(1m 5s · timeout 5m)');
  });

  it('ignores non-positive timeouts (falls back to elapsed-only mode)', () => {
    const { lastFrame } = render(
      <ToolElapsedTime
        status={ToolCallStatus.Executing}
        executionStartTime={NOW}
        timeoutMs={0}
      />,
    );
    // With no effective timeout, sub-3s = quiet.
    // 有効なタイムアウトがないので、3 秒未満は何も表示しない。
    expect(lastFrame()).toBe('');
  });
});
