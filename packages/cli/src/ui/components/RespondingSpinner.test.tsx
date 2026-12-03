/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { Spinner } from './RespondingSpinner.js';

// 【補足】このファイルの役割: 応答待ち中に表示するスピナー（RespondingSpinner.tsx の Spinner）のテスト。
// Spinner は環境変数 TMUX があると tmux 用の低頻度・固定幅表示（". " / ".."）に切り替わる。
// vi.stubEnv で process.env を一時的に書き換え、afterEach の vi.unstubAllEnvs で元に戻す
// （他テストに環境変数の変更が漏れないようにするため）。
describe('<Spinner />', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】tmux 内ではドット表示になることを検証（通常のスピナー文字ではない）。
  it('uses a low-frequency fixed-width indicator inside tmux', () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,12345,0');

    const { lastFrame } = render(<Spinner />);

    expect(lastFrame()).toContain('.');
  });

  // Regression: Footer.tsx renders <Spinner /> inside a <Text> wrapper
  // ('<Text>...<Spinner /> {msg}</Text>'). Ink forbids <Box> from being
  // nested inside <Text>, so the tmux branch must return a <Text>, not a
  // <Box>-wrapped one — otherwise the CLI throws on startup inside tmux.
  //
  // 日本語
  // 回帰テスト: Footer.tsx は <Spinner /> を <Text> の中に入れて描画している
  // （'<Text>...<Spinner /> {msg}</Text>'）。Ink では <Text> の中に <Box> を入れることが禁止されているため、
  // tmux 用の分岐は <Box> で包んだものではなく <Text> を返さなければならない。
  // そうしないと tmux 内で CLI が起動時に例外を投げてしまう。
  it('renders without throwing when nested inside a <Text> (Footer context)', () => {
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,12345,0');

    expect(() =>
      render(
        <Text>
          <Spinner /> startup message
        </Text>,
      ),
    ).not.toThrow();
  });
});
