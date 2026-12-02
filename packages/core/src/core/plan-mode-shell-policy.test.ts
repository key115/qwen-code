/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import type { PermissionCheckContext } from '../permissions/types.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolCallConfirmationDetails } from '../tools/tools.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import type { PlanModeShellDecision } from './plan-mode-shell-policy.js';
import {
  decoratePlanModeShellConfirmation,
  evaluatePlanModeShellPolicy,
  validatePlanModeShellApproval,
  validatePlanModeShellContext,
} from './plan-mode-shell-policy.js';

// 【補足】このファイルの役割: ./plan-mode-shell-policy.ts のユニットテスト。plan モード中のシェル系ツール
// （run_shell_command / monitor）について、次の 4 段階を検証する:
// 1. evaluatePlanModeShellPolicy: コマンドを read-only / write / unknown に分類し、判定時点の状態
//    （承認モードのリビジョン・引数・作業ディレクトリ）をスナップショットとして決定に含める
// 2. validatePlanModeShellContext: 承認待ち・実行直前に状態が変わっていれば STALE_MESSAGE を返して無効化
//    （確認と実行の間に条件が変わる TOCTOU を防ぐ）。権限ルールの再評価が deny/例外なら安全側で無効化
// 3. decoratePlanModeShellConfirmation: 確認ダイアログに警告を追加し「常に許可」等の永続承認を隠す
// 4. validatePlanModeShellApproval: 「今回 1 回だけ許可（ProceedOnce）」かつ内容無変更の承認のみ受理する
// 呼び出し元は ./coreToolScheduler.ts と packages/cli/src/acp-integration/session/Session.ts。

// 【補足】実装側の非公開定数と同じ文言を期待値として持つ（モデル/ユーザーに見える文言の固定化）。
const UNKNOWN_WARNING =
  'Plan mode could not determine whether this shell command is read-only. Approval applies only to this exact invocation once; it may modify system state, and Plan mode will remain active.';
const STALE_MESSAGE =
  'Plan-mode shell approval is no longer valid because the mode, permission policy, or exact invocation changed. Submit a new tool call.';

// 【補足】`satisfies PermissionCheckContext` は「型に適合するかをチェックするが、推論される型は
// リテラルのまま保つ」TypeScript 4.9 の演算子（`as` のような強制キャストではない）。
function createContext(toolName: string, command: string) {
  return {
    toolName,
    command,
    toolParams: { command },
  } satisfies PermissionCheckContext;
}

// 【補足】Config のスタブ。既定は承認モード PLAN・リビジョン 7・作業ディレクトリ '/workspace'・
// PermissionManager 無し。targetDir を関数で渡すことで、テスト途中で作業ディレクトリを変えられる。
function createConfig(
  options: {
    mode?: ApprovalMode;
    revision?: number;
    targetDir?: () => string;
    permissionManager?: Partial<PermissionManager>;
  } = {},
): Config {
  return {
    getApprovalMode: vi.fn(() => options.mode ?? ApprovalMode.PLAN),
    getApprovalModeRevision: vi.fn(() => options.revision ?? 7),
    getTargetDir: vi.fn(() => options.targetDir?.() ?? '/workspace'),
    getPermissionManager: vi.fn(() =>
      options.permissionManager
        ? (options.permissionManager as PermissionManager)
        : undefined,
    ),
  } as unknown as Config;
}

// 【補足】evaluatePlanModeShellPolicy の呼び出しヘルパー。requestArgs（モデルが送った生の引数）と
// invocationParams（ツール側で正規化された引数）を個別に上書きできる。
async function evaluate(
  command: string,
  options: {
    toolName?: string;
    config?: Config;
    requestArgs?: Record<string, unknown>;
    invocationParams?: Record<string, unknown>;
    signal?: AbortSignal;
  } = {},
) {
  const toolName = options.toolName ?? ToolNames.SHELL;
  const requestArgs = options.requestArgs ?? { command };
  const invocationParams = options.invocationParams ?? { command };
  return evaluatePlanModeShellPolicy({
    config: options.config ?? createConfig(),
    toolName,
    requestArgs,
    invocationParams,
    permissionContext: createContext(toolName, command),
    signal: options.signal ?? new AbortController().signal,
  });
}

/** Re-validates `decision` for `command`, with fresh signal and args unless given. （`command` について `decision` を再検証する。指定が無ければ新しいシグナルと引数を使う） */
function validateContext(
  config: Config,
  decision: PlanModeShellDecision,
  command: string,
  options: {
    requestArgs?: Record<string, unknown>;
    invocationParams?: Record<string, unknown>;
    signal?: AbortSignal;
  } = {},
) {
  return validatePlanModeShellContext({
    config,
    decision,
    requestArgs: options.requestArgs ?? { command },
    invocationParams: options.invocationParams ?? { command },
    signal: options.signal ?? new AbortController().signal,
  });
}

// 【補足】PermissionManager.evaluate だけを差し替えた Config を作る（権限ルールの再評価結果を制御するため）。
// `PermissionManager['evaluate']` はインデックスアクセス型で、メソッドの型を取り出している。
const permissionConfig = (evaluatePermission: PermissionManager['evaluate']) =>
  createConfig({ permissionManager: { evaluate: evaluatePermission } });

function execConfirmation(): ToolCallConfirmationDetails {
  return {
    type: 'exec',
    title: 'Confirm shell',
    command: "python -c 'print(1)'",
    rootCommand: 'python',
    warnings: ['existing warning'],
    onConfirm: vi.fn(),
  };
}

describe('plan-mode shell policy', () => {
  // 【補足】代表的な 3 分類: git status は読み取り専用、touch は書き込み、任意コードを実行できる
  // python -c は内容を解析できないので unknown。`as const` でタプルの要素をリテラル型に固定している。
  it.each([
    ['git status', 'read-only'],
    ['touch changed.txt', 'write'],
    ["python -c 'print(1)'", 'unknown'],
  ] as const)('classifies %s as %s', async (command, expected) => {
    await expect(evaluate(command)).resolves.toMatchObject({
      classification: expected,
      rawCommand: command,
    });
  });

  // 【補足】monitor ツールでは `/bin/bash -c '...'` ラッパーを剥がした中身（safetyCommand）を分類する。
  // ラッパー自体（bash）で判定すると、中身に関わらず unknown になってしまうため。
  it('classifies monitor safetyCommand rather than the wrapper', async () => {
    await expect(
      evaluate("/bin/bash -c 'git status &' ignored", {
        toolName: ToolNames.MONITOR,
      }),
    ).resolves.toMatchObject({ classification: 'read-only' });
    await expect(
      evaluate("/bin/bash -c 'python script.py &' ignored", {
        toolName: ToolNames.MONITOR,
      }),
    ).resolves.toMatchObject({ classification: 'unknown' });
  });

  it('does not apply outside Plan mode or to non-shell tools', async () => {
    await expect(
      evaluate('git status', {
        config: createConfig({ mode: ApprovalMode.DEFAULT }),
      }),
    ).resolves.toEqual({ classification: 'not-applicable' });
    await expect(
      evaluate('git status', { toolName: ToolNames.READ_FILE }),
    ).resolves.toEqual({ classification: 'not-applicable' });
  });

  // 【補足】分類処理と中断シグナルを競争（race）させ、既に中断済みなら 'aborted' で reject されること。
  it('races classification with abort', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      evaluate('git status', { signal: controller.signal }),
    ).rejects.toThrow('aborted');
  });

  // 【補足】(1) モードが一度 DEFAULT に変わって PLAN に戻った場合、見た目のモードは同じでもリビジョン番号が
  // 進むので無効になる。(2) モデルの生引数（requestArgs）または正規化後の引数（invocationParams）の
  // どちらかが判定時と異なれば無効になる。
  it('invalidates mode revisions and exact request or invocation changes', async () => {
    let mode = ApprovalMode.PLAN;
    let revision = 3;
    const config = {
      getApprovalMode: () => mode,
      getApprovalModeRevision: () => revision,
      getTargetDir: () => '/workspace',
      getPermissionManager: () => undefined,
    } as unknown as Config;
    const decision = await evaluate('git status', { config });
    const signal = new AbortController().signal;

    await expect(
      validateContext(config, decision, 'git status', { signal }),
    ).resolves.toBeUndefined();

    mode = ApprovalMode.DEFAULT;
    revision++;
    mode = ApprovalMode.PLAN;
    revision++;
    await expect(
      validateContext(config, decision, 'git status', { signal }),
    ).resolves.toBe(STALE_MESSAGE);

    const freshDecision = await evaluate('git status', { config });
    await expect(
      validateContext(config, freshDecision, 'git status', {
        requestArgs: { command: 'git diff' },
        signal,
      }),
    ).resolves.toBe(STALE_MESSAGE);
    await expect(
      validateContext(config, freshDecision, 'git status', {
        invocationParams: { command: 'git diff' },
        signal,
      }),
    ).resolves.toBe(STALE_MESSAGE);
  });

  // 【補足】directory 引数を省略したコマンドは、その時点のプロジェクトディレクトリ（ambient cwd）で
  // 判定されるため、後でディレクトリが変われば無効化する。一方 directory を明示した場合は、
  // プロジェクトディレクトリが変わっても判定結果は変わらないので有効のまま。
  it('binds ambient working directory without invalidating explicit directories', async () => {
    let targetDir = '/workspace/one';
    const config = createConfig({ targetDir: () => targetDir });
    const signal = new AbortController().signal;
    const ambientDecision = await evaluate("python -c 'print(1)'", {
      config,
    });

    targetDir = '/workspace/two';
    await expect(
      validateContext(config, ambientDecision, "python -c 'print(1)'", {
        signal,
      }),
    ).resolves.toBe(STALE_MESSAGE);

    const explicitArgs = {
      command: "python -c 'print(1)'",
      directory: '/workspace/fixed',
    };
    const explicit = {
      requestArgs: explicitArgs,
      invocationParams: explicitArgs,
    };
    const explicitDecision = await evaluate(explicitArgs.command, {
      config,
      ...explicit,
    });
    targetDir = '/workspace/three';
    await expect(
      validateContext(config, explicitDecision, explicitArgs.command, {
        ...explicit,
        signal,
      }),
    ).resolves.toBeUndefined();
  });

  // 【補足】承認待ちの間に権限ルールが変わって deny になった場合や、再評価が例外を投げた場合は、
  // 安全側（フェイルクローズ）で承認を無効にする。
  it('fails closed when current permission rules deny or throw', async () => {
    const denyConfig = permissionConfig(vi.fn().mockResolvedValue('deny'));
    const denyDecision = await evaluate('git status', { config: denyConfig });
    await expect(
      validateContext(denyConfig, denyDecision, 'git status'),
    ).resolves.toBe(STALE_MESSAGE);

    const errorConfig = permissionConfig(
      vi.fn().mockRejectedValue(new Error()),
    );
    const errorDecision = await evaluate('git status', {
      config: errorConfig,
    });
    await expect(
      validateContext(errorConfig, errorDecision, 'git status'),
    ).resolves.toBe(STALE_MESSAGE);
  });

  it.each(['allow', 'ask', 'default'] as const)(
    'keeps the selected route when permission recheck returns %s',
    async (permission) => {
      const config = permissionConfig(vi.fn().mockResolvedValue(permission));
      const decision = await evaluate('git status', { config });

      await expect(
        validateContext(config, decision, 'git status'),
      ).resolves.toBeUndefined();
    },
  );

  // 【補足】再評価では、判定時に固定（frozen）した cwd とツール引数を PermissionManager に渡すこと。
  // ディレクトリやパラメーターに依存する deny ルール（virtual deny）を正しく照合するために必要。
  it('rechecks the frozen cwd and tool params needed by virtual denies', async () => {
    const evaluatePermission = vi.fn().mockResolvedValue('deny');
    const config = permissionConfig(evaluatePermission);
    const args = {
      requestArgs: { command: 'git status' },
      invocationParams: { command: 'git status', directory: '/workspace' },
    };
    const decision = await evaluate('git status', { config, ...args });

    await expect(
      validateContext(config, decision, 'git status', args),
    ).resolves.toBe(STALE_MESSAGE);
    expect(evaluatePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: ToolNames.SHELL,
        command: 'git status',
        cwd: '/workspace',
        toolParams: args.invocationParams,
      }),
    );
  });

  // 【補足】権限評価が同期的に中断を起こしつつ reject した場合でも、未処理の Promise 拒否
  // （unhandled rejection）を残さず、'aborted' として呼び出し元に返し、評価は 1 回だけ行われること。
  it('owns a permission rejection when evaluation synchronously aborts', async () => {
    const controller = new AbortController();
    const evaluatePermission = vi.fn(() => {
      controller.abort();
      return Promise.reject(new Error('late permission rejection'));
    });
    const config = permissionConfig(evaluatePermission);
    const decision = await evaluate('git status', { config });

    await expect(
      validateContext(config, decision, 'git status', {
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted');
    expect(evaluatePermission).toHaveBeenCalledOnce();
  });

  // 【補足】unknown 判定のとき、確認ダイアログに UNKNOWN_WARNING を追加し「常に許可」を隠す。
  // 2 回適用しても警告が重複しない（冪等: idempotent）こと。edit 型の確認では、さらに「修正」ボタンや
  // IDE の差分表示も無効にし、実行される正確なシェルコマンドを警告として示すことを検証する。
  it('decorates unknown exec and edit confirmations idempotently', async () => {
    const decision = await evaluate("python -c 'print(1)'");
    const once = decoratePlanModeShellConfirmation(
      decision,
      execConfirmation(),
    );
    const twice = decoratePlanModeShellConfirmation(decision, once);
    expect(twice).toMatchObject({ hideAlwaysAllow: true });
    if (twice.type === 'exec') {
      expect(twice.warnings).toEqual(['existing warning', UNKNOWN_WARNING]);
    }

    const edit = decoratePlanModeShellConfirmation(decision, {
      type: 'edit',
      title: 'Confirm edit',
      fileName: 'a.txt',
      filePath: '/tmp/a.txt',
      fileDiff: 'diff',
      originalContent: '',
      newContent: 'x',
      onConfirm: vi.fn(),
    });
    expect(edit).toMatchObject({
      hideAlwaysAllow: true,
      hideModify: true,
      skipIdeDiff: true,
      warnings: [
        UNKNOWN_WARNING,
        "Exact shell command: `python -c 'print(1)'`",
      ],
    });
  });

  // 【補足】read-only でも確認が出る場合（権限ルールの ask など）、plan モード中の承認は永続化させない。
  it('hides persistent approval for read-only shell prompts', async () => {
    const decision = await evaluate('git status');
    expect(
      decoratePlanModeShellConfirmation(decision, execConfirmation()),
    ).toMatchObject({ hideAlwaysAllow: true });
  });

  // 【補足】unknown のコマンドを info 型など想定外の確認 UI で承認させることはできないので例外にする。
  it('rejects unsupported unknown confirmation surfaces', async () => {
    const decision = await evaluate("python -c 'print(1)'");
    expect(() =>
      decoratePlanModeShellConfirmation(decision, {
        type: 'info',
        title: 'Unexpected',
        prompt: 'Unexpected',
        onConfirm: vi.fn(),
      }),
    ).toThrow('no approval surface is available');
  });

  // 【補足】受理されるのは ProceedOnce かつ updatedInput がコマンドと同一の場合のみで、その際 payload
  // （permissionRules など）は破棄される（ルールとして保存されない）。以下はすべて Cancel + STALE_MESSAGE:
  // - プロジェクトへの「常に許可」
  // - ユーザーがコマンドを別の内容（touch changed.txt）に書き換えた承認
  // - 編集内容（newContent）を差し替えた承認
  it('accepts only exact one-off approval and clears its payload', async () => {
    const config = createConfig();
    const decision = await evaluate("python -c 'print(1)'", { config });
    const base = {
      config,
      decision,
      requestArgs: { command: "python -c 'print(1)'" },
      invocationParams: { command: "python -c 'print(1)'" },
      signal: new AbortController().signal,
    };

    await expect(
      validatePlanModeShellApproval({
        ...base,
        outcome: ToolConfirmationOutcome.ProceedOnce,
        payload: {
          updatedInput: { command: "python -c 'print(1)'" },
          permissionRules: ['Bash(python:*)'],
        },
      }),
    ).resolves.toEqual({ outcome: ToolConfirmationOutcome.ProceedOnce });

    for (const input of [
      {
        outcome: ToolConfirmationOutcome.ProceedAlwaysProject,
      },
      {
        outcome: ToolConfirmationOutcome.ProceedOnce,
        payload: { updatedInput: { command: 'touch changed.txt' } },
      },
      {
        outcome: ToolConfirmationOutcome.ProceedOnce,
        payload: { newContent: 'changed' },
      },
    ]) {
      await expect(
        validatePlanModeShellApproval({ ...base, ...input }),
      ).resolves.toEqual({
        outcome: ToolConfirmationOutcome.Cancel,
        payload: { cancelMessage: STALE_MESSAGE },
      });
    }
  });

  // 【補足】シグナルが既に中断済みでも、ホストからの Cancel とそのメッセージはそのまま保たれること
  // （STALE_MESSAGE に置き換えたり例外にしたりしない）。
  it('preserves cancellation after the approval signal is aborted', async () => {
    const config = createConfig();
    const decision = await evaluate("python -c 'print(1)'", { config });
    const abortController = new AbortController();
    abortController.abort();

    await expect(
      validatePlanModeShellApproval({
        config,
        decision,
        requestArgs: { command: "python -c 'print(1)'" },
        invocationParams: { command: "python -c 'print(1)'" },
        signal: abortController.signal,
        outcome: ToolConfirmationOutcome.Cancel,
        payload: { cancelMessage: 'Host cancelled approval' },
      }),
    ).resolves.toEqual({
      outcome: ToolConfirmationOutcome.Cancel,
      payload: { cancelMessage: 'Host cancelled approval' },
    });
  });
});
