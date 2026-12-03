/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 管理ポリシー（managed policy: 組織やホストアプリが配布する権限ポリシー）がある環境で、
// Config（./config.ts）の起動処理が権限モード 'auto'（自動承認）/ 'yolo'（全承認）をどう扱うかを検証するテスト。
// ポイントは「ポリシーの初回スナップショット（whenReady）が届くまで起動を待ち、その結果モードが制限されても起動時のモード選択自体は拒否しない」こと。
// 制限は getPermissionModeRestriction() で参照でき、UI 側が警告表示などに使う【推測】。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from './config.js';
import { DEFAULT_CONFIG_PARAMETERS } from '../test-utils/config.js';
import {
  PermissionManager,
  createPermissionModes,
} from '../permissions/manager/permission-manager.js';

// 【補足】テストで作った Config と PermissionManager を記録し、afterEach でまとめて破棄する。
const configs: Config[] = [];
const managers: PermissionManager[] = [];

// 【補足】テスト環境を組み立てるヘルパー。
// - policy: 管理ポリシーのスタブ。ルールは空、disable() を呼ぶとモード制限メッセージを返すようになる。whenReady を渡すと非同期の準備待ちを持つ
//   （スプレッド構文 `...(条件 ? {...} : {})` は条件付きでプロパティを追加する書き方）
// - Manager: PermissionManager を継承し、initialize() でスタブのポリシーを差し込むテスト用サブクラス（override は親メソッドの上書きを明示する TS の修飾子）
// - storage.initialize を 'storage reached' で失敗させることで、「起動処理がポリシー待ちを抜けてストレージ初期化まで進んだか」を検出する目印にしている
function setup(mode: 'auto' | 'yolo', whenReady?: () => Promise<void>) {
  let disabled = false;
  const policy = {
    getRules: () => ({ allow: {}, deny: {}, ask: {} }),
    getModeRestriction: () =>
      disabled ? { message: 'Host policy disabled this mode' } : undefined,
    ...(whenReady ? { whenReady: vi.fn(whenReady) } : {}),
    dispose: () => {},
  };
  class Manager extends PermissionManager {
    override initialize() {
      super.initialize();
      this.managedPolicy = policy;
      this.modes = createPermissionModes(policy);
    }
  }
  const manager = new Manager();
  manager.initialize();
  managers.push(manager);
  const config = new Config({
    ...DEFAULT_CONFIG_PARAMETERS,
    permissionMode: mode,
    permissionManager: manager,
  });
  configs.push(config);
  vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
  vi.spyOn(config, 'getModel').mockReturnValue('');
  const storage = vi
    .spyOn(config.storage, 'initialize')
    .mockRejectedValue(new Error('storage reached'));
  return {
    config,
    policy,
    storage,
    disable: () => {
      disabled = true;
    },
  };
}

afterEach(async () => {
  for (const config of configs.splice(0)) await config.dispose();
  for (const manager of managers.splice(0)) manager.dispose();
  vi.restoreAllMocks();
});

// 【補足】describe.each で 'auto' と 'yolo' の両モードについて同じテスト群を実行する。
describe.each(['auto', 'yolo'] as const)('managed %s startup', (mode) => {
  // 【補足】対話モード（initializeForInteractiveStartup）とヘッドレスモード（initialize）の両方で:
  // 1. 起動するとポリシーの whenReady() を 1 回呼び、完了するまでストレージ初期化に進まない
  // 2. 待っている間にポリシーがモードを無効化し、その後 whenReady() が完了する
  // 3. 起動処理はストレージ初期化まで進み（目印のエラーで終わる）、モード自体は選択されたまま、制限メッセージが参照できる
  // `void initialization.catch(() => {})` は、後で検証するまでの間に「未処理の Promise 拒否」警告が出ないようにするための書き方。
  // finally で必ず finish() を呼び、テスト失敗時にも待ち状態の Promise を残さない。
  it.each(['interactive', 'headless'] as const)(
    'waits for the initial snapshot without rejecting %s mode selection',
    async (entry) => {
      let finish!: () => void;
      const ready = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const state = setup(mode, () => ready);
      const initialization =
        entry === 'interactive'
          ? state.config.initializeForInteractiveStartup()
          : state.config.initialize();
      void initialization.catch(() => {});
      try {
        await Promise.resolve();
        expect(state.policy.whenReady).toHaveBeenCalledOnce();
        expect(state.storage).not.toHaveBeenCalled();
        state.disable();
        finish();
        await expect(initialization).rejects.toThrow('storage reached');
        expect(state.storage).toHaveBeenCalledOnce();
        expect(state.config.getPermissionMode()).toBe(mode);
        expect(state.config.getPermissionModeRestriction(mode)).toBe(
          'Host policy disabled this mode',
        );
      } finally {
        finish();
      }
    },
  );

  // 【補足】制限が最初から分かっている場合でも、initPermission() でのモード選択は例外にならず、モードは保持され制限が参照できることを確認する。
  it('allows selecting a mode when the managed restriction is already known', () => {
    const state = setup(mode);
    state.disable();
    expect(() => state.config.initPermission()).not.toThrow();
    expect(state.config.getPermissionMode()).toBe(mode);
    expect(state.config.getPermissionModeRestriction(mode)).toBe(
      'Host policy disabled this mode',
    );
  });

  // 【補足】初回の読み取りでポリシーが何も制限していなければ、制限を勝手に作らず通常どおり起動が進むことを確認する。
  it('does not invent a restriction when the first read has no policy', async () => {
    const state = setup(mode, async () => {});
    await expect(state.config.initialize()).rejects.toThrow('storage reached');
    expect(state.storage).toHaveBeenCalledOnce();
  });

  // 【補足】whenReady() を持たない静的なポリシーでも、待たずに通常どおり起動できることを確認する。
  it('preserves startup for a static policy without a readiness method', async () => {
    const state = setup(mode);
    await expect(state.config.initialize()).rejects.toThrow('storage reached');
    expect(state.storage).toHaveBeenCalledOnce();
  });
});
