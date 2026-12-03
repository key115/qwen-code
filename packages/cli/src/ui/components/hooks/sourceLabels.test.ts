/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HooksConfigSource, HookType } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割:
// フックの設定元（User / Project / System / Extensions / Session）を画面用の文字列に変換する
// ヘルパー（sourceLabels.ts）の単体テスト。
// - formatSourceLabel: 短いラベル（'User' 等）。マッチャー一覧の [User] 表示用
// - formatSourceLabels: グループ内の設定元を重複排除・出現順で 'User, Project' のように連結
//   （HookEventMatcherListStep.tsx から呼ばれる）
// - getConfigSourceDisplay: 長いラベル（'User Settings'、拡張なら 'Extensions (拡張名)' 等）
//   （HandlerListBody.tsx から呼ばれる）
// 未知の設定元は生の文字列をそのまま表示する（例外にしない）ことも確認する。

// 【補足】i18n はキーをそのまま返すモック。vi.mock は巻き上げられるので下の import にも効く。
vi.mock('../../../i18n/index.js', () => ({
  t: vi.fn((key: string) => key),
}));

import {
  formatSourceLabel,
  formatSourceLabels,
  getConfigSourceDisplay,
} from './sourceLabels.js';
import type { HookConfigDisplayInfo } from './types.js';

// 【補足】指定した設定元・表示名（拡張の場合は拡張名）を持つ command フック設定を作る。
function makeConfig(
  source: HooksConfigSource,
  sourceDisplay = '',
): HookConfigDisplayInfo {
  return {
    config: { type: HookType.Command, command: '/x.sh' },
    source,
    sourceDisplay,
    enabled: true,
  };
}

describe('sourceLabels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('formatSourceLabel', () => {
    it('returns short label for each known source', () => {
      expect(formatSourceLabel(HooksConfigSource.User)).toBe('User');
      expect(formatSourceLabel(HooksConfigSource.Project)).toBe('Project');
      expect(formatSourceLabel(HooksConfigSource.System)).toBe('System');
      expect(formatSourceLabel(HooksConfigSource.Extensions)).toBe('Extension');
      expect(formatSourceLabel(HooksConfigSource.Session)).toBe('Session');
    });

    it('falls back to the raw source string for unknown values', () => {
      expect(formatSourceLabel('mystery' as HooksConfigSource)).toBe('mystery');
    });
  });

  // 【補足】複数設定の設定元ラベルを連結するテスト群。同じ設定元は 1 回だけ、
  // 最初に現れた順で並べ、設定が無ければ空文字を返す。
  describe('formatSourceLabels', () => {
    it('returns a single label for a single-source group', () => {
      const configs = [
        makeConfig(HooksConfigSource.User),
        makeConfig(HooksConfigSource.User),
      ];
      expect(formatSourceLabels(configs)).toBe('User');
    });

    it('joins distinct labels with comma + space for multi-source groups', () => {
      const configs = [
        makeConfig(HooksConfigSource.User),
        makeConfig(HooksConfigSource.Project),
        makeConfig(HooksConfigSource.Extensions),
      ];
      expect(formatSourceLabels(configs)).toBe('User, Project, Extension');
    });

    it('preserves insertion order across distinct sources', () => {
      const configs = [
        makeConfig(HooksConfigSource.Project),
        makeConfig(HooksConfigSource.User),
      ];
      expect(formatSourceLabels(configs)).toBe('Project, User');
    });

    it('returns empty string when there are no configs', () => {
      expect(formatSourceLabels([])).toBe('');
    });
  });

  // 【補足】長いラベルのテスト群。Project は「Local Settings」、拡張は sourceDisplay に入った
  // 拡張名を括弧で添え、セッション由来は一時的であることを示す「Session (temporary)」になる。
  describe('getConfigSourceDisplay', () => {
    it('returns the translated long label for non-extension sources', () => {
      expect(getConfigSourceDisplay(makeConfig(HooksConfigSource.User))).toBe(
        'User Settings',
      );
      expect(
        getConfigSourceDisplay(makeConfig(HooksConfigSource.Project)),
      ).toBe('Local Settings');
      expect(getConfigSourceDisplay(makeConfig(HooksConfigSource.System))).toBe(
        'System Settings',
      );
    });

    it('appends the extension name for Extensions-source configs', () => {
      expect(
        getConfigSourceDisplay(
          makeConfig(HooksConfigSource.Extensions, 'my-ext'),
        ),
      ).toBe('Extensions (my-ext)');
    });

    it('uses the long "Session (temporary)" label for session-source configs', () => {
      expect(
        getConfigSourceDisplay(makeConfig(HooksConfigSource.Session)),
      ).toBe('Session (temporary)');
    });

    it('falls back to the raw source string for unknown sources', () => {
      const config = makeConfig('mystery' as HooksConfigSource);
      expect(getConfigSourceDisplay(config)).toBe('mystery');
    });
  });
});
