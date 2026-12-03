/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: compatibility.ts（ターミナル環境の互換性判定）の単体テスト。
// TUI（Ink による端末 UI）は色数や端末の種類によって表示が崩れることがあるため、起動時に環境を判定して警告を出す。
// 判定材料は OS 情報（os.platform / os.release）、環境変数（TERM, COLORTERM, TMUX, STY, TERMINAL_EMULATOR など）、
// process.stdout.getColorDepth()（端末の色深度）。
// getCompatibilityWarnings の結果は cli パッケージの utils/userStartupWarnings.ts で起動時警告として表示される。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import {
  isWindows10,
  isJetBrainsTerminal,
  isTmux,
  isGnuScreen,
  isLowColorTmux,
  isDumbTerminal,
  supports256Colors,
  supportsTrueColor,
  getCompatibilityWarnings,
  WarningPriority,
} from './compatibility.js';

// 【補足】node:os をモックし、platform / release の戻り値をテストごとに差し替える（default エクスポートの形に合わせている）。
vi.mock('node:os', () => ({
  default: {
    platform: vi.fn(),
    release: vi.fn(),
  },
}));

describe('compatibility', () => {
  // 【補足】getColorDepth はテスト内で直接上書きするので、元の関数を保存しておき afterEach で戻す。
  // vi.unstubAllEnvs() で vi.stubEnv による環境変数の差し替えも元に戻す。
  const originalGetColorDepth = process.stdout.getColorDepth;

  afterEach(() => {
    process.stdout.getColorDepth = originalGetColorDepth;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】Windows 11 も OS バージョンは 10.0 と報告されるため、ビルド番号 22000 以上かどうかで Windows 10 と区別する。
  // it.each<型> は表形式（テーブル駆動）テスト。$expected / $desc はテスト名に各行の値を埋め込む書式。
  describe('isWindows10', () => {
    it.each<{
      platform: NodeJS.Platform;
      release: string;
      expected: boolean;
      desc: string;
    }>([
      {
        platform: 'win32',
        release: '10.0.19041',
        expected: true,
        desc: 'Windows 10 (build < 22000)',
      },
      {
        platform: 'win32',
        release: '10.0.22000',
        expected: false,
        desc: 'Windows 11 (build >= 22000)',
      },
      {
        platform: 'darwin',
        release: '20.6.0',
        expected: false,
        desc: 'non-Windows platforms',
      },
    ])(
      'should return $expected for $desc',
      ({ platform, release, expected }) => {
        vi.mocked(os.platform).mockReturnValue(platform);
        vi.mocked(os.release).mockReturnValue(release);
        expect(isWindows10()).toBe(expected);
      },
    );
  });

  // 【補足】JetBrains 系 IDE 内蔵ターミナルの判定。TERMINAL_EMULATOR が JetBrains で始まるか、JETBRAINS_IDE が設定されていれば true。
  // 開発者の実環境の値に影響されないよう、毎回空文字に初期化してからテスト用の値を設定する。
  describe('isJetBrainsTerminal', () => {
    beforeEach(() => {
      vi.stubEnv('TERMINAL_EMULATOR', '');
      vi.stubEnv('JETBRAINS_IDE', '');
    });
    it.each<{
      env: Record<string, string>;
      expected: boolean;
      desc: string;
    }>([
      {
        env: { TERMINAL_EMULATOR: 'JetBrains-JediTerm' },
        expected: true,
        desc: 'TERMINAL_EMULATOR starts with JetBrains',
      },
      {
        env: { JETBRAINS_IDE: 'IntelliJ' },
        expected: true,
        desc: 'JETBRAINS_IDE is set',
      },
      {
        env: { TERMINAL_EMULATOR: 'xterm' },
        expected: false,
        desc: 'other terminals',
      },
      { env: {}, expected: false, desc: 'no env vars set' },
    ])('should return $expected when $desc', ({ env, expected }) => {
      vi.stubEnv('TERMINAL_EMULATOR', '');
      vi.stubEnv('JETBRAINS_IDE', '');
      for (const [key, value] of Object.entries(env)) {
        vi.stubEnv(key, value);
      }
      expect(isJetBrainsTerminal()).toBe(expected);
    });
  });

  // 【補足】tmux / GNU screen の中で動いているかを、それぞれ TMUX / STY 環境変数の有無で判定する。
  describe('isTmux', () => {
    it('should return true when TMUX is set', () => {
      vi.stubEnv('TMUX', '/tmp/tmux-1001/default,1425,0');
      expect(isTmux()).toBe(true);
    });

    it('should return false when TMUX is not set', () => {
      vi.stubEnv('TMUX', '');
      expect(isTmux()).toBe(false);
    });
  });

  describe('isGnuScreen', () => {
    it('should return true when STY is set', () => {
      vi.stubEnv('STY', '1234.pts-0.host');
      expect(isGnuScreen()).toBe(true);
    });

    it('should return false when STY is not set', () => {
      vi.stubEnv('STY', '');
      expect(isGnuScreen()).toBe(false);
    });
  });

  // 【補足】tmux 内で TERM=screen かつ COLORTERM 未設定なら、色数が少ないモードとみなす。
  describe('isLowColorTmux', () => {
    it('should return true when TERM=screen and COLORTERM is not set', () => {
      vi.stubEnv('TERM', 'screen');
      vi.stubEnv('TMUX', '1');
      vi.stubEnv('COLORTERM', '');
      expect(isLowColorTmux()).toBe(true);
    });

    it('should return false when TERM=screen and COLORTERM is set', () => {
      vi.stubEnv('TERM', 'screen');
      vi.stubEnv('TMUX', '1');
      vi.stubEnv('COLORTERM', 'truecolor');
      expect(isLowColorTmux()).toBe(false);
    });

    it('should return false when TERM=xterm-256color', () => {
      vi.stubEnv('TERM', 'xterm-256color');
      vi.stubEnv('COLORTERM', '');
      expect(isLowColorTmux()).toBe(false);
    });
  });

  // 【補足】TERM=dumb や vt100 のような機能の乏しい端末を判定する。
  describe('isDumbTerminal', () => {
    it('should return true when TERM=dumb', () => {
      vi.stubEnv('TERM', 'dumb');
      expect(isDumbTerminal()).toBe(true);
    });

    it('should return true when TERM=vt100', () => {
      vi.stubEnv('TERM', 'vt100');
      expect(isDumbTerminal()).toBe(true);
    });

    it('should return false when TERM=xterm', () => {
      vi.stubEnv('TERM', 'xterm');
      expect(isDumbTerminal()).toBe(false);
    });
  });

  // 【補足】256 色対応: 色深度 8 ビット以上、または TERM に 256color を含めば true。
  describe('supports256Colors', () => {
    it.each<{
      depth: number;
      term?: string;
      expected: boolean;
      desc: string;
    }>([
      {
        depth: 8,
        term: undefined,
        expected: true,
        desc: 'getColorDepth returns >= 8',
      },
      {
        depth: 4,
        term: 'xterm-256color',
        expected: true,
        desc: 'TERM contains 256color',
      },
      {
        depth: 4,
        term: 'xterm',
        expected: false,
        desc: '256 colors are not supported',
      },
    ])('should return $expected when $desc', ({ depth, term, expected }) => {
      process.stdout.getColorDepth = vi.fn().mockReturnValue(depth);
      if (term !== undefined) {
        vi.stubEnv('TERM', term);
      } else {
        vi.stubEnv('TERM', '');
      }
      expect(supports256Colors()).toBe(expected);
    });
  });

  // 【補足】トゥルーカラー（24 ビット色）対応: COLORTERM が truecolor/24bit、または色深度 24 以上なら true。
  describe('supportsTrueColor', () => {
    it.each<{
      colorterm: string;
      depth: number;
      expected: boolean;
      desc: string;
    }>([
      {
        colorterm: 'truecolor',
        depth: 8,
        expected: true,
        desc: 'COLORTERM is truecolor',
      },
      {
        colorterm: '24bit',
        depth: 8,
        expected: true,
        desc: 'COLORTERM is 24bit',
      },
      {
        colorterm: '',
        depth: 24,
        expected: true,
        desc: 'getColorDepth returns >= 24',
      },
      {
        colorterm: '',
        depth: 8,
        expected: false,
        desc: 'true color is not supported',
      },
    ])(
      'should return $expected when $desc',
      ({ colorterm, depth, expected }) => {
        vi.stubEnv('COLORTERM', colorterm);
        process.stdout.getColorDepth = vi.fn().mockReturnValue(depth);
        expect(supportsTrueColor()).toBe(expected);
      },
    );
  });

  describe('getCompatibilityWarnings', () => {
    beforeEach(() => {
      // Clear out potential local environment variables that might trigger warnings
      // 開発者のローカル環境変数が警告を誘発しないように、関係する変数をクリアしておく
      vi.stubEnv('TERMINAL_EMULATOR', '');
      vi.stubEnv('JETBRAINS_IDE', '');
      vi.stubEnv('TMUX', '');
      vi.stubEnv('STY', '');
      vi.stubEnv('TERM', 'xterm-256color'); // Prevent dumb terminal warning （dumb 端末の警告を防ぐ）
      vi.stubEnv('TERM_PROGRAM', '');

      // Default to supporting true color to keep existing tests simple
      // （日本語）既存テストを簡潔に保つため、既定ではトゥルーカラー対応の状態にしておく
      vi.stubEnv('COLORTERM', 'truecolor');
      process.stdout.getColorDepth = vi.fn().mockReturnValue(24);
    });

    // 【補足】以下、各条件で対応する警告（id・メッセージ・優先度 priority）が返ることを確認する。
    it('should return Windows 10 warning when detected', () => {
      vi.mocked(os.platform).mockReturnValue('win32');
      vi.mocked(os.release).mockReturnValue('10.0.19041');
      vi.stubEnv('TERMINAL_EMULATOR', '');

      const warnings = getCompatibilityWarnings();
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'windows-10',
          message: expect.stringContaining('Windows 10 detected'),
        }),
      );
    });

    it('should return JetBrains warning when detected and in alternate buffer', () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('TERMINAL_EMULATOR', 'JetBrains-JediTerm');

      const warnings = getCompatibilityWarnings({ isAlternateBuffer: true });
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'jetbrains-terminal',
          message: expect.stringContaining('JetBrains terminal detected'),
          priority: WarningPriority.High,
        }),
      );
    });

    it('should return low-color tmux warning when detected', () => {
      vi.stubEnv('TERM', 'screen');
      vi.stubEnv('TMUX', '1');
      vi.stubEnv('COLORTERM', '');

      const warnings = getCompatibilityWarnings();
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'low-color-tmux',
          message: expect.stringContaining('Limited color support detected'),
          priority: WarningPriority.High,
        }),
      );
    });

    it('should return GNU screen warning when detected', () => {
      vi.stubEnv('STY', '1234.pts-0.host');

      const warnings = getCompatibilityWarnings();
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'gnu-screen',
          message: expect.stringContaining('GNU screen detected'),
          priority: WarningPriority.Low,
        }),
      );
    });

    it.each(['dumb', 'vt100'])(
      'should return dumb terminal warning when TERM=%s',
      (term) => {
        vi.stubEnv('TERM', term);

        const warnings = getCompatibilityWarnings();
        expect(warnings).toContainEqual(
          expect.objectContaining({
            id: 'dumb-terminal',
            message: `Warning: Basic terminal detected (TERM=${term}). Visual rendering will be limited. For the best experience, use a terminal emulator with truecolor support.`,
            priority: WarningPriority.High,
          }),
        );
      },
    );

    // 【補足】JetBrains 端末の警告は、代替画面バッファ（alternate buffer: 全画面 TUI モード）使用時だけ出す。
    it('should not return JetBrains warning when detected but NOT in alternate buffer', () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('TERMINAL_EMULATOR', 'JetBrains-JediTerm');

      const warnings = getCompatibilityWarnings({ isAlternateBuffer: false });
      expect(
        warnings.find((w) => w.id === 'jetbrains-terminal'),
      ).toBeUndefined();
    });

    it('should return 256-color warning when 256 colors are not supported', () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      vi.stubEnv('TERMINAL_EMULATOR', '');
      vi.stubEnv('COLORTERM', '');
      vi.stubEnv('TERM', 'xterm');
      process.stdout.getColorDepth = vi.fn().mockReturnValue(4);

      const warnings = getCompatibilityWarnings();
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: '256-color',
          message: expect.stringContaining('256-color support not detected'),
          priority: WarningPriority.High,
        }),
      );
      // Should NOT show true-color warning if 256-color warning is shown
      // （日本語）256 色警告を出す場合は、トゥルーカラー警告は出さないこと（重複して出さない）
      expect(warnings.find((w) => w.id === 'true-color')).toBeUndefined();
    });

    it('should return true color warning when 256 colors are supported but true color is not, and not Apple Terminal', () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      vi.stubEnv('TERMINAL_EMULATOR', '');
      vi.stubEnv('COLORTERM', '');
      vi.stubEnv('TERM_PROGRAM', 'xterm');
      process.stdout.getColorDepth = vi.fn().mockReturnValue(8);

      const warnings = getCompatibilityWarnings();
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'true-color',
          message: expect.stringContaining(
            'True color (24-bit) support not detected',
          ),
          priority: WarningPriority.Low,
        }),
      );
    });

    // 【補足】macOS 標準の Terminal.app はトゥルーカラー非対応だが対処法がないため、警告を出さない【推測】。
    it('should NOT return true color warning for Apple Terminal', () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('TERMINAL_EMULATOR', '');
      vi.stubEnv('COLORTERM', '');
      vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal');
      process.stdout.getColorDepth = vi.fn().mockReturnValue(8);

      const warnings = getCompatibilityWarnings();
      expect(warnings.find((w) => w.id === 'true-color')).toBeUndefined();
    });

    // 【補足】複数該当時は Windows 10 → JetBrains → トゥルーカラーの順で並ぶことを確認する。
    it('should return all warnings when all are detected', () => {
      vi.mocked(os.platform).mockReturnValue('win32');
      vi.mocked(os.release).mockReturnValue('10.0.19041');
      vi.stubEnv('TERMINAL_EMULATOR', 'JetBrains-JediTerm');
      vi.stubEnv('COLORTERM', '');
      vi.stubEnv('TERM_PROGRAM', 'xterm');
      process.stdout.getColorDepth = vi.fn().mockReturnValue(8);

      const warnings = getCompatibilityWarnings({ isAlternateBuffer: true });
      expect(warnings).toHaveLength(3);
      expect(warnings[0].message).toContain('Windows 10 detected');
      expect(warnings[1].message).toContain('JetBrains');
      expect(warnings[2].message).toContain(
        'True color (24-bit) support not detected',
      );
    });

    it('should return no warnings in a standard environment with true color', () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('TERMINAL_EMULATOR', '');
      vi.stubEnv('COLORTERM', 'truecolor');

      const warnings = getCompatibilityWarnings();
      expect(warnings).toHaveLength(0);
    });
  });
});
