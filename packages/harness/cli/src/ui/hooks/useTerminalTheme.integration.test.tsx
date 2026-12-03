/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useTerminalTheme の結合テスト（integration test）。
// 単体テスト（useTerminalTheme.test.tsx）と違い、本物の Ink 描画・TerminalProvider・themeManager を使い、
// 端末が返す背景色の応答（OSC 11）を擬似的に stdin へ書き込んで、実際に画面の色が変わるかを確認する。
// 特に重要なのは「テーマが切り替わっても、表示中のコンポーネントがアンマウントされず、入力途中の文字列（state）が消えない」点。
// テーマ変更のたびに画面ツリーを作り直すと、ユーザーが打ちかけていた入力が失われてしまうため。
import { act, memo, useCallback, useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeConfig, type Config } from '@qwen-code/core';
import os from 'node:os';
import chalk from 'chalk';
import { render } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import {
  TerminalProvider,
  useTerminalContext,
} from '../contexts/TerminalContext.js';
import { theme } from '../semantic-colors.js';
import { themeManager } from '../themes/theme-manager.js';
import { useTerminalTheme } from './useTerminalTheme.js';
import { useThemeRevision } from './useThemeRevision.js';

// The shared test alias drops styles; color assertions need the real tokenizer.
// 共有のテスト用エイリアスでは装飾が落ちるため、色の検証には実際のトークナイザーが必要です。
vi.mock('@alcalzone/ansi-tokenize', async () => {
  const { createRequire } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const packageJson = createRequire(import.meta.url).resolve(
    '@alcalzone/ansi-tokenize/package.json',
  );
  return import(new URL('./build/index.js', pathToFileURL(packageJson)).href);
});

// 【補足】mounted / unmounted / painted は、マウント・アンマウント・描画の回数を数えるためのスパイ。
const originalChalkLevel = chalk.level;
const mounted = vi.fn();
const unmounted = vi.fn();
const painted = vi.fn();
// 【補足】memo で包んだ（props が変わらなければ再描画しない）パネル。入力された文字を draft という state に貯めて表示する。
// useThemeRevision() はテーマが変わったときだけ再描画させるフックで、memo の内側でも色を更新できるようにしている。
const StatefulPanel = memo(() => {
  useThemeRevision();
  const [draft, setDraft] = useState('');
  useInput((input) => setDraft((value) => value + input));
  useEffect(() => {
    mounted();
    return () => { unmounted(); };
  }, []);
  painted();
  return (
    <Box flexDirection="column">
      <Text color={theme.text.primary}>Thinking</Text>
      <Text color={theme.text.primary} backgroundColor={theme.background.message}>
        Draft: {draft}
      </Text>
    </Box>
  );
});

StatefulPanel.displayName = 'StatefulPanel';

// 【補足】テスト対象の useTerminalTheme を動かすコンポーネント。再描画要求には Ink の app.rerender() を渡す。
// 背景色を問い合わせる関数（queryTerminalBackground）を外の変数に取り出し、テストから任意のタイミングで呼べるようにする。
let queryBackground: () => Promise<void>;
function Follower({ config }: { config: Config }) {
  const app = useApp();
  const repaint = useCallback(() => app.rerender(), [app]);
  useTerminalTheme(config, repaint);
  queryBackground = useTerminalContext().queryTerminalBackground;
  return <StatefulPanel />;
}

describe('terminal theme rendering', () => {
  // 【補足】NO_COLOR を外し chalk.level = 3（24bit カラー）にして、色付きで描画されるようにする。
  beforeEach(() => {
    vi.stubEnv('NO_COLOR', undefined);
    chalk.level = 3;
    themeManager.resetForTesting();
    mounted.mockClear();
    unmounted.mockClear();
    painted.mockClear();
  });

  afterEach(() => {
    chalk.level = originalChalkLevel;
    vi.unstubAllEnvs();
    themeManager.resetForTesting();
  });

  // 【補足】手順:
  // 1. 暗い背景（#14161e）で起動し、'keep my draft' を入力 → 暗いテーマで描画されることを SVG スナップショットで確認。
  // 2. 白の応答を送る → 'Default Light' に切り替わり、文字色（fill）が変わり、入力文字列は残っている。
  // 3. 暗い応答を送る → 'Default' に戻る。この間 mount は 1 回だけで unmount されていない（作り直されていない）。
  // 4. 同じ色をもう一度送る → 描画回数が増えない（無駄な再描画をしない）。
  // report() 内の '\x1b]11;<rgb>\x07' が背景色応答（OSC 11）、'\x1b[?1;2c' は端末種別応答（DA1）で、問い合わせへの応答の終わりを示す合図として使われる【推測】。
  it('recolors a mounted memo subtree from OSC replies without losing input', async () => {
    const config = makeFakeConfig({ targetDir: os.tmpdir() });
    config.setTerminalBackground('#14161e');
    themeManager.setTerminalBackground('#14161e');
    const settings = createMockSettings({
      ui: { theme: 'auto', autoThemeSwitching: true, terminalBackgroundPollingInterval: 60 },
    });
    const view = await render(
      <SettingsContext.Provider value={settings}>
        <TerminalProvider><Follower config={config} /></TerminalProvider>
      </SettingsContext.Provider>,
      40,
      8,
    );
    const report = async (rgb: string) => {
      await act(async () => {
        const pending = queryBackground();
        view.stdin.write(`\x1b]11;${rgb}\x07\x1b[?1;2c`);
        await pending;
      });
      await view.waitUntilReady();
    };
    try {
      await act(async () => {
        // Finish Ink's startup capability batch before sending a color query.
        // 色を問い合わせる前に、Ink の起動時の機能問い合わせをひととおり完了させます。
        view.stdin.write('\x1b[?1;2c');
        view.stdin.write('keep my draft');
      });
      await view.waitUntilReady();
      expect(view.lastFrame()).toContain('Draft: keep my draft');
      await expect(view).toMatchSvgSnapshot({ name: 'osc-dark' });

      await report('rgb:ffff/ffff/ffff');
      expect(config.getTerminalBackground()).toBe('#ffffff');
      expect(themeManager.getThemeName()).toBe('Default Light');
      expect(view.generateSvg()).toMatch(/fill="#1a1917"[^>]*>Thinking/);
      expect(view.lastFrame()).toContain('Draft: keep my draft');
      await expect(view).toMatchSvgSnapshot({ name: 'osc-light' });

      await report('rgb:1414/1616/1e1e');
      expect(themeManager.getThemeName()).toBe('Default');
      expect(view.generateSvg()).toMatch(/fill="#eeeeeb"[^>]*>Thinking/);
      expect(view.lastFrame()).toContain('Draft: keep my draft');
      expect(mounted).toHaveBeenCalledOnce();
      expect(unmounted).not.toHaveBeenCalled();
      const paints = painted.mock.calls.length;
      await report('rgb:1414/1616/1e1e');
      expect(painted).toHaveBeenCalledTimes(paints);
    } finally {
      view.unmount();
    }
  });
});
