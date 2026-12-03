/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 单次调用覆盖（override）合并的测试：既测纯粹的合并/差异辅助函数，也测它们经由
 * `checkPermission` 表现出的行为——给了的字段被钉住、无视它自己的 setter；没给的
 * 字段跟随对象状态、setter 一改就重跑自检。
 *
 * 本文件会 import 内部模块 snapshot.js 的 mergeSnapshot/configDiffers——这两个
 * 辅助函数的签名在重写中保持原样，因此用例无需改动。
 *
 * 日本語
 * 1 回の呼び出し単位の上書き（override）マージのテスト。純粋なマージ/差分ヘルパー関数そのものと、
 * それらが `checkPermission` を通して示す振る舞いの両方を検証する。上書きで与えたフィールドは固定（pin）され、
 * そのフィールドの setter を無視する。与えなかったフィールドはオブジェクトの状態に追従し、setter で変われば自己再チェックを走らせる。
 *
 * このファイルは内部モジュール snapshot.js の mergeSnapshot/configDiffers を import する。この 2 つのヘルパーの
 * シグネチャは書き直しの際にもそのまま保たれたので、テストケースは変更不要だった。
 * 【注意: 実装との差異】実際の import 元は snapshot.js ではなく config-snapshot.js である。
 *
 * 【補足】背景: 権限チェック（check）には、呼び出し単位で権限モード・ルール・askHandler などを差し替える
 * override を渡せる（例: サブエージェントや特定ツール呼び出しだけ別モードで判定したい場合）。
 * 確認（ask）の待機中に設定が変わると再チェックが走るが、override で固定した項目の変更では再チェックしない。
 */

import { describe, expect, it, vi } from 'vitest';
import { createIsolatedPermissionSession } from '../../../../test-utils/config.js';
import { checkWithOverride } from '../../../../test-utils/config.js';
import type { SessionPermissionManager } from '../../session-permission-manager.js';
import {
  configDiffers,
  mergeSnapshot,
  type ConfigSnapshot,
} from '../config-snapshot.js';
import type {
  CheckPermissionOptions,
  PermissionDecision,
  PermissionOptions,
  PermissionRequest,
  PermissionRules,
  PreToolUseHookVerdict,
  ToolCheckContext,
  ToolCheckResult,
  ToolPermissionChecker,
} from '../index.js';
import type { ToolPermissionReason } from '../../../../tools/tool-checkers/checker-reasons.js';

// 【補足】判定理由の型の短い別名。
type Reason = ToolPermissionReason;

// 【補足】テスト用の権限モジュール型。SessionPermissionManager から check / setAskHandler を除き（Omit）、
// 第 2 引数に override を受け取れる check を追加したもの。
type ContractModule = Omit<
  SessionPermissionManager,
  'check' | 'setAskHandler'
> & {
  check(
    request: PermissionRequest,
    override?: CheckPermissionOptions<Reason>,
  ): Promise<PermissionDecision<Reason>>;
};

// 【補足】他と隔離された権限セッションを作り、Proxy（Java の動的プロキシに相当）で包む。
// check へのアクセスだけを checkWithOverride（override 付きのチェック）に差し替え、他のメソッドは
// 元オブジェクトに this を束縛（bind）して返す。これで module.check(request, override) という形で呼べる。
function createContractModule(
  options: PermissionOptions<Reason>,
): ContractModule {
  const session = createIsolatedPermissionSession(
    options as unknown as PermissionOptions<ToolPermissionReason>,
  );
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === 'check') {
        return (request: PermissionRequest, override?: CheckPermissionOptions<Reason>) =>
          checkWithOverride(
            target,
            request,
            override as CheckPermissionOptions<ToolPermissionReason> | undefined,
          ) as unknown as Promise<PermissionDecision<Reason>>;
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as ContractModule;
}

// ---------------------------------------------------------------------------
// Fixtures
// （テスト用の共通データ・ヘルパー）
// ---------------------------------------------------------------------------

function emptyRules(): PermissionRules {
  return { allow: {}, deny: {}, ask: {} };
}

// 【補足】関数 1 つからツール権限チェッカーを作るヘルパー。
function checker(
  impl: (
    input: Record<string, unknown>,
    ctx: ToolCheckContext<Reason>,
  ) => ToolCheckResult<Reason> | Promise<ToolCheckResult<Reason>>,
): ToolPermissionChecker<Reason> {
  return { check: impl };
}

// 【補足】現在の（live）設定スナップショットの例。Default モード・空ルール・/repo・追加ディレクトリ 1 つ。
function liveSnapshot(): ConfigSnapshot {
  return {
    permissionMode: 'default',
    rules: emptyRules(),
    cwd: '/repo',
    additionalDirectories: ['/repo/a'],
    toolCheckVersion: 0,
  };
}

// 【補足】setTimeout(0) で 1 回イベントループを回し、非同期の check が ask 待ちに入るのを待つ。
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------------------
// mergeSnapshot
// 【補足】現在の設定スナップショットに override を重ねる関数のテスト。
// ---------------------------------------------------------------------------

describe('mergeSnapshot', () => {
  // 【補足】override が無ければ live をそのまま（同一参照で）返す。
  it('returns the live snapshot untouched when there is no override', () => {
    const live = liveSnapshot();
    const merged = mergeSnapshot(live, undefined);
    expect(merged).toBe(live);
  });

  // 【補足】override が与えたフィールドだけ置き換え、残りは live と同じ参照を保つ。
  it('replaces only the fields the override supplies', () => {
    const live = liveSnapshot();
    const pinnedRules = emptyRules();
    const override: CheckPermissionOptions<Reason> = {
      permissionMode: 'auto',
      rules: pinnedRules,
    };

    const merged = mergeSnapshot(live, override);

    // Supplied fields take the override value.
    // （与えたフィールドは override の値になる）
    expect(merged.permissionMode).toBe('auto');
    expect(merged.rules).toBe(pinnedRules);
    // Omitted fields keep the live reference.
    // （省略したフィールドは live の参照のまま）
    expect(merged.cwd).toBe(live.cwd);
    expect(merged.additionalDirectories).toBe(live.additionalDirectories);
  });

  // 【補足】空の override（{}）なら、live の値をそのまま持つ別オブジェクト（コピー）になる。
  it('treats an all-empty override as a plain copy of the live values', () => {
    const live = liveSnapshot();
    const merged = mergeSnapshot(live, {});

    expect(merged).not.toBe(live);
    expect(merged.permissionMode).toBe(live.permissionMode);
    expect(merged.rules).toBe(live.rules);
  });

  // 【補足】PreToolUse フック（ツール実行前フック）の判定は override でのみ渡され、オブジェクト状態としては保持しない。
  it('pins the preToolUseHookVerdict the override supplies; omitted stays undefined', () => {
    const live = liveSnapshot();
    const verdict: PreToolUseHookVerdict = {
      behavior: 'deny',
      message: 'blocked by hook',
    };

    // 给了就钉住：合并结果携带同一引用。
    // （与えれば固定される: マージ結果は同じ参照を持つ）
    const merged = mergeSnapshot(live, { preToolUseHookVerdict: verdict });
    expect(merged.preToolUseHookVerdict).toBe(verdict);

    // 不给就是 undefined：对象状态从不持有 hook 裁决。
    // （与えなければ undefined: オブジェクト状態がフックの判定を持つことはない）
    expect(mergeSnapshot(live, {}).preToolUseHookVerdict).toBeUndefined();
    expect(mergeSnapshot(live, undefined).preToolUseHookVerdict).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// configDiffers
// 【補足】2 つのスナップショットが異なるかを、各フィールドの参照の一致（===）で判定する関数のテスト。
// 中身の深い比較はしないので、同じ内容でも新しいオブジェクトなら「変わった」とみなす。
// ---------------------------------------------------------------------------

describe('configDiffers', () => {
  // 【補足】同じ参照から作ったスナップショット同士は「差異なし」。
  it('is false for two snapshots built from the same references', () => {
    const live = liveSnapshot();
    const copy = mergeSnapshot(live, {});
    expect(configDiffers(live, copy)).toBe(false);
  });

  // 【補足】モード・ルール・追加ディレクトリ・フック判定のどれか 1 つでも参照が変われば「差異あり」。
  it('is true when any single field reference changed', () => {
    const live = liveSnapshot();

    const modeChanged = mergeSnapshot(live, { permissionMode: 'auto' });
    expect(configDiffers(live, modeChanged)).toBe(true);

    const rulesChanged = mergeSnapshot(live, { rules: emptyRules() });
    expect(configDiffers(live, rulesChanged)).toBe(true);

    const dirChanged = mergeSnapshot(live, { additionalDirectories: [] });
    expect(configDiffers(live, dirChanged)).toBe(true);

    const verdictChanged = mergeSnapshot(live, {
      preToolUseHookVerdict: { behavior: 'allow' },
    });
    expect(configDiffers(live, verdictChanged)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Partial override through checkPermission
// （checkPermission を通した部分的な override）
// ---------------------------------------------------------------------------

// 【補足】ask の待機中（askHandler が 30ms 待つ間）に setter で設定を変え、再チェックが走るかどうかを確認する。
// decision.history はその呼び出しで行われた判定の履歴で、再チェックが走ると件数が増える。
describe('partial override recheck', () => {
  // 【補足】override で permissionMode を固定した場合、setPermissionMode を呼んでも再チェック通知は来ず、履歴は 1 件のまま。
  it('pins the supplied field: its setter does not notify the pending prompt', async () => {
    const notified = vi.fn();
    const module = createContractModule({
      permissionMode: 'default',
      rules: emptyRules(),
      cwd: '/repo',
      additionalDirectories: [],
      toolCheckerMap: new Map([
        [
          'T',
          checker(() => ({
            kind: 'ask',
            reason: {
              message: 'Answer required',
              attribution: { type: 'interaction', reason: 'Collect an answer' },
            },
          })),
        ],
      ]),
      askHandler: async (ctx) => {
        ctx.onToolCheckResult(notified);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { kind: 'approved' };
      },
    });

    const override: CheckPermissionOptions<Reason> = { permissionMode: 'auto' };
    const pending = module.check(
      { toolName: 'T', input: {}, toolUseId: 'tu-1' },
      override,
    );
    await tick();

    // The pinned field's setter must not disturb this call.
    // （固定したフィールドの setter は、この呼び出しを乱してはならない）
    module.setPermissionMode('yolo');

    const decision = await pending;
    expect(notified).not.toHaveBeenCalled();
    expect(decision.history).toHaveLength(1);
  });

  // 【補足】override で省略した rules は live に追従するので、setRules で再チェックが走り履歴は 2 件になる。
  // その際も固定した permissionMode（auto）は維持される（チェッカーが見たモードが 3 回とも auto）。
  it('follows an omitted field: its setter re-runs with the pin still applied', async () => {
    const modesSeen: string[] = [];
    const module = createContractModule({
      permissionMode: 'default',
      rules: emptyRules(),
      cwd: '/repo',
      additionalDirectories: [],
      toolCheckerMap: new Map([
        [
          'T',
          checker((_input, ctx) => {
            modesSeen.push(ctx.mode);
            return { kind: 'ask', reason: { message: 'Answer required', attribution: { type: 'interaction', reason: 'Collect an answer' } } };
          }),
        ],
      ]),
      askHandler: async (ctx) => {
        ctx.onToolCheckResult(() => {});
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { kind: 'approved' };
      },
    });

    // Pin the mode, leave rules following the object state.
    // （モードは固定し、ルールはオブジェクト状態に追従させる）
    const override: CheckPermissionOptions<Reason> = { permissionMode: 'auto' };
    const pending = module.check(
      { toolName: 'T', input: {}, toolUseId: 'tu-1' },
      override,
    );
    await tick();

    // rules is omitted → this setter drives a re-run.
    // （rules は省略されている → この setter が再実行を引き起こす）
    module.setRules({ allow: { session: ['T'] }, deny: {}, ask: {} });

    const decision = await pending;
    expect(decision.history).toHaveLength(2);
    // Initial check, settings notification and final rule review all keep the pin.
    // （初回チェック、設定変更通知による再チェック、最終的なルール確認のすべてで固定が保たれる）
    expect(modesSeen).toEqual(['auto', 'auto', 'auto']);
  });

  // 【補足】override の askHandler（常に拒否）がモジュール既定の askHandler（常に承認）より優先され、結果は ask による deny になる。
  it('uses the override askHandler when the override supplies one', async () => {
    const module = createContractModule({
      permissionMode: 'default',
      rules: emptyRules(),
      cwd: '/repo',
      additionalDirectories: [],
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { message: 'Answer required', attribution: { type: 'interaction', reason: 'Collect an answer' } } }))],
      ]),
      askHandler: async () => ({ kind: 'approved' }),
    });

    const override: CheckPermissionOptions<Reason> = {
      askHandler: async () => ({ kind: 'rejected' }),
    };
    const decision = await module.check(
      { toolName: 'T', input: {}, toolUseId: 'tu-1' },
      override,
    );

    expect(decision.kind).toBe('deny');
    expect(decision.decidedBy).toBe('ask');
  });
});
