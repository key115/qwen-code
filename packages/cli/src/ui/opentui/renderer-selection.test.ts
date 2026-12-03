/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: renderer-selection.ts のテスト。Qwen Code の TUI（端末 UI）には
// 従来の ink 版と新しい OpenTUI 版の 2 つのレンダラーがあり、起動時に packages/cli/src/llm.tsx が
// selectTuiRenderer() を呼んでどちらを使うか決める。OpenTUI はネイティブ FFI を使うため Bun 1.3.0 以上
// でしか動かない。ここでは次を検証する:
//   1. parseVersion / compareVersions: バージョン文字列の解析と数値比較
//   2. isOpenTuiRuntimeSupported: 実行中ランタイム（Bun/Node）が OpenTUI に対応しているか
//   3. selectTuiRenderer: 環境変数（QWEN_TUI_RENDERER）と strict フラグ
//      （TUI_RENDERER_STRICT_ENV_VAR = QWEN_TUI_RENDERER_STRICT）によるレンダラー選択
// 判定を誤ると、非対応環境で OpenTUI を起動してクラッシュしたり、E2E で OpenTUI のつもりが
// こっそり ink で走ってテストが意味を失ったりする。
import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  isOpenTuiRuntimeSupported,
  parseVersion,
  selectTuiRenderer,
  TUI_RENDERER_STRICT_ENV_VAR,
} from './renderer-selection.js';

describe('parseVersion', () => {
  it('parses dotted versions', () => {
    expect(parseVersion('1.3.0')).toEqual([1, 3, 0]);
    expect(parseVersion('26.4.0')).toEqual([26, 4, 0]);
  });

  it('tolerates a leading v and pre-release suffixes', () => {
    expect(parseVersion('v1.3.14')).toEqual([1, 3, 14]);
    expect(parseVersion('1.3.0-beta')).toEqual([1, 3, 0]);
  });

  it('stops at the first non-numeric segment', () => {
    expect(parseVersion('2.x')).toEqual([2]);
    expect(parseVersion('')).toEqual([]);
  });
});

describe('compareVersions', () => {
  // 【補足】文字列比較だと '1.10.0' < '1.9.9' になってしまうので、数値として比較することを確認する。
  // 戻り値は Java の Comparator と同じく 負/0/正（ここでは -1/0/1）。
  it('orders versions numerically, not lexically', () => {
    expect(compareVersions('1.3.0', '1.3.0')).toBe(0);
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.2.9', '1.3.0')).toBe(-1);
    // Missing segments compare as zero.
    // 足りない区切り（例: '1.3' の 3 番目）は 0 として比較する。
    expect(compareVersions('1.3', '1.3.0')).toBe(0);
    expect(compareVersions('26', '26.4.0')).toBe(-1);
  });

  it('sorts a pre-release below its numerically equal release', () => {
    expect(compareVersions('1.3.0-beta', '1.3.0')).toBe(-1);
    expect(compareVersions('1.3.0', '1.3.0-beta')).toBe(1);
    expect(compareVersions('1.3.0-rc.1', '1.3.0-rc.1')).toBe(0);
    // The floor gate therefore rejects a pre-release of the floor itself.
    // したがって下限チェックは、下限バージョン自体のプレリリース版（1.3.0-beta）も拒否する。
    expect(isOpenTuiRuntimeSupported({ bun: '1.3.0-beta' })).toBe(false);
  });
});

// 【補足】引数は { bun?: string; node?: string } 形式のランタイムバージョン情報（本番では
// process.versions 相当を渡す）。Bun が 1.3.0 以上のときだけ true。Node 単体では、
// 新しいバージョンでネイティブ FFI が使えても OpenTUI 非対応として扱う。
describe('isOpenTuiRuntimeSupported', () => {
  it('accepts Bun at or above the floor', () => {
    expect(isOpenTuiRuntimeSupported({ bun: '1.3.0' })).toBe(true);
    expect(isOpenTuiRuntimeSupported({ bun: '1.3.14' })).toBe(true);
    expect(isOpenTuiRuntimeSupported({ bun: '2.0.0' })).toBe(true);
  });

  it('rejects Bun below the floor', () => {
    expect(isOpenTuiRuntimeSupported({ bun: '1.2.9' })).toBe(false);
    expect(isOpenTuiRuntimeSupported({ bun: '1.0.0' })).toBe(false);
  });

  it('rejects Node-only runtimes even when native FFI is available', () => {
    expect(isOpenTuiRuntimeSupported({ node: '26.4.0' })).toBe(false);
    expect(isOpenTuiRuntimeSupported({ node: '27.0.0' })).toBe(false);
  });

  it('rejects older Node-only runtimes, including the project minimum', () => {
    expect(isOpenTuiRuntimeSupported({ node: '24.15.0' })).toBe(false);
    expect(isOpenTuiRuntimeSupported({ node: '22.0.0' })).toBe(false);
    expect(isOpenTuiRuntimeSupported({ node: '26.3.9' })).toBe(false);
  });

  it('prefers the Bun version when both are reported', () => {
    expect(isOpenTuiRuntimeSupported({ bun: '1.3.0', node: '22.0.0' })).toBe(
      true,
    );
    expect(isOpenTuiRuntimeSupported({ bun: '1.0.0', node: '27.0.0' })).toBe(
      false,
    );
  });

  it('rejects an unknown runtime', () => {
    expect(isOpenTuiRuntimeSupported({})).toBe(false);
  });
});

// 【補足】selectTuiRenderer(要求値, ランタイム情報, 環境変数) の戻り値
// { renderer: 'ink' | 'opentui', reason, strict } を検証する。第 3 引数に {} を渡すと
// 実際の process.env を読まないので、テストが実行環境の環境変数に左右されない。
describe('selectTuiRenderer', () => {
  const supported = { bun: '1.3.14' };
  const unsupported = { node: '24.15.0' };

  it('defaults to ink when the flag is unset or empty', () => {
    expect(selectTuiRenderer(undefined, supported).renderer).toBe('ink');
    expect(selectTuiRenderer('', supported).renderer).toBe('ink');
    expect(selectTuiRenderer('   ', supported).renderer).toBe('ink');
  });

  it('selects opentui only for the exact value (case-insensitive)', () => {
    expect(selectTuiRenderer('opentui', supported).renderer).toBe('opentui');
    expect(selectTuiRenderer('OpenTUI', supported).renderer).toBe('opentui');
    expect(selectTuiRenderer(' opentui ', supported).renderer).toBe('opentui');
    expect(selectTuiRenderer('ink', supported).renderer).toBe('ink');
    expect(selectTuiRenderer('bogus', supported).renderer).toBe('ink');
  });

  it('falls back to ink when the runtime is unsupported', () => {
    const selection = selectTuiRenderer('opentui', unsupported);
    expect(selection.renderer).toBe('ink');
    expect(selection.reason).toContain('native FFI');
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest 相当）。%s に値が入る。
  // Node だけの環境では、通常は ink に落ち、strict なら例外になること、そして理由メッセージが
  // 「Bun が必要」と案内し「Node >= ...」のような誤解を招く文言を含まないことを確認する。
  it.each(['26.4.0', '27.0.0'])(
    'keeps Node-only %s on Ink or rejects strict OpenTUI',
    (node) => {
      const probe = { node };
      const selection = selectTuiRenderer('opentui', probe, {});
      expect(selection.renderer).toBe('ink');
      expect(selection.reason).toContain('Bun');
      expect(selection.reason).not.toContain('Node >=');
      expect(() =>
        selectTuiRenderer('opentui', probe, {
          [TUI_RENDERER_STRICT_ENV_VAR]: '1',
        }),
      ).toThrow(TUI_RENDERER_STRICT_ENV_VAR);
      expect(selectTuiRenderer(undefined, probe, {}).renderer).toBe('ink');
      expect(selectTuiRenderer('ink', probe, {}).renderer).toBe('ink');
    },
  );

  it('selects the Native presentation on supported runtimes, including strict mode', () => {
    expect(selectTuiRenderer('opentui', supported, {}).renderer).toBe(
      'opentui',
    );
    expect(
      selectTuiRenderer('opentui', supported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: '1',
      }),
    ).toEqual(expect.objectContaining({ renderer: 'opentui', strict: true }));
    expect(selectTuiRenderer('opentui', unsupported, {}).renderer).toBe('ink');
  });

  // 【補足】strict は E2E のレンダラーマトリクスが設定する。非対応環境で OpenTUI を要求したとき、
  // 黙って ink にフォールバックせず例外にすることで、「OpenTUI のテストのはずが ink で通った」を防ぐ。
  it('strict mode throws instead of falling back', () => {
    expect(() =>
      selectTuiRenderer('opentui', unsupported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: '1',
      }),
    ).toThrow(TUI_RENDERER_STRICT_ENV_VAR);
    expect(() =>
      selectTuiRenderer('opentui', unsupported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: 'true',
      }),
    ).toThrow('native FFI');
  });

  it('strict mode only affects an explicit opentui request', () => {
    // Unset/ink requests must keep the silent ink selection even under
    // strict — the matrix leg that pins ink must not start failing.
    // 未指定や ink 指定の要求は、strict 下でも黙って ink を選び続けなければならない。
    // ink を固定しているマトリクスの系統が失敗し始めては困るため。
    expect(
      selectTuiRenderer(undefined, unsupported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: '1',
      }).renderer,
    ).toBe('ink');
    expect(
      selectTuiRenderer('ink', unsupported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: '1',
      }).renderer,
    ).toBe('ink');
    // Strict off (or any other value) keeps the silent fallback.
    // strict が無効（'1'/'true' 以外の値）なら、従来どおり黙ってフォールバックする。
    expect(
      selectTuiRenderer('opentui', unsupported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: '0',
      }).renderer,
    ).toBe('ink');
    expect(selectTuiRenderer('opentui', unsupported, {}).renderer).toBe('ink');
  });

  it('keeps ink when the flag explicitly asks for ink', () => {
    expect(selectTuiRenderer('ink', supported).renderer).toBe('ink');
  });

  it('reports strict in every selection path', () => {
    expect(
      selectTuiRenderer('opentui', supported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: '1',
      }).strict,
    ).toBe(true);
    expect(
      selectTuiRenderer('opentui', supported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: 'false',
      }).strict,
    ).toBe(false);
    expect(selectTuiRenderer('opentui', supported).strict).toBe(false);
    // Present even on ink selections: the dispatcher consults the field when
    // the OpenTUI entry fails to boot, regardless of the probe outcome.
    // ink が選ばれた場合でも strict フィールドは設定される。ディスパッチャー（llm.tsx）は
    // OpenTUI の起動に失敗したとき、ランタイム判定の結果に関係なくこのフィールドを参照するため。
    expect(
      selectTuiRenderer(undefined, supported, {
        [TUI_RENDERER_STRICT_ENV_VAR]: 'true',
      }).strict,
    ).toBe(true);
  });
});
