/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  PermissionManager,
  createPermissionModes,
} from './permission-manager.js';

// 【補足】このファイルの役割: 管理ポリシー（ManagedPolicy、組織の管理者が配布する権限ポリシー）の「準備完了」待ちと、
// SessionPermissionManager のツール判定入口（check / checkWithChecker）との順序関係を検証するテスト。
// managedPolicy.whenReady() は「ポリシーの初回読み込みが終わるまで待つ Promise」を返す任意メソッドで、
// session-permission-manager.ts の check()/checkWithChecker() は判定前にこれを await する。
// 検証したいこと:
//   1. whenReady が無い（静的なポリシー）場合は待たずに即座に判定を始める（不要な非同期待ちを増やさない）
//   2. whenReady がある場合、初回読み込みが終わる前のツール呼び出しでも、読み込み後のポリシーで判定される
//      （読み込み前の「空ポリシー」で許可してしまう抜け穴を防ぐ）
// 各テストでは PermissionManager をサブクラス化し、initialize() で managedPolicy と modes を差し替える。

describe('managed policy readiness at tool entry', () => {
  // 【補足】whenReady を持たないポリシーでは、check()/checkWithChecker() を呼んだ直後（await する前）に
  // もうモード制限の読み取り（getModeRestriction）が行われていることを検証する。
  // async 関数は最初の await までは同期的に実行されるので、待ちが無ければ呼び出し直後に readRestriction が呼ばれている。
  it.each(['check', 'checkWithChecker'] as const)(
    'preserves immediate local checks without a dynamic policy in %s',
    async (entry) => {
      const readRestriction = vi.fn(() => undefined);
      class Manager extends PermissionManager {
        override initialize() {
          super.initialize();
          this.managedPolicy = {
            getRules: () => ({ allow: {}, deny: {}, ask: {} }),
            getModeRestriction: readRestriction,
            dispose: () => {},
          };
          this.modes = createPermissionModes(this.managedPolicy);
        }
      }
      const manager = new Manager();
      manager.initialize();
      const checker = { check: () => ({ kind: 'allow' as const }) };
      manager.registerChecker('Probe', checker);
      const session = manager.createSessionPermissionManager({
        getSessionId: () => 'static-policy',
        getWorkingDir: () => '/tmp',
        flagSettings: {
          initialMode: 'yolo',
          rules: { allow: {}, deny: {}, ask: {} },
          additionalDirectories: [],
        },
      });
      try {
        const request = { toolName: 'Probe', toolUseId: 'static', input: {} };
        const decision =
          entry === 'check'
            ? session.check(request)
            : session.checkWithChecker(request, checker);
        // 【補足】expect が先に失敗した場合でも「未処理の Promise 拒否（unhandled rejection）」にならないよう、
        // 空の catch を付けておく。`void` は戻り値を意図的に捨てる書き方（lint 対策）。
        void decision.catch(() => {});
        expect(readRestriction).toHaveBeenCalled();
        expect(await decision).toMatchObject({ kind: 'allow' });
      } finally {
        await session.dispose();
        manager.dispose();
      }
    },
  );

  // 【補足】ポリシー読み込み中に呼ばれた Read の判定が、読み込み完了後の管理ルール（policySettings の deny: Read）で
  // 拒否されることを検証する。ユーザー設定には allow: Read があり、モードも yolo だが、管理ルールの deny が優先される。
  // 手順:
  //   1. ready（未解決の Promise）を whenReady として返す → check() は待ち状態になる
  //   2. restricted = true にしてから finish() で ready を解決 → 待っていた判定は最新のルールを読んで deny
  //   3. restricted = false に戻すと、次の判定は allow（ルールは判定時に毎回読み直される）
  // `let finish!: () => void` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('applies managed command rules from the first read before local allow rules', async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let restricted = false;
    class Manager extends PermissionManager {
      override initialize() {
        super.initialize();
        this.managedPolicy = {
          whenReady: () => ready,
          getRules: () => ({
            allow: {},
            deny: { policySettings: restricted ? ['Read'] : [] },
            ask: {},
          }),
          getModeRestriction: () => undefined,
          dispose: () => {},
        };
        this.modes = createPermissionModes(this.managedPolicy);
      }
    }
    const manager = new Manager();
    manager.initialize();
    const session = manager.createSessionPermissionManager({
      getSessionId: () => 'managed-rule-first-read',
      getWorkingDir: () => '/tmp',
      flagSettings: {
        initialMode: 'yolo',
        rules: { allow: { userSettings: ['Read'] }, deny: {}, ask: {} },
        additionalDirectories: [],
      },
    });
    try {
      const request = {
        toolName: 'Read',
        toolUseId: 'read',
        input: { file_path: '/tmp/readiness.txt' },
      };
      const decision = session.check(request);
      restricted = true;
      finish();
      expect(await decision).toMatchObject({ kind: 'deny' });
      restricted = false;
      expect(await session.check(request)).toMatchObject({ kind: 'allow' });
    } finally {
      finish();
      await session.dispose();
      manager.dispose();
    }
  });

  // 【補足】auto / yolo モードで、ポリシー読み込み前に呼ばれた判定がツールのチェッカーを実行せずに待つこと、
  // そして読み込み後にモード制限（ここでは 'Host policy restriction'）が見つかればチェッカーを呼ばずに deny することを検証する。
  // ordinary（通常の check）と custom（checkWithChecker）の両方の入口で whenReady が 1 回ずつ（計 2 回）呼ばれる。
  // 制限を外した後の判定では、チェッカーがちょうど 1 回実行されて allow になる。
  it.each(['auto', 'yolo'] as const)(
    'waits for the first policy before checking tools in %s',
    async (mode) => {
      let finish!: () => void;
      const ready = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let disabled = false;
      const policy = {
        whenReady: vi.fn(() => ready),
        getRules: () => ({ allow: {}, deny: {}, ask: {} }),
        getModeRestriction: () =>
          disabled ? { message: 'Host policy restriction' } : undefined,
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
      const check = vi.fn(() => ({ kind: 'allow' as const }));
      manager.registerChecker('Probe', { check });
      const session = manager.createSessionPermissionManager({
        getSessionId: () => 'policy-readiness',
        getWorkingDir: () => '/tmp',
        flagSettings: {
          initialMode: mode,
          rules: { allow: {}, deny: {}, ask: {} },
          additionalDirectories: [],
        },
      });
      const request = { toolName: 'Probe', toolUseId: 'probe', input: {} };
      try {
        const ordinary = session.check(request);
        const custom = session.checkWithChecker(request, { check });
        expect(policy.whenReady).toHaveBeenCalledTimes(2);
        expect(check).not.toHaveBeenCalled();
        disabled = true;
        finish();
        expect(await ordinary).toMatchObject({
          kind: 'deny',
          reason: { message: 'Host policy restriction' },
        });
        expect(await custom).toMatchObject({
          kind: 'deny',
          reason: { message: 'Host policy restriction' },
        });
        expect(check).not.toHaveBeenCalled();
        disabled = false;
        expect(await session.check(request)).toMatchObject({ kind: 'allow' });
        expect(check).toHaveBeenCalledOnce();
      } finally {
        finish();
        await session.dispose();
        manager.dispose();
      }
    },
  );
});
