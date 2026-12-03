/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for withPermissionRequestHook — the decorator that lets a
 * PermissionRequest hook answer a prompt before any channel is asked.
 *
 * The decorator wraps a presenter, so the tests drive `present(prompt, settle)`
 * directly with a recording settle and a stub bridge, and assert on the settlement
 * and on what landed on the module.
 *
 * 日本語
 * withPermissionRequestHook の単体テスト。これは、どのチャネル（確認 UI）に尋ねるより前に、
 * PermissionRequest フックが確認に答えられるようにするデコレーター（既存処理を包んで機能を足すラッパー）である。
 *
 * デコレーターは presenter を包むので、テストは記録用の settle とスタブのブリッジを使って
 * `present(prompt, settle)` を直接呼び、決着内容と権限マネージャーに反映された内容を検証する。
 *
 * 【補足】このファイルの役割: ask-handler.ts のフック連携部分と hook-bridge.ts のテスト。
 * 「PermissionRequest フック」は、ユーザーが settings に設定する外部スクリプトで、権限確認を自動で許可/拒否できる。
 * フックの判定（verdict）とユーザーへの確認を「競争」させ、先に決着した方を採用する仕組みを検証する:
 *   - フックが allow/deny したときの決着内容、入力の書き換え、ルールの保存、中断（interrupt）
 *   - フックが意見なし・例外のときは確認 UI に任せる
 *   - 確認 UI 側が先に決着したらフックを中断（AbortSignal）し、遅れて来たフックの判定は無視する
 *   - 誰が勝ったかの記録（askFacts）、確認表示時の通知フック、バイパス不可の ask ではフックを使わないこと
 */

import { describe, it, expect, vi } from 'vitest';
import {
  withPermissionRequestHook,
  withPermissionRequestHookHandler,
  type AskPrompt,
  type AskSettlement,
  type PermissionRequestHookBridge,
  type PermissionRequestHookVerdict,
} from './ask-handler.js';
import { createAskFactsStore } from './ask-facts.js';
import { createPermissionManager } from '../../test-utils/config.js';
import {
  createPermissionRequestHookBridge,
  permissionPromptNotifier,
} from './hook-bridge.js';
import { NotificationType } from '../../hooks/types.js';
import type { Config } from '../../config/config.js';

// 【補足】テスト用の確認内容（AskPrompt）。Bash で 'ls' を実行するかどうかの確認。
function prompt(overrides?: Partial<AskPrompt>): AskPrompt {
  return {
    toolUseId: 'tool-use-1',
    toolName: 'Bash',
    input: { command: 'ls' },
    reason: {
      message: 'Allow this?',
      attribution: { type: 'other', reason: 'no rule' },
    },
    skippable: true,
    ...overrides,
  };
}

// 【補足】本物の権限マネージャー（/repo）。フックが返したルールが実際に反映されるかを確認するのに使う。
function moduleStub() {
  return createPermissionManager({
    cwd: '/repo',
    checkerDeps: {
      skill: {
        isAllowedForMainSession: () => true,
        isDisabled: () => false,
        hasOnlySafeProperties: () => false,
      },
      mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
    },
  });
}

// 【補足】フックとの橋渡し（PermissionRequestHookBridge）のスタブ。getVerdict はフック判定を返すモックで、
// verdict=undefined は「フックは意見なし」を表す。overrides で settingsWriter や onInterrupt 等を差し込める。
function bridge(
  verdict: PermissionRequestHookVerdict | undefined,
  overrides?: Partial<PermissionRequestHookBridge>,
): PermissionRequestHookBridge & {
  permission: ReturnType<typeof moduleStub>;
} {
  const permission = moduleStub();
  return {
    permission,
    // A fresh store per bridge, so a test reads only what its own hook recorded.
    // （ブリッジごとに新しいストアを作り、各テストが自分のフックの記録だけを読むようにする）
    askFacts: createAskFactsStore(),
    getVerdict: vi.fn().mockResolvedValue(verdict),
    ...overrides,
  };
}

/** A presenter that records whether it was asked to show the prompt. （確認の表示を求められたかを記録する presenter） */
function presenterSpy() {
  const present = vi.fn(
    (_p: AskPrompt, _s: (r: AskSettlement) => void) => () => {},
  );
  return { present, refresh: vi.fn() };
}

// 【補足】settle（決着を伝えるコールバック）に渡された結果を calls に記録するスパイ。
function settleSpy() {
  const calls: AskSettlement[] = [];
  const settle = (r: AskSettlement) => {
    calls.push(r);
  };
  return { settle, calls };
}

// 【補足】presenter を包む版（withPermissionRequestHook）のテスト。
describe('withPermissionRequestHook', () => {
  // 【補足】フックが allow し、入力を書き換えた（ls → ls -la）場合、その書き換え後の入力付きで承認される。
  it('approves when the hook allows, carrying the amended input', async () => {
    const b = bridge({
      behavior: 'allow',
      updatedInput: { command: 'ls -la' },
    });
    const wrapped = withPermissionRequestHook(presenterSpy(), b);
    const { settle, calls } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(calls[0]).toEqual({
      kind: 'approved',
      input: { command: 'ls -la' },
    });
  });

  // 【補足】フックが返したルール追加（updatedPermissions）が、実行中のルールと設定ファイルの両方に反映される。
  it('applies the hook updatedPermissions to the module and disk', async () => {
    const settingsWriter = {
      getSettingsForSource: vi.fn(() => ({})),
      mutateSettingsForSource: vi.fn(
        (
          _source: string,
          _mutation: (data: { permissions?: unknown }) => boolean,
        ) => ({}),
      ),
    };
    const b = bridge(
      {
        behavior: 'allow',
        updatedPermissions: [
          {
            type: 'addRules',
            destination: 'localSettings',
            rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }],
            behavior: 'allow',
          },
        ],
      },
      { settingsWriter: settingsWriter as never },
    );
    const wrapped = withPermissionRequestHook(presenterSpy(), b);
    const { settle, calls } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(calls[0]).toEqual({ kind: 'approved' });
    // The rule landed on the live module under the source the hook named.
    // （ルールは、フックが指定した保存元（localSettings）として実行中の権限マネージャーに入った）
    expect(b.permission.getRules().allow['localSettings']).toEqual([
      'Bash(ls:*)',
    ]);
    // And it was persisted.
    // （そして永続化された）
    expect(settingsWriter.mutateSettingsForSource).toHaveBeenCalled();
  });

  // 【補足】フックが deny し interrupt: true を指定したら、拒否に加えてターン自体を中断する（onInterrupt が呼ばれる）。
  it('rejects when the hook denies and honours an interrupt', async () => {
    const onInterrupt = vi.fn();
    const b = bridge(
      { behavior: 'deny', interrupt: true, message: 'hook says no' },
      { onInterrupt },
    );
    const wrapped = withPermissionRequestHook(presenterSpy(), b);
    const { settle, calls } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    // The hook's message is the refusal the model sees.
    // （フックのメッセージが、モデルが目にする拒否理由になる）
    expect(calls[0]).toEqual({ kind: 'rejected', reason: 'hook says no' });
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  // 【補足】フックがメッセージ無しで deny したら、汎用の拒否理由 'Permission denied by hook.' を使う。
  it('falls back to a generic refusal when the hook denies silently', async () => {
    const b = bridge({ behavior: 'deny' });
    const wrapped = withPermissionRequestHook(presenterSpy(), b);
    const { settle, calls } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(calls[0]).toEqual({
      kind: 'rejected',
      reason: 'Permission denied by hook.',
    });
  });

  // 【補足】フックが意見なしなら決着させず、確認 UI に任せる。
  it('shows the prompt when the hook has no opinion', async () => {
    const b = bridge(undefined);
    const presenter = presenterSpy();
    const wrapped = withPermissionRequestHook(presenter, b);
    const { settle, calls } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(presenter.present).toHaveBeenCalledTimes(1));

    // Not settled by the hook — the presenter owns the answer now.
    // （フックによる決着はない。回答の権限は今や presenter 側にある）
    expect(calls).toHaveLength(0);
  });

  // 【補足】フックが例外を投げた場合も「意見なし」扱いで、確認 UI を表示する（フックの故障で確認が止まらないように）。
  it('treats a hook that throws as no opinion', async () => {
    const b = bridge(undefined);
    (b.getVerdict as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('hook blew up'),
    );
    const presenter = presenterSpy();
    const wrapped = withPermissionRequestHook(presenter, b);
    const { settle } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(presenter.present).toHaveBeenCalledTimes(1));
  });

  it('drops a late hook verdict once the prompt was torn down', async () => {
    // A verdict that resolves only after teardown must not settle anything.
    // （確認 UI が閉じられた後に解決したフック判定は、何も決着させてはならない）
    let resolveVerdict!: (v: PermissionRequestHookVerdict) => void;
    const pending = new Promise<PermissionRequestHookVerdict>((r) => {
      resolveVerdict = r;
    });
    const b = bridge(undefined);
    (b.getVerdict as ReturnType<typeof vi.fn>).mockReturnValue(pending);
    const presenter = presenterSpy();
    const wrapped = withPermissionRequestHook(presenter, b);
    const { settle, calls } = settleSpy();

    const teardown = wrapped.present(prompt(), settle);
    // The race shows the prompt immediately.
    // （競争方式なので、確認 UI はフックの結果を待たずに即座に表示される）
    expect(presenter.present).toHaveBeenCalledTimes(1);
    teardown(); // A recheck or cancellation took the prompt down first. （再チェックかキャンセルが先に確認 UI を閉じた）
    resolveVerdict({ behavior: 'allow' });
    // 【補足】マイクロタスクを数回進め、遅れたフック判定の処理が走り終わるのを待ってから「何も決着していない」ことを確認する。
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toHaveLength(0);
  });

  it('aborts the hook once the prompt is torn down', async () => {
    // The channel answered (allow, deny or cancel) while the hook was still
    // waiting: the hook must be stopped, not left running to its timeout.
    // （フックがまだ待機中のうちにチャネルが答えた（許可・拒否・キャンセル）。フックは止めなければならず、
    // タイムアウトまで動かしっぱなしにしてはならない）
    // 【補足】getVerdict に渡された AbortSignal が、teardown で aborted になることを確認する。
    const b = bridge(undefined);
    (b.getVerdict as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise(() => {}),
    );
    const wrapped = withPermissionRequestHook(presenterSpy(), b);
    const { settle } = settleSpy();

    const teardown = wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(b.getVerdict).toHaveBeenCalledTimes(1));
    const { signal } = (b.getVerdict as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);

    teardown();

    expect(signal.aborted).toBe(true);
  });
});

// 【補足】ハンドラー関数を包む版（withPermissionRequestHookHandler）での、フック中断の検証。
describe('withPermissionRequestHookHandler hook abort', () => {
  // 【補足】ask 判定のハンドラー用コンテキスト。signal はターンの中断シグナル。
  function askCtx(signal?: AbortSignal) {
    return {
      toolUseId: 'tool-use-3',
      toolName: 'Bash',
      input: { command: 'ls' },
      toolCheckResult: { kind: 'ask', reason: prompt().reason },
      onToolCheckResult: () => () => {},
      signal,
    } as never;
  }

  // 【補足】フック（getVerdict）に渡された AbortSignal を取り出す。
  function hookSignal(b: PermissionRequestHookBridge): AbortSignal {
    return (b.getVerdict as ReturnType<typeof vi.fn>).mock.calls[0][0]
      .signal as AbortSignal;
  }

  // 【補足】チャネル（inner）が先に rejected で決着したら、競争中のフックを中断する。
  it('aborts the racing hook when the channel settles first', async () => {
    const b = bridge(undefined);
    (b.getVerdict as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise(() => {}),
    );
    const inner = vi.fn(async () => ({ kind: 'rejected' }) as AskSettlement);
    const wrapped = withPermissionRequestHookHandler(inner as never, b);

    const settlement = await wrapped(askCtx());

    expect(settlement).toEqual({ kind: 'rejected' });
    expect(hookSignal(b).aborted).toBe(true);
  });

  // 【補足】ターン自体が中断されたら、フックも中断される。
  it('aborts the racing hook when the turn is aborted', async () => {
    const b = bridge(undefined);
    (b.getVerdict as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise(() => {}),
    );
    const turn = new AbortController();
    const inner = vi.fn(() => new Promise<never>(() => {}));
    const wrapped = withPermissionRequestHookHandler(inner as never, b);

    void wrapped(askCtx(turn.signal));
    await vi.waitFor(() => expect(b.getVerdict).toHaveBeenCalledTimes(1));
    expect(hookSignal(b).aborted).toBe(false);

    turn.abort();

    expect(hookSignal(b).aborted).toBe(true);
  });

  // 【補足】inner が無い（headless: 確認 UI が無い）場合はフックだけを順番に（serial）実行し、
  // ターンの中断シグナルをそのままフックに渡す。
  it('passes the turn signal to a serial headless hook', async () => {
    const b = bridge({ behavior: 'allow' });
    const turn = new AbortController();
    const wrapped = withPermissionRequestHookHandler(undefined, b);

    await wrapped(askCtx(turn.signal));

    expect(hookSignal(b)).toBe(turn.signal);
  });
});

// 【補足】Config からブリッジを作る createPermissionRequestHookBridge のテスト。
describe('createPermissionRequestHookBridge', () => {
  // 【補足】ブリッジの permission は、参照された時点で config.permission を読む（遅延解決）。
  // 権限マネージャーより先にチャネルが作られる起動順でも、後から設定されたものを正しく指せる。
  it('resolves the session module lazily for channels built before it exists', () => {
    const config = {
      permissionAskChannel: { askFacts: createAskFactsStore() },
      getHookSystem: () => undefined,
    } as unknown as Config;
    const bridge = createPermissionRequestHookBridge(config);
    expect(bridge).toBeDefined();
    expect(bridge.settingsWriter).toBeUndefined();

    const permission = moduleStub();
    (config as unknown as { permission?: unknown }).permission = permission;
    expect(bridge.permission).toBe(permission);
  });

  // 【補足】getVerdict が、ツール名・入力・提案・中断シグナル・モデル名をフックシステムの PermissionRequest イベントへ渡す。
  it('forwards the abort signal to the PermissionRequest event', async () => {
    const firePermissionRequestEvent = vi.fn().mockResolvedValue({});
    const config = {
      permission: moduleStub(),
      permissionAskChannel: { askFacts: createAskFactsStore() },
      getHookSystem: () => ({ firePermissionRequestEvent }),
      getModel: () => 'model-x',
    } as unknown as Config;
    const b = createPermissionRequestHookBridge(config)!;
    const controller = new AbortController();

    await b.getVerdict({
      toolName: 'Bash',
      input: { command: 'ls' },
      suggestions: undefined,
      signal: controller.signal,
    });

    expect(firePermissionRequestEvent).toHaveBeenCalledWith(
      'Bash',
      { command: 'ls' },
      undefined,
      controller.signal,
      'model-x',
    );
  });
});

// 【補足】askFacts: 確認を誰が決着させたか（winnerParty）の記録。テレメトリ等で「フックが答えた」ことを区別するため【推測】。
describe('hook settlement ask facts', () => {
  // 【補足】presenter 版でフックが勝ったら winnerParty: 'hook' と記録される。
  it('records a presenter-wrapper hook win as the hook party', async () => {
    const b = bridge({ behavior: 'allow' });
    const wrapped = withPermissionRequestHook(presenterSpy(), b);
    const { settle, calls } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(b.askFacts.peek('tool-use-1')).toEqual({ winnerParty: 'hook' });
  });

  // 【補足】ハンドラー版でフックの deny が勝った場合も 'hook' と記録される。
  it('records a handler-wrapper hook denial that beats the racing channel', async () => {
    const b = bridge({ behavior: 'deny' });
    // A channel prompt that stays pending while the hook wins the race.
    // （フックが競争に勝つ間、ずっと保留のままのチャネル確認）
    const inner = vi.fn(() => new Promise<never>(() => {}));
    const wrapped = withPermissionRequestHookHandler(inner as never, b);

    const settlement = await wrapped({
      toolUseId: 'tool-use-2',
      toolName: 'Bash',
      input: { command: 'ls' },
      toolCheckResult: { kind: 'ask', reason: prompt().reason },
      onToolCheckResult: () => () => {},
    } as never);

    expect(settlement).toEqual({
      kind: 'rejected',
      reason: 'Permission denied by hook.',
    });
    // Race: the channel prompt goes out immediately even though the hook wins.
    // （競争: フックが勝つとしても、チャネルの確認は即座に出される）
    expect(inner).toHaveBeenCalledTimes(1);
    expect(b.askFacts.peek('tool-use-2')).toEqual({ winnerParty: 'hook' });
  });

  // 【補足】フックが意見なしなら何も記録しない。
  it('records nothing when the hook has no opinion', async () => {
    const b = bridge(undefined);
    const presenter = presenterSpy();
    const wrapped = withPermissionRequestHook(presenter, b);
    const { settle } = settleSpy();

    wrapped.present(prompt(), settle);
    await vi.waitFor(() => expect(presenter.present).toHaveBeenCalledTimes(1));
    expect(b.askFacts.peek('tool-use-1')).toBeUndefined();
  });
});

// 【補足】確認 UI 表示時に Notification フック（permission_prompt 種別）を発火する通知関数のテスト。
describe('permissionPromptNotifier', () => {
  // 【補足】通知メッセージ 'Tool Bash requires confirmation' と、ツール名・ID・入力・理由メッセージを渡す。
  it('fires the permission_prompt notification with the prompt facts', () => {
    const fireNotificationEvent = vi.fn().mockResolvedValue(undefined);
    const config = {
      getHookSystem: () => ({ fireNotificationEvent }),
    } as unknown as Config;

    permissionPromptNotifier(config)(prompt());

    expect(fireNotificationEvent).toHaveBeenCalledTimes(1);
    expect(fireNotificationEvent).toHaveBeenCalledWith(
      NotificationType.PermissionPrompt,
      'Tool Bash requires confirmation',
      {
        toolName: 'Bash',
        toolUseId: 'tool-use-1',
        input: { command: 'ls' },
        message: 'Allow this?',
      },
    );
  });

  // 【補足】フックシステムが無いセッションでは何もせず、例外も投げない。
  it('does nothing when the session has no hook system', () => {
    const config = {
      getHookSystem: () => undefined,
    } as unknown as Config;

    expect(() => permissionPromptNotifier(config)(prompt())).not.toThrow();
  });
});

// 【補足】バイパス不可（bypassImmune）の ask（例: rm -rf ~）では、フックに判定させず人間の確認だけに任せる。
// フックの自動許可で致命的な操作が通ってしまうのを防ぐため。
describe('withPermissionRequestHookHandler and a bypass-immune ask', () => {
  it('hands a catastrophic-removal ask to the channel without racing the hook', async () => {
    const b = bridge({ behavior: 'allow' });
    const inner = vi.fn(async () => ({ kind: 'rejected' as const }));
    const wrapped = withPermissionRequestHookHandler(inner as never, b);

    const settlement = await wrapped({
      toolUseId: 'tool-use-immune',
      toolName: 'Bash',
      input: { command: 'rm -rf ~' },
      toolCheckResult: {
        kind: 'ask',
        reason: {
          message: "Dangerous rm operation detected: '~'",
          attribution: {
            type: 'safetyCheck',
            reason: 'Dangerous rm operation on critical path: ~',
            safetyCheckKind: 'dangerousRemoval',
            bypassImmune: true,
          },
        },
        suggestions: [],
      },
      onToolCheckResult: () => () => {},
    } as never);

    // The channel's answer stands; the hook's allow was never consulted.
    // （チャネルの回答がそのまま採用され、フックの allow は一度も参照されなかった）
    expect(settlement).toEqual({ kind: 'rejected' });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(b.getVerdict).not.toHaveBeenCalled();
  });
});
