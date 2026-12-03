/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 権限モード（permission mode）の制限判定 Config.getPermissionModeRestriction() と
// モード変更 setPermissionMode()（./config.ts）が、「モデルの準備状況」とどう関係するかを検証するテスト。
// Auto モード（ツール実行の可否を AI の判定で自動承認するモード）はメインモデルが必要なため、
// 起動途中（メインモデル未選択）では判定を保留し、初期化後にモデルが無ければ制限する。
// 一方、管理ポリシーによる制限・ローカル設定での YOLO 無効化・信頼されていないフォルダ（untrusted folder）の制限は、モデルの準備前でも常に有効であることを確認する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from './config.js';
import { DEFAULT_CONFIG_PARAMETERS, createEmptyLoadedSettings } from '../test-utils/config.js';
import { PermissionManager, createPermissionModes } from '../permissions/manager/permission-manager.js';
import type { PermissionMode } from '../permissions/manager/decision/index.js';
import { AUTO_MODE_UNSUPPORTED_MESSAGE, BYPASS_PERMISSIONS_DISABLED_MESSAGE } from '../permissions/permission-modes/index.js';

const configs: Config[] = [];
const managers: PermissionManager[] = [];
// 【補足】テスト用の Config を作るヘルパー。
// - disabledModes: 管理ポリシー（スタブ）が制限するモードの一覧。該当モードなら 'Host policy restriction' を返す
// - disableYolo: ローカル設定（security.disableYoloMode）で YOLO モードを禁止するか
// ManagedManager は PermissionManager を継承し、initialize() でスタブのポリシーを差し込むテスト用サブクラス。
// フォルダは信頼済み、メインモデルは空文字（未選択）に固定してから initPermission() を呼ぶ。
function setup(disabledModes: PermissionMode[] = [], disableYolo = false) {
  class ManagedManager extends PermissionManager {
    override initialize() {
      super.initialize();
      this.managedPolicy = {
        getRules: () => ({ allow: {}, deny: {}, ask: {} }),
        getModeRestriction: (mode) =>
          disabledModes.includes(mode)
            ? { message: 'Host policy restriction' }
            : undefined,
        dispose: () => {},
      };
      this.modes = createPermissionModes(this.managedPolicy);
    }
  }
  const manager = new ManagedManager();
  manager.initialize();
  managers.push(manager);
  const loadedSettings = createEmptyLoadedSettings();
  loadedSettings.merged.security = { ...loadedSettings.merged.security, disableYoloMode: disableYolo };
  const config = new Config({
    ...DEFAULT_CONFIG_PARAMETERS,
    targetDir: '.',
    cwd: '.',
    permissionManager: manager,
    loadedSettings,
  });
  configs.push(config);
  vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
  vi.spyOn(config, 'getModel').mockReturnValue('');
  config.initPermission();
  return config;
}
afterEach(async () => {
  for (const config of configs.splice(0)) await config.dispose();
  for (const manager of managers.splice(0)) manager.dispose();
  vi.restoreAllMocks();
});

describe('permission model readiness', () => {
  // 【補足】初期化前（メインモデルを選ぶ前）は、モデルが無くても Auto の制限を出さない（判定を保留する）ことを確認する。
  it('defers Auto model validation before initialization selects the main model', () => {
    const config = setup();
    expect(config.isInitialized()).toBe(false);
    expect(config.getPermissionModeRestriction('auto')).toBeUndefined();
  });

  // 【補足】初期化済みでもメインモデルが無ければ、Auto は「サポートされていない」として制限されることを確認する。
  it('still refuses Auto without a model after initialization', () => {
    const config = setup();
    vi.spyOn(config, 'isInitialized').mockReturnValue(true);
    expect(config.getPermissionModeRestriction('auto')).toBe(AUTO_MODE_UNSUPPORTED_MESSAGE);
  });

  // 【補足】初期化済みでメインモデルがあれば Auto は制限されない。vi.mocked() は既存のスパイを型付きで取り出して戻り値を変えるヘルパー。
  it('accepts Auto once the main model is available', () => {
    const config = setup();
    vi.spyOn(config, 'isInitialized').mockReturnValue(true);
    vi.mocked(config.getModel).mockReturnValue('main-model');
    expect(config.getPermissionModeRestriction('auto')).toBeUndefined();
  });

  // 【補足】メインモデルが既に選択されていれば初期化前でも Auto の要件チェックを行い、判定用分類器（classifier: 'jev'）の要件を満たさない場合は制限されることを確認する【推測: jev は Auto 判定用の分類方式の 1 つ】。
  // config.permission! の `!` は「null/undefined ではない」と TypeScript に伝える非 null アサーション。
  it('checks configured Auto requirements if a main model is already selected', () => {
    const config = setup();
    vi.mocked(config.getModel).mockReturnValue('main-model');
    vi.spyOn(config.permission!, 'getAutoJudgmentSettings').mockReturnValue({ classifier: 'jev' });
    vi.spyOn(config.permission!, 'isAutoModeJevEnabled').mockReturnValue(true);
    expect(config.getPermissionModeRestriction('auto')).toBe(AUTO_MODE_UNSUPPORTED_MESSAGE);
  });

  // 【補足】管理ポリシーによる制限は、モデルの準備状況に関係なく最初から返されることを確認する。
  it.each(['auto', 'yolo'] as const)('keeps managed %s restrictions before model readiness', mode => {
    expect(setup([mode]).getPermissionModeRestriction(mode)).toBe('Host policy restriction');
  });

  // 【補足】管理ポリシーで制限されたモードでも「選択すること」自体は許され（例外にならない）、制限は別途参照できる。
  // 実際のツール実行が許可されるかは制限に従う（選択と実行許可を分けている）。
  it.each(['auto', 'yolo'] as const)('permits selecting managed restricted %s without permitting execution', (mode) => {
    const config = setup([mode]);
    vi.mocked(config.getModel).mockReturnValue('main-model');
    expect(() => config.setPermissionMode(mode)).not.toThrow();
    expect(config.getPermissionMode()).toBe(mode);
    expect(config.getPermissionModeRestriction(mode)).toBe('Host policy restriction');
  });

  // 【補足】ローカル設定で YOLO が禁止されている場合は、選択自体を拒否する（管理ポリシーの制限とは扱いが異なる）ことを確認する。
  it('still rejects selecting locally disabled YOLO', () => {
    const config = setup([], true);
    expect(() => config.setPermissionMode('yolo')).toThrow(BYPASS_PERMISSIONS_DISABLED_MESSAGE);
  });

  // 【補足】信頼されていないフォルダでは、権限の強いモード（Auto など）の選択を拒否することを確認する（セキュリティ上の制約）。
  it('still rejects selecting a privileged mode in an untrusted folder', () => {
    const config = setup();
    vi.mocked(config.getModel).mockReturnValue('main-model');
    vi.mocked(config.isTrustedFolder).mockReturnValue(false);
    expect(() => config.setPermissionMode('auto')).toThrow('untrusted folder');
  });

  // 【補足】初期化済みでメインモデルが無い状態で Auto を選ぶと、要件不足のエラーで拒否されることを確認する。
  it('still rejects selecting Auto without its required model', () => {
    const config = setup();
    vi.spyOn(config, 'isInitialized').mockReturnValue(true);
    expect(() => config.setPermissionMode('auto')).toThrow(AUTO_MODE_UNSUPPORTED_MESSAGE);
  });

  // 【補足】ローカルの YOLO 禁止はモデルの準備前から制限として返されることを確認する。
  it('keeps the local YOLO restriction before model readiness', () => {
    expect(setup([], true).getPermissionModeRestriction('yolo')).toBe(BYPASS_PERMISSIONS_DISABLED_MESSAGE);
  });

  // 【補足】フォルダの信頼に関する制限も、モデルの準備前から返されることを確認する。
  it('keeps the directory trust restriction before model readiness', () => {
    const config = setup();
    vi.mocked(config.isTrustedFolder).mockReturnValue(false);
    expect(config.getPermissionModeRestriction('auto')).toContain('untrusted folder');
  });
});
