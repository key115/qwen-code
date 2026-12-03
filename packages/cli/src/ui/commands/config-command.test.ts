/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { configCommand } from './config-command.js';
import { CommandKind } from './types.js';
import type { CommandContext } from './types.js';

// 【補足】このファイルの役割: `/config` スラッシュコマンド（config-command.ts）の単体テスト。
// `/config` は `<key>=<value>` 形式で設定（settings.json 相当）を CLI から書き換えるコマンド。
//   - `/config general.vimMode=true` → 値を設定（ユーザースコープに保存）
//   - `/config general.vimMode`      → boolean なら反転（トグル）、それ以外は現在値を表示
//   - `/config` / `--help` / `-h`     → 設定可能なキー一覧を表示
// 値の型（boolean / enum / string / number）はスキーマ（packages/cli/src/config/settingsSchema.ts）
// から引き、型ごとの検証、未知キーの候補提示（編集距離）、機密値のマスク、再起動が必要な
// 設定の警告、yolo モードのブロックなどを行う。ここではそれらを網羅的に検証する。

// 【補足】テスト用の最小 CommandContext を作るヘルパー。
// - mergedSettings: 全スコープをマージした「現在の設定値」（settings.merged）として使われる
// - setValuesMock: 設定の保存（LoadedSettings.setValues）の代わり。保存内容の検証に使う
// config / logger は /config が使わないため null。`as unknown as CommandContext` で
// 不足フィールドがあっても型上 CommandContext とみなしている。
function createMockContext(mergedSettings: Record<string, unknown> = {}) {
  const setValuesMock = vi.fn();
  const mockSettings = {
    merged: mergedSettings,
    setValues: setValuesMock,
  };

  const ctx = {
    services: {
      settings: mockSettings,
      config: null,
      logger: null,
    },
  } as unknown as CommandContext;

  return { ctx, setValuesMock };
}

describe('configCommand', () => {
  // 【補足】コマンド定義のメタ情報の検証。組み込み（BUILT_IN）コマンドで、interactive /
  // non_interactive / acp のすべての実行モードで使えること、引数ヒントが正しいこと。
  it('is a built-in command available in all execution modes', () => {
    expect(configCommand.name).toBe('config');
    expect(configCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(configCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  it('has correct metadata', () => {
    expect(configCommand.argumentHint).toBe('<key>[=<value>] or --help');
    expect(configCommand.description).toBeTruthy();
  });

  // 【補足】boolean 設定の `key=value` 形式での設定。保存は常に
  // `{ scope: 'User', key, value }`（ユーザー設定 ~/.qwen/settings.json）で行われ、
  // 文字列 "true"/"false" が実際の boolean に変換されていることを確認する。
  // 大文字小文字の違い（"True"）や 1/0 も受け付ける。
  describe('set boolean value', () => {
    it('sets a boolean setting to true', async () => {
      const { ctx, setValuesMock } = createMockContext({
        general: { vimMode: false },
      });
      const result = await configCommand.action!(ctx, 'general.vimMode=true');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('general.vimMode'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.vimMode', value: true },
      ]);
    });

    it('sets a boolean setting to false', async () => {
      const { ctx, setValuesMock } = createMockContext({
        general: { vimMode: true },
      });
      const result = await configCommand.action!(ctx, 'general.vimMode=false');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('false'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.vimMode', value: false },
      ]);
    });

    it('accepts case-insensitive boolean values', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(ctx, 'general.vimMode=True');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('general.vimMode'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.vimMode', value: true },
      ]);
    });

    it('accepts 1 and 0 as boolean values', async () => {
      const { ctx, setValuesMock } = createMockContext({});

      const result1 = await configCommand.action!(ctx, 'general.vimMode=1');
      expect(result1).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('general.vimMode'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.vimMode', value: true },
      ]);

      const result0 = await configCommand.action!(ctx, 'general.vimMode=0');
      expect(result0).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('general.vimMode'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.vimMode', value: false },
      ]);
    });
  });

  // 【補足】`=` を付けずにキーだけ指定したときの boolean トグル。
  // 現在値があれば反転し、未設定なら「既定値の反転」を書き込む（実装は
  // config-command.ts の nextBooleanSettingValue）。
  describe('toggle boolean', () => {
    it('toggles a boolean from false to true', async () => {
      const { ctx, setValuesMock } = createMockContext({
        general: { vimMode: false },
      });
      const result = await configCommand.action!(ctx, 'general.vimMode');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('true'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.vimMode', value: true },
      ]);
    });

    it('toggles a boolean from true to false', async () => {
      const { ctx, setValuesMock } = createMockContext({
        general: { vimMode: true },
      });
      const result = await configCommand.action!(ctx, 'general.vimMode');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('false'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.vimMode', value: false },
      ]);
    });

    it('toggles undefined boolean to true', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, 'general.vimMode');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('true'),
      });
    });

    // 【補足】既定値が false（既定でオフ）の設定は、未設定の状態でトグルすると true になること。
    // `it.each([...])` は配列の各要素でテストを繰り返すパラメータ化テスト（JUnit の
    // @ParameterizedTest に相当）。テスト名の %s に要素が埋め込まれる。
    it.each(['ui.accessibility.screenReader', 'security.auth.useExternal'])(
      'enables an unset default-off setting: %s',
      async (key) => {
        const { ctx, setValuesMock } = createMockContext({});
        const result = await configCommand.action!(ctx, key);

        expect(result).toEqual({
          type: 'message',
          messageType: 'info',
          content: expect.stringContaining('true'),
        });
        expect(setValuesMock).toHaveBeenCalledWith([
          { scope: 'User', key, value: true },
        ]);
      },
    );

    it('turns the unset unified agent loop setting on', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      await configCommand.action!(ctx, 'experimental.unifiedAgentLoop');

      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'experimental.unifiedAgentLoop', value: true },
      ]);
    });

    // 【補足】tools.webSearch.enabled は「true / false / 未設定」の 3 状態（tri-state）を持つ設定。
    // 未設定は実質「有効」扱いなので、未設定からのトグルは false（無効化）になること。
    // 【推測】未設定時の実効値が true である前提（既定値または unsetToggleValue による）。
    it('turns an unset tri-state web search setting off', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'tools.webSearch.enabled',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('false'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        {
          scope: 'User',
          key: 'tools.webSearch.enabled',
          value: false,
        },
      ]);
    });
  });

  // 【補足】"yes" のような true/false/1/0 以外は boolean として受け付けずエラーにすること。
  describe('invalid boolean value', () => {
    it('returns error for invalid boolean value', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, 'general.vimMode=yes');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid boolean'),
      });
    });
  });

  // 【補足】列挙型（enum）設定: スキーマに定義された選択肢（例: tools.approvalMode の auto 等）
  // だけを受け付け、それ以外はエラー。キーだけ指定した場合は反転できないので現在値を表示する。
  describe('enum settings', () => {
    it('sets a valid enum value', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'tools.approvalMode=auto',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('auto'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'tools.approvalMode', value: 'auto' },
      ]);
    });

    it('returns error for invalid enum value', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'tools.approvalMode=invalid_mode',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid enum value'),
      });
    });

    it('shows current value when toggling enum', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, 'tools.approvalMode');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('tools.approvalMode ='),
      });
    });
  });

  // 【補足】文字列設定: 値をそのまま保存し、キーだけなら `key = 現在値` を表示する。
  describe('string settings', () => {
    it('sets a string value', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'general.preferredEditor=vim',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('vim'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'general.preferredEditor', value: 'vim' },
      ]);
    });

    it('shows current value when toggling string', async () => {
      const { ctx } = createMockContext({
        general: { preferredEditor: 'vscode' },
      });
      const result = await configCommand.action!(
        ctx,
        'general.preferredEditor',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('general.preferredEditor = vscode'),
      });
    });
  });

  // 【補足】数値設定: "10" を数値 10 として保存すること。"abc"・空文字・"Infinity" のように
  // 有限の数値にならない入力はエラーにする（Number('') が 0 になる JavaScript の落とし穴や、
  // Number('Infinity') が有効な number になる点への対策を確認している）。
  describe('number settings', () => {
    it('sets a number value', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'general.sessionRecapAwayThresholdMinutes=10',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('10'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        {
          scope: 'User',
          key: 'general.sessionRecapAwayThresholdMinutes',
          value: 10,
        },
      ]);
    });

    it('returns error for invalid number value', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'general.sessionRecapAwayThresholdMinutes=abc',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid number'),
      });
    });

    it('returns error for empty number value', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'general.sessionRecapAwayThresholdMinutes=',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid number'),
      });
    });

    it('returns error for Infinity', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'general.sessionRecapAwayThresholdMinutes=Infinity',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Invalid number'),
      });
    });

    it('shows current value when toggling number', async () => {
      const { ctx } = createMockContext({
        general: { sessionRecapAwayThresholdMinutes: 30 },
      });
      const result = await configCommand.action!(
        ctx,
        'general.sessionRecapAwayThresholdMinutes',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          'general.sessionRecapAwayThresholdMinutes = 30',
        ),
      });
    });
  });

  // 【補足】オブジェクト/配列型の設定（例: mcpServers）は /config では設定できず、
  // settings.json を直接編集するよう案内するエラーになること。
  describe('array/object settings', () => {
    it('returns error for object settings', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, 'mcpServers={"test":{}}');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('settings.json'),
      });
    });
  });

  // 【補足】スキーマに無いキーはエラー。タイプミス（vimMod）の場合は編集距離
  // （Levenshtein distance）で最も近いキーを探し「Did you mean ...」と候補を示すこと。
  describe('unknown keys', () => {
    it('returns error for unknown key', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, 'nonexistent.key=value');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Unknown setting key'),
      });
    });

    it('suggests closest key for typo', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, 'general.vimMod=true');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Did you mean'),
      });
    });
  });

  // 【補足】ヘルプ表示: `--help`・`-h`・引数なしのいずれでも設定一覧を表示すること。
  // 一覧に現在値を出す際、proxy のような機密性のある値はマスクされ、そのまま表示されないこと。
  describe('--help', () => {
    it('lists all settings with --help', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, '--help');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Available settings'),
      });
    });

    it('lists all settings with -h', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, '-h');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Available settings'),
      });
    });

    it('lists all settings when no args provided', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(ctx, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Available settings'),
      });
    });

    it('masks sensitive values in listing', async () => {
      const { ctx } = createMockContext({
        proxy: 'http://my-secret-proxy:8080',
      });
      const result = await configCommand.action!(ctx, '--help');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.not.stringContaining('my-secret-proxy'),
      });
    });
  });

  // 【補足】スキーマで requiresRestart が付いた設定（proxy、Goal 機能の周期設定
  // model.goalMaxTurns など）は、保存はするが「再起動が必要」と警告を添えること。
  // 実行中のプロセスには反映されないため、ユーザーが変更済みと誤解しないようにする。
  describe('restart warning', () => {
    it('shows restart warning for settings that require restart', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'proxy=http://localhost:8080',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('requires a restart'),
      });
    });

    it('shows restart warning for Goal cadence settings', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(ctx, 'model.goalMaxTurns=20');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('requires a restart'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'model.goalMaxTurns', value: 20 },
      ]);
    });
  });

  // 【補足】セキュリティ上重要な設定（proxy・baseUrl・キー類など、config-command.ts の
  // SENSITIVE_KEY_PATTERNS / SENSITIVE_URL_PATTERNS に一致するもの）の扱い:
  //   - 設定時に「Security-sensitive」の警告を出す
  //   - 現在値の表示や書き込み確認メッセージでは値をマスクする（"http****" のように先頭だけ残す）
  // 画面共有やログに認証情報入りの URL などが漏れるのを防ぐため。
  describe('security-sensitive settings', () => {
    it('shows sensitive warning when setting proxy', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'proxy=http://localhost:8080',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Security-sensitive'),
      });
    });

    it('masks sensitive value when getting proxy without =', async () => {
      const { ctx } = createMockContext({
        proxy: 'http://secret-proxy:8080',
      });
      const result = await configCommand.action!(ctx, 'proxy');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.not.stringContaining('secret-proxy'),
      });
    });

    it('masks sensitive value in write confirmation message', async () => {
      const { ctx } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'proxy=http://secret-proxy:8080',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.not.stringContaining('secret-proxy'),
      });
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('http****'),
      });
    });
  });

  // 【補足】`=` の後ろの値の前後空白は除去してから検証・保存すること（" auto " → "auto"）。
  describe('whitespace handling', () => {
    it('trims whitespace from value after = sign', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'tools.approvalMode= auto ',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('auto'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'tools.approvalMode', value: 'auto' },
      ]);
    });
  });

  // 【補足】tools.approvalMode=yolo（全ツールを確認なしで実行するモード）は /config からは
  // 設定できない（エラーになり setValues も呼ばれない）こと。エージェント自身や
  // 貼り付けられたコマンド経由で安全確認が無効化されるのを防ぐための拒否リスト。
  // yolo 以外の値は通常どおり設定できることも確認する。
  describe('security blocklist', () => {
    it('blocks setting tools.approvalMode to yolo', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'tools.approvalMode=yolo',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('blocked'),
      });
      expect(setValuesMock).not.toHaveBeenCalled();
    });

    it('allows setting tools.approvalMode to non-yolo values', async () => {
      const { ctx, setValuesMock } = createMockContext({});
      const result = await configCommand.action!(
        ctx,
        'tools.approvalMode=auto',
      );

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('auto'),
      });
      expect(setValuesMock).toHaveBeenCalledWith([
        { scope: 'User', key: 'tools.approvalMode', value: 'auto' },
      ]);
    });
  });

  // 【補足】設定の保存（setValues）が例外を投げても（例: ファイルの書き込み権限なし）、
  // コマンドが落ちずに「Failed to set」というエラーメッセージを返すこと。
  // mockImplementation で setValues を「常に throw する関数」に差し替えている。
  describe('setValue error handling', () => {
    it('returns error message when setValues throws', async () => {
      const { ctx } = createMockContext({});
      const settings = ctx.services.settings as unknown as {
        setValues: ReturnType<typeof vi.fn>;
      };
      settings.setValues.mockImplementation(() => {
        throw new Error('Permission denied');
      });

      const result = await configCommand.action!(ctx, 'general.vimMode=true');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Failed to set'),
      });
    });
  });

  // 【補足】入力補完（completion）: 入力欄で Tab 等により候補を出す機能のテスト。
  //   - 途中まで入力したキー（"general.vim"）から vimMode を含む候補を返す
  //   - `=` 以降（値の部分）は補完しない（null を返す）
  //   - /config で設定できない型（オブジェクトの mcpServers 等）は候補に含めない
  // 候補は文字列または `{ value, ... }` オブジェクトのどちらもありうるため両方に対応して判定している。
  describe('completion', () => {
    it('provides completions for partial key', async () => {
      const { ctx } = createMockContext({});
      const completions = await configCommand.completion!(ctx, 'general.vim');

      expect(completions).toBeTruthy();
      expect(completions!.length).toBeGreaterThan(0);
      expect(
        completions!.some((c) =>
          typeof c === 'string'
            ? c.includes('vimMode')
            : c.value.includes('vimMode'),
        ),
      ).toBe(true);
    });

    it('returns null when completing after = sign', async () => {
      const { ctx } = createMockContext({});
      const completions = await configCommand.completion!(
        ctx,
        'general.vimMode=',
      );

      expect(completions).toBeNull();
    });

    it('excludes non-settable types from completions', async () => {
      const { ctx } = createMockContext({});
      const completions = await configCommand.completion!(ctx, 'mcp');

      if (completions) {
        const hasObjectOrArray = completions.some((c) => {
          const value = typeof c === 'string' ? c : c.value;
          return value === 'mcpServers';
        });
        expect(hasObjectOrArray).toBe(false);
      }
    });
  });
});
