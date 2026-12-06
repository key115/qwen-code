/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HookRegistry,
  createHookConfigurationRef,
  type Config,
} from '@qwen-code/core';
import { loadFlagSettings, type LoadedSettings } from './config/settings.js';
import { SettingsService } from '@qwen-code/resource';
import { getSettingsZodSchema } from './config/settings-validation.js';
import { getSettingsSchema } from './config/settingsSchema.js';
import { buildHookDiagnostics } from './hookDiagnostics.js';

// 【補足】このファイルの役割: hookDiagnostics.ts の buildHookDiagnostics() が返す診断の hook_ref
// （元の設定ファイル内のどのフック定義を指すかの参照）が、不正なフックグループを複数取り除いた後でも
// 「元の設定ファイル上の位置」を正しく指し続けることを検証する結合寄りのテスト。
// 実際の一時ディレクトリに settings.json を書き、SettingsService（新しい読み込み経路）と
// loadFlagSettings()（従来の legacy 経路）の両方、および flag のインライン指定で読み込んで比べる。
// 位置がずれると、IDE/SDK 側が「どのフックが壊れているか」を誤った行に表示してしまう。

// 【補足】各テストで作った一時ディレクトリや SettingsService の後始末関数を溜め、afterEach でまとめて実行する。
// splice(0) で配列を空にしつつ取り出すので、次のテストに持ち越されない。
const disposers: Array<() => void> = [];
afterEach(() => disposers.splice(0).forEach((dispose) => dispose()));

describe('Hook diagnostic original configuration associations', () => {
  // 【補足】it.each でパラメータ化テストにする（JUnit の @ParameterizedTest に相当）。
  // 設定ソース 4 種（user/project/local/flag）× 読み込み経路 2 種（legacy/service）に、
  // flag をオブジェクトで直接渡す inline を加えた 9 パターンを検証する。
  // テスト名の $source / $loader は各パラメータの値で置き換えられる。
  it.each(
    [
      ...(['user', 'project', 'local', 'flag'] as const).flatMap((source) =>
        ['legacy', 'service'].map((loader) => ({ source, loader })),
      ),
      { source: 'flag' as const, loader: 'inline' },
    ],
  )(
    'keeps original Hook associations after multiple group removals in $source settings via $loader',
    async ({ source, loader }) => {
      const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'hook-association-'),
      );
      disposers.push(() =>
        fs.rmSync(directory, { recursive: true, force: true }),
      );
      const userConfigDir = path.join(directory, 'user');
      const projectPath = path.join(directory, 'project');
      fs.mkdirSync(userConfigDir);
      fs.mkdirSync(path.join(projectPath, '.qwen'), { recursive: true });
      const filePath =
        source === 'user'
          ? path.join(userConfigDir, 'settings.json')
          : source === 'project'
            ? path.join(projectPath, '.qwen/settings.json')
            : source === 'local'
              ? path.join(projectPath, '.qwen/settings.local.json')
              : path.join(directory, 'flag.json');
      const service = new SettingsService(
        { schema: getSettingsSchema(), validation: getSettingsZodSchema() },
        {
          headless: true,
          homeDir: path.join(directory, 'home'),
          environment: {},
        },
      );
      disposers.push(() => {
        void service.dispose();
      });
      // 【補足】loader が inline のとき、write() が設定オブジェクトをここに入れ、resolve() がファイルパスの代わりに渡す。
      let inlineFlag: Record<string, unknown> | undefined;
      const resolve = () =>
        service.resolve({
          projectPath,
          sources: source === 'flag' ? [] : [source],
          ...(source === 'flag' ? { flagSettings: inlineFlag ?? filePath } : {}),
        });
      // 【補足】PermissionRequest イベントのフック定義 6 件。index 2 だけが正常で、残りは不正:
      //   0: type 欠落 / 1, 4: args が配列でない（検証で除去される）/ 3, 5: command 欠落。
      // 1 と 4 は設定の検証段階でグループごと除去されるため、実行時の配列位置と元ファイルの位置がずれる。
      // そのずれを超えて hook_ref が元の位置を指すかがこのテストの核心。
      const rows = [
        { command: 'echo missing-type' },
        { type: 'command', command: 'echo invalid-args-1', args: 'bad' },
        { type: 'command', command: 'echo healthy', timeout: 10 },
        { type: 'command' },
        { type: 'command', command: 'echo invalid-args-2', args: 'bad' },
        { type: 'command' },
      ];
      // 【補足】フックを 1 件ずつ別グループ（matcher '*'）にして設定を書き出す。
      // duplicateLast=true なら最後のグループに同じフックを 2 つ入れ、グループ内の hookIndex 1 も検証対象にする。
      const write = (hooks: unknown[], duplicateLast = false) => {
        const settings = {
          hooks: {
            PermissionRequest: hooks.map((hook, index) => ({
              matcher: '*',
              hooks:
                duplicateLast && index === hooks.length - 1
                  ? [hook, hook]
                  : [hook],
            })),
          },
        };
        if (loader === 'inline') inlineFlag = settings;
        else fs.writeFileSync(filePath, JSON.stringify(settings));
      };
      write(rows, true);
      service.initialize({ userConfigDir });
      // 【補足】legacy 経路では loadFlagSettings() で 1 ファイルだけ読み、対象ソース以外は空設定にした
      // LoadedSettings 相当のオブジェクトを手で組み立てる（as unknown as で型を強制。Java の強制キャストに近い）。
      const loaded = loadFlagSettings(filePath, getSettingsZodSchema());
      let settings =
        loader !== 'legacy'
          ? resolve()
          : ({
              errors: loaded.errors,
              ...Object.fromEntries(
                ['user', 'project', 'local', 'flag'].map((scope) => [
                  scope,
                  scope === source
                    ? loaded.flag
                    : {
                        path: `/unused/${scope}`,
                        settings: {},
                        originalSettings: {},
                      },
                ]),
              ),
            } as unknown as LoadedSettings);
      // 【補足】Config の最小限のスタブ。フック取得系は現在の settings 変数を毎回読むので、
      // 後半で settings を差し替えると HookRegistry の再初期化に反映される。
      // registry は下で宣言されるが、getHookSystem() は呼ばれた時点で参照するので問題ない。
      const config = {
        getSessionId: () => 'association-test',
        isSettingSourceAllowed: () => true,
        isTrustedFolder: () => true,
        getUserHooks: () => settings.user.settings.hooks,
        getProjectHooks: () => settings.project.settings.hooks,
        getLocalHooks: () => settings.local.settings.hooks,
        getFlagHooks: () => settings.flag.settings.hooks,
        getEnabledPlugins: () => [],
        getBuiltinPluginContributions: () => undefined,
        getPluginErrors: () => [],
        getHookSystem: () => ({ getRegistry: () => registry }),
      } as unknown as Config;
      const registry = new HookRegistry(config);
      await registry.initialize({ emitToFeed: false });
      const expectedRef = (index: number) =>
        createHookConfigurationRef(
          `settings:${source}`,
          'PermissionRequest',
          index,
          0,
          rows[index],
        );
      // 【補足】期待する診断の並び: まず HookRegistry の実行時診断（0, 3, 5 の hookIndex 0 と 1）、
      // 次に設定検証エラー由来の診断（1, 4）。いずれも元ファイル上の番号を指していること。
      const snapshot = buildHookDiagnostics(config, settings);
      expect(snapshot.diagnostics.map((issue) => issue.hook_ref)).toEqual([
        expectedRef(0),
        expectedRef(3),
        expectedRef(5),
        createHookConfigurationRef(
          `settings:${source}`,
          'PermissionRequest',
          5,
          1,
          rows[5],
        ),
        expectedRef(1),
        expectedRef(4),
      ]);
      expect(
        snapshot.diagnostics
          .filter((issue) => issue.field)
          .map((issue) => issue.field),
      ).toEqual([
        'hooks.PermissionRequest[1].hooks[0].args',
        'hooks.PermissionRequest[4].hooks[0].args',
      ]);
      expect(
        snapshot.diagnostics.some((issue) => issue.hook_ref === expectedRef(2)),
      ).toBe(false);
      // Existing recovery still removes the same two groups; no validation rules change.
      // 従来の回復処理が取り除く 2 グループは同じで、検証規則は変わらない。
      expect(settings[source].settings.hooks?.PermissionRequest).toHaveLength(
        4,
      );
      // 【補足】inline 指定ではファイルを作らず、パスは仮の '<flag>' になる。
      // ファイル経由では、回復処理が元ファイルを書き換えない（不正な行が残っている）ことを確認する。
      if (loader === 'inline') {
        expect(settings.flag.path).toBe('<flag>');
        expect(fs.existsSync(filePath)).toBe(false);
      } else {
        expect(fs.readFileSync(filePath, 'utf8')).toContain('invalid-args-2');
      }

      // 【補足】後半: 全フックを正常な定義に直して再読み込みし、診断が空になる（古い診断が残らない）ことを確認する。
      write(
        rows.map((_, index) => ({
          type: 'command',
          command: `echo repaired-${index}`,
        })),
      );
      if (loader !== 'legacy') {
        if (source === 'flag') settings = resolve();
        else settings.reload();
      } else {
        const repaired = loadFlagSettings(filePath, getSettingsZodSchema());
        Object.assign(settings[source], repaired.flag);
        settings.errors.splice(0, settings.errors.length, ...repaired.errors);
      }
      await registry.initialize({ emitToFeed: false });
      expect(buildHookDiagnostics(config, settings).diagnostics).toEqual([]);
    },
  );
});
