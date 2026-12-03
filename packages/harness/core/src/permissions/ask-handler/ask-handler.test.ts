/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permissions/ask-handler/ask-handler.ts のテスト。
// 権限判定が ask（ユーザーに確認）になったとき、実際に確認 UI（presenter）を出して結果を返す処理を検証する。
//   - promptForCheck: 判定結果から、UI に渡す確認内容（AskPrompt）を組み立てる
//   - createAskHandler: presenter を包み、ユーザーの回答・再チェック（ルール変更による再判定）・中断（AbortSignal）の
//     どれが先に決着するかを「競争」させ、最初の 1 つだけを採用する
//   - rememberApproval: 「このセッションでは許可」「常に許可」などの回答をルールや設定ファイルに反映する
// presenter はターミナル UI・IDE 連携（ACP）・headless 等の確認 UI 実装の抽象（Java のインターフェース実装に相当）。
import { describe, expect, it, vi } from 'vitest';
import { PermissionModes } from '../manager/decision/index.js';
import {
  createAskHandler,
  promptForCheck,
  type AskPresenter,
  type AskPrompt,
  rememberApproval,
  type AskSettlement,
} from './ask-handler.js';
import { createPermissionManager } from '../../test-utils/config.js';
import type { ToolPermissionReason } from '../../tools/tool-checkers/checker-reasons.js';
import type { SettingsWriter } from '../settings/permissionsLoader.js';
import { ASK_USER_TOOL_NAME, READ_FILE_TOOL_NAME } from '../../tools/tool-names.js';

// 【補足】権限判定の理由（ToolPermissionReason）を作るヘルパー。既定はメッセージ 'Allow this?'、帰属（attribution）は other。
function reason(
  overrides: Partial<ToolPermissionReason> = {},
): ToolPermissionReason {
  return {
    message: 'Allow this?',
    attribution: { type: 'other', reason: 'test' },
    ...overrides,
  };
}

/** A handler context with only what the handler reads. （ハンドラーが読む項目だけを持つコンテキスト） */
// 【補足】onToolCheckResult は「再チェック結果」の購読口。push() で、確認待ちの最中にルール変更などで
// 権限が再判定された状況を再現する。listenerCount() で購読解除されたかを確認できる。
function context(overrides: Record<string, unknown> = {}) {
  const listeners = new Set<(result: unknown) => void>();
  const ctx = {
    toolUseId: 'call-1',
    toolName: READ_FILE_TOOL_NAME,
    input: { file_path: '/repo/secret.txt' },
    toolCheckResult: { kind: 'ask', reason: reason() },
    onToolCheckResult: (listener: (result: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ...overrides,
  };
  return {
    ctx,
    push: (result: unknown) => {
      for (const listener of [...listeners]) {
        listener(result);
      }
    },
    listenerCount: () => listeners.size,
  };
}

// 【補足】確認 UI（presenter）のテスト用実装。表示（present）された確認内容を shown に、再描画（refresh）を refreshed に記録し、
// present が返す後片付け関数（teardown）の呼び出し回数を tornDown で数える。overrides で present 等を差し替えられる。
// 既定の present は settle（回答）を呼ばないので、「ユーザーがまだ答えていない」状態のまま待ち続ける。
function presenter(
  overrides: Partial<AskPresenter> = {},
): AskPresenter & { shown: AskPrompt[]; refreshed: AskPrompt[]; tornDown: number } {
  const shown: AskPrompt[] = [];
  const refreshed: AskPrompt[] = [];
  let tornDown = 0;
  return {
    shown,
    refreshed,
    get tornDown() {
      return tornDown;
    },
    present(prompt) {
      shown.push(prompt);
      return () => {
        tornDown += 1;
      };
    },
    refresh(prompt) {
      refreshed.push(prompt);
    },
    ...overrides,
  } as AskPresenter & {
    shown: AskPrompt[];
    refreshed: AskPrompt[];
    tornDown: number;
  };
}

// 【補足】promptForCheck: 判定結果（ask）とツール呼び出し情報から、UI に出す確認内容を作る処理。
describe('promptForCheck', () => {
  // 【補足】表示用の差し替え入力（projection）が無ければ、ツールの実入力をそのまま表示する。
  it('shows the real input when the check offered no projection', () => {
    const prompt = promptForCheck(
      { kind: 'ask', reason: reason() },
      {
        toolUseId: 'c',
        toolName: READ_FILE_TOOL_NAME,
        input: { file_path: '/a' },
      },
    );

    expect(prompt.input).toEqual({ file_path: '/a' });
  });

  it('shows the projection instead of the input when one is supplied', () => {
    // The model can pre-fill the question tool's answers. Rendering them as-is
    // would display a fabricated choice as though the user had made it.
    // （モデルは質問ツールの回答を事前に埋めておくことができる。それをそのまま表示すると、
    // でっち上げの選択肢があたかもユーザーが選んだかのように見えてしまう）
    // 【補足】そこで判定側が extra.promptInput（表示用の入力）を渡した場合は、answers を除いたそちらを表示する。
    const prompt = promptForCheck(
      {
        kind: 'ask',
        reason: reason(),
        extra: { promptInput: { questions: [{ header: 'Pick' }] } },
      },
      {
        toolUseId: 'c',
        toolName: ASK_USER_TOOL_NAME,
        input: {
          questions: [{ header: 'Pick' }],
          answers: { Pick: 'already chosen' },
        },
      },
    );

    expect(prompt.input).toEqual({ questions: [{ header: 'Pick' }] });
    expect(prompt.input['answers']).toBeUndefined();
  });

  // 【補足】interaction（質問ツールなど、確認すること自体が目的）の ask はスキップ不可（yolo 等で自動承認されない）。
  it('marks an interaction ask as unskippable', () => {
    const prompt = promptForCheck(
      {
        kind: 'ask',
        reason: reason({
          attribution: { type: 'interaction', reason: 'the prompt is the point' },
        }),
      },
      { toolUseId: 'c', toolName: ASK_USER_TOOL_NAME, input: {} },
    );

    expect(prompt.skippable).toBe(false);
  });

  // 【補足】通常の ask はスキップ可能。
  it('marks an ordinary ask as skippable', () => {
    const prompt = promptForCheck(
      { kind: 'ask', reason: reason() },
      { toolUseId: 'c', toolName: READ_FILE_TOOL_NAME, input: {} },
    );

    expect(prompt.skippable).toBe(true);
  });

  // 【補足】判定側が出したルール提案（「このツールを常に許可」など）がそのまま確認内容に引き継がれる。
  it('carries the suggestions through', () => {
    const suggestion = {
      type: 'addRules' as const,
      destination: 'session' as const,
      behavior: 'allow' as const,
      rules: [{ toolName: READ_FILE_TOOL_NAME }],
    };

    const prompt = promptForCheck(
      { kind: 'ask', reason: reason(), suggestions: [suggestion] },
      { toolUseId: 'c', toolName: READ_FILE_TOOL_NAME, input: {} },
    );

    expect(prompt.suggestions).toEqual([suggestion]);
  });

  // 【補足】extra.persistable: false の ask は「今回だけ」の承認しか選べない（ルールとして保存できない）。例: ワイルドカードを含むコマンド。
  it('keeps an explicitly non-persistable ask limited to this call', () => {
    const prompt = promptForCheck(
      {
        kind: 'ask',
        reason: reason(),
        suggestions: [],
        extra: { persistable: false },
      },
      { toolUseId: 'c', toolName: 'Bash', input: { command: 'echo "*"' } },
    );
    expect(prompt.persistable).toBe(false);
    expect(prompt.skippable).toBe(true);
  });

  // 【補足】提案が空でも、通常の ask は保存可能（persistable: true）のまま。
  it('does not change ordinary asks with empty suggestions', () => {
    const prompt = promptForCheck(
      { kind: 'ask', reason: reason(), suggestions: [] },
      { toolUseId: 'c', toolName: READ_FILE_TOOL_NAME, input: {} },
    );
    expect(prompt.persistable).toBe(true);
  });
});

// 【補足】createAskHandler: 次の決着要因を競争させ、最初に来た 1 つだけを採用する:
//   ユーザーの回答（settle）/ 再チェック結果（allow・deny・ask）/ 中断シグナル（abort）/ チャネルの故障（例外）。
// ctx as never は、テスト用の最小オブジェクトを型チェックなしで渡すためのキャスト。
describe('createAskHandler', () => {
  // 【補足】ユーザーの回答（approved）がそのまま結果になる。
  it('settles with the answer the user gave', async () => {
    const channel = presenter({
      present: (_prompt, settle) => {
        settle({ kind: 'approved' });
        return () => {};
      },
    });
    const { ctx } = context();

    const result = await createAskHandler(channel)(ctx as never);

    expect(result).toEqual({ kind: 'approved' });
  });

  // 【補足】確認 UI は 1 回だけ表示される。
  it('shows the prompt exactly once', async () => {
    const channel = presenter({
      present: (prompt, settle) => {
        channel.shown.push(prompt);
        settle({ kind: 'rejected' });
        return () => {};
      },
    });
    const { ctx } = context();

    await createAskHandler(channel)(ctx as never);

    expect(channel.shown).toHaveLength(1);
  });

  // 【補足】確認待ちの間に再チェックで allow になれば（例: 別の確認で「常に許可」が選ばれた）、回答なしで承認される。
  it('approves without an answer when a recheck says allow', async () => {
    const channel = presenter();
    const { ctx, push } = context();

    const pending = createAskHandler(channel)(ctx as never);
    push({ kind: 'allow' });

    expect(await pending).toEqual({ kind: 'approved' });
  });

  // 【補足】再チェックで deny になれば、回答なしで拒否される（モード未指定時）。
  it('refuses without an answer when a recheck says deny', async () => {
    const channel = presenter();
    const { ctx, push } = context();

    const pending = createAskHandler(channel)(ctx as never);
    push({ kind: 'deny' });

    expect(await pending).toEqual({ kind: 'rejected' });
  });

  it('keeps the prompt when a recheck deny arrives under a prompting mode', async () => {
    // A rule written while the user is deciding must not dismiss the dialog:
    // deny settles only in modes that never prompt.
    // （ユーザーが判断している最中に書かれたルールでダイアログを閉じてはならない。
    // deny で決着させるのは、決して確認を出さないモードの場合だけ）
    const channel = presenter();
    const { ctx, push } = context();

    const pending = createAskHandler(channel, {
      getCurrentMode: () => PermissionModes.Default,
    })(ctx as never);
    push({ kind: 'deny' });

    // 【補足】マイクロタスクを 1 回進めても pending が未解決（done=false）であること＝まだ待っていることを確認するイディオム。
    let done = false;
    void pending.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);

    // The user's decision still stands.
    // （ユーザーの判断（ここでは allow）は引き続き有効）
    push({ kind: 'allow' });
    expect(await pending).toEqual({ kind: 'approved' });
  });

  // 【補足】Auto（LLM 自動判定）・DontAsk（確認しない）モードでは、再チェックの deny でそのまま拒否として決着する。
  it('settles a recheck deny in modes that never prompt', async () => {
    for (const mode of [PermissionModes.Auto, PermissionModes.DontAsk]) {
      const channel = presenter();
      const { ctx, push } = context();

      const pending = createAskHandler(channel, {
        getCurrentMode: () => mode,
      })(ctx as never);
      push({ kind: 'deny' });

      expect(await pending).toEqual({ kind: 'rejected' });
    }
  });

  // 【補足】再チェックの結果がまた ask なら、決着せずに確認 UI を新しい理由で再描画（refresh）する。
  it('redraws instead of settling when a recheck still says ask', async () => {
    const channel = presenter();
    const { ctx, push } = context();

    const pending = createAskHandler(channel)(ctx as never);
    push({ kind: 'ask', reason: reason({ message: 'Allow this, revised?' }) });

    expect(channel.refreshed).toHaveLength(1);
    expect(channel.refreshed[0].reason.message).toBe('Allow this, revised?');

    // Still waiting: a fresh ask is not an answer.
    // （まだ待機中: 新たな ask は回答ではない）
    let done = false;
    void pending.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);

    push({ kind: 'allow' });
    expect(await pending).toEqual({ kind: 'approved' });
  });

  // 【補足】最初に決着した要因（ここではユーザーの承認）が勝ち、後から来た deny や rejected は無視される（例外も出さない）。
  it('lets the first source win and drops the rest', async () => {
    let settleFn: ((r: AskSettlement) => void) | undefined;
    const channel = presenter({
      present: (_prompt, settle) => {
        settleFn = settle;
        return () => {};
      },
    });
    const { ctx, push } = context();

    const pending = createAskHandler(channel)(ctx as never);

    settleFn?.({ kind: 'approved' });
    // Everything after this must be ignored, not throw or change the answer.
    // （これ以降はすべて無視されなければならない。例外を投げたり、回答を変えたりしない）
    push({ kind: 'deny' });
    settleFn?.({ kind: 'rejected' });

    expect(await pending).toEqual({ kind: 'approved' });
  });

  // 【補足】待機中に AbortSignal が発火したら aborted（中断）で決着する（例: ユーザーが Esc でターンを中止）。
  it('aborts when the signal fires while waiting', async () => {
    const controller = new AbortController();
    const channel = presenter();
    const { ctx } = context({ signal: controller.signal });

    const pending = createAskHandler(channel)(ctx as never);
    controller.abort();

    expect(await pending).toEqual({ kind: 'aborted' });
  });

  // 【補足】呼ばれた時点で既に中断済みなら、UI を表示せずに即 aborted を返す。
  it('aborts immediately when the signal already fired', async () => {
    const controller = new AbortController();
    controller.abort();
    const channel = presenter();
    const { ctx } = context({ signal: controller.signal });

    const result = await createAskHandler(channel)(ctx as never);

    expect(result).toEqual({ kind: 'aborted' });
    // Nothing should have been drawn for a call that is already gone.
    // （既に無くなった呼び出しのために何も描画されてはならない）
    expect(channel.shown).toHaveLength(0);
  });

  // 【補足】どの要因で決着しても、present が返した後片付け関数がちょうど 1 回呼ばれ、確認 UI が閉じられる。
  it('takes the prompt down however it ended', async () => {
    const teardown = vi.fn();
    const channel = presenter({
      present: () => teardown,
    });
    const { ctx, push } = context();

    const pending = createAskHandler(channel)(ctx as never);
    push({ kind: 'allow' });
    await pending;

    expect(teardown).toHaveBeenCalledTimes(1);
  });

  // 【補足】決着後は再チェックの購読を解除する（リスナーが残るとメモリリークや決着後の誤作動の原因になる）。
  it('unsubscribes from rechecks when it settles', async () => {
    const channel = presenter();
    const { ctx, push, listenerCount } = context();

    const pending = createAskHandler(channel)(ctx as never);
    expect(listenerCount()).toBe(1);

    push({ kind: 'allow' });
    await pending;

    expect(listenerCount()).toBe(0);
  });

  // 【補足】確認 UI が例外を投げた（例: ターミナルが消えた）場合は、拒否ではなく aborted として扱う。
  it('treats a channel that throws as nobody answering', async () => {
    const channel = presenter({
      present: () => {
        throw new Error('the terminal went away');
      },
    });
    const { ctx } = context();

    // A broken channel is not the user refusing, so it must not read as a reject.
    // （壊れたチャネルはユーザーの拒否ではないので、reject と解釈してはならない）
    expect(await createAskHandler(channel)(ctx as never)).toEqual({
      kind: 'aborted',
    });
  });

  // 【補足】ask 以外の判定結果（allow）で呼ばれるのは想定外なので、安全側に倒して承認せず rejected にし、UI も出さない。
  it('refuses a result that is not an ask rather than approving it', async () => {
    const channel = presenter();
    const { ctx } = context({ toolCheckResult: { kind: 'allow' } });

    expect(await createAskHandler(channel)(ctx as never)).toEqual({
      kind: 'rejected',
    });
    expect(channel.shown).toHaveLength(0);
  });

  // 【補足】onPromptShown: 確認 UI が実際に表示されたことを外部（通知・テレメトリ等）に知らせるコールバック。
  describe('onPromptShown', () => {
    // 【補足】ちょうど 1 回、表示されたのと同じ確認内容オブジェクトで呼ばれる。
    it('fires exactly once, with the prompt that is shown', async () => {
      const onPromptShown = vi.fn();
      const channel = presenter({
        present: (prompt, settle) => {
          channel.shown.push(prompt);
          settle({ kind: 'approved' });
          return () => {};
        },
      });
      const { ctx } = context();

      await createAskHandler(channel, { onPromptShown })(ctx as never);

      expect(onPromptShown).toHaveBeenCalledTimes(1);
      expect(onPromptShown.mock.calls[0][0]).toMatchObject({
        toolUseId: 'call-1',
        toolName: READ_FILE_TOOL_NAME,
        input: { file_path: '/repo/secret.txt' },
      });
      // The notification and the show describe the same prompt.
      // （通知と表示は同じ確認内容を指している）
      expect(channel.shown).toHaveLength(1);
      expect(onPromptShown.mock.calls[0][0]).toBe(channel.shown[0]);
    });

    it('does not fire when the race is already settled before any prompt', async () => {
      // The turn being gone is one of the racing settlements; when it wins
      // before a prompt exists, nothing is shown and nothing is notified.
      // （ターンが既に終わっていることも競争する決着要因の 1 つ。確認内容が作られる前にそれが勝てば、
      // 何も表示されず、何も通知されない）
      const onPromptShown = vi.fn();
      const controller = new AbortController();
      controller.abort();
      const channel = presenter();
      const { ctx } = context({ signal: controller.signal });

      const result = await createAskHandler(channel, { onPromptShown })(
        ctx as never,
      );

      expect(result).toEqual({ kind: 'aborted' });
      expect(onPromptShown).not.toHaveBeenCalled();
      expect(channel.shown).toHaveLength(0);
    });

    // 【補足】通知コールバックが例外を投げても、決着結果（approved）は変わらない。
    it('a notifier that throws cannot change the settlement', async () => {
      const onPromptShown = vi.fn(() => {
        throw new Error('notification pipe broke');
      });
      const channel = presenter({
        present: (_prompt, settle) => {
          settle({ kind: 'approved' });
          return () => {};
        },
      });
      const { ctx } = context();

      const result = await createAskHandler(channel, { onPromptShown })(
        ctx as never,
      );

      expect(result).toEqual({ kind: 'approved' });
      expect(onPromptShown).toHaveBeenCalledTimes(1);
    });
  });
});

// 【補足】本物の権限マネージャー（createPermissionManager）と組み合わせた結合テスト。
// 作業ディレクトリ外（/elsewhere）のファイル読み取りは Default モードで ask になるので、その経路を通る。
describe('createAskHandler, against the real module', () => {
  // 【補足】指定の askHandler を使う、/repo・Default モードの権限マネージャーを作る。
  function moduleWith(handler: ReturnType<typeof createAskHandler>) {
    return createPermissionManager({
      cwd: '/repo',
      permissionMode: PermissionModes.Default,
      askHandler: handler,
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

  // 【補足】ユーザーの承認が最終判定 allow となり、decidedBy（誰が決めたか）が 'ask' になる。
  it('carries an approval through to an allow decision', async () => {
    const permission = moduleWith(
      createAskHandler({
        present: (_prompt, settle) => {
          settle({ kind: 'approved' });
          return () => {};
        },
      }),
    );

    const decision = await permission.check({
      toolName: READ_FILE_TOOL_NAME,
      input: { file_path: '/elsewhere/secret.txt' },
      toolUseId: 'call-1',
    });

    expect(decision.kind).toBe('allow');
    expect(decision.decidedBy).toBe('ask');
  });

  it('settles a pending prompt when a rule is written mid-flight', async () => {
    let shown = 0;
    // Wait for the prompt to actually be on screen before writing the rule.
    // Counting microtasks would be guesswork: the first tool check is async, so
    // a rule written too early lands before the judgement is even listening.
    // （ルールを書く前に、確認 UI が実際に表示されるまで待つ。マイクロタスクの回数を数えるのは当て推量になる。
    // 最初のツール判定は非同期なので、早すぎるルール書き込みは、判定側が購読を始める前に届いてしまう）
    let onShown: () => void;
    const displayed = new Promise<void>((resolve) => {
      onShown = resolve;
    });

    const permission = moduleWith(
      createAskHandler({
        present: () => {
          shown += 1;
          onShown();
          return () => {};
        },
      }),
    );

    const pending = permission.check({
      toolName: READ_FILE_TOOL_NAME,
      input: { file_path: '/elsewhere/secret.txt' },
      toolUseId: 'call-2',
    });

    await displayed;

    // The user picks "always allow" on another concurrent prompt, and the rule
    // that lands settles this one too — nobody answers this prompt.
    // （ユーザーが同時に出ている別の確認で「常に許可」を選び、追加されたルールがこの確認も決着させる。
    // この確認には誰も回答しない）
    // 【補足】結果は allow、表示は 1 回、判定履歴（history）は最初の ask と再判定の 2 件になる。
    permission.setRules({
      allow: { session: [`${READ_FILE_TOOL_NAME}(//elsewhere/**)`] },
      deny: {},
      ask: {},
    });

    const decision = await pending;
    expect(shown).toBe(1);
    expect(decision.kind).toBe('allow');
    expect(decision.history).toHaveLength(2);
  });
});

// 【補足】rememberApproval: 承認の範囲（scope）に応じて、提案されたルール等を保存する処理。
//   once = 今回だけ（何も保存しない）、session = このセッション中だけ、persist = 設定ファイルに永続化。
describe('rememberApproval', () => {
  const suggestion = {
    type: 'addRules' as const,
    destination: 'session' as const,
    behavior: 'allow' as const,
    rules: [{ toolName: READ_FILE_TOOL_NAME }],
  };

  // 【補足】権限マネージャーのうち rememberApproval が使うメソッドだけを持つスパイ。current() で現在のルールを見られる。
  function permissionSpy(initial = { allow: {}, deny: {}, ask: {} }) {
    let rules = initial;
    const setRules = vi.fn((next: typeof initial) => {
      rules = next;
    });
    const setAdditionalDirectories = vi.fn();
    return {
      setRules,
      setAdditionalDirectories,
      current: () => rules,
      module: {
        getRules: () => rules,
        setRules,
        getAdditionalDirectories: () => [],
        setAdditionalDirectories,
      } as never,
    };
  }

  // 【補足】今回だけの承認ではルールを書かない。
  it('writes nothing for a once-only approval', () => {
    const permission = permissionSpy();

    rememberApproval({
      permission: permission.module,
      scope: 'once',
      suggestions: [suggestion],
    });

    expect(permission.setRules).not.toHaveBeenCalled();
  });

  // 【補足】提案が無ければ、永続化を選んでも書くものが無い。
  it('writes nothing when the prompt offered no suggestions', () => {
    const permission = permissionSpy();

    rememberApproval({
      permission: permission.module,
      scope: 'persist',
      suggestions: undefined,
    });

    expect(permission.setRules).not.toHaveBeenCalled();
  });

  // 【補足】セッション承認は session 区分（バケット）にだけ入る。
  it('puts a session approval in the session bucket only', () => {
    const permission = permissionSpy();

    rememberApproval({
      permission: permission.module,
      scope: 'session',
      suggestions: [suggestion],
    });

    expect(permission.current().allow).toEqual({
      session: [READ_FILE_TOOL_NAME],
    });
  });

  it('sends an always-allow to a real settings file, not to session', () => {
    // A session-scoped suggestion would be silently dropped by the persister, so
    // "always" has to name somewhere on disk.
    // （session 区分の提案のままだと永続化処理に黙って捨てられるので、「常に許可」はディスク上の
    // どこか（ここでは localSettings）を保存先として指定しなければならない）
    const permission = permissionSpy();
    const mutateSettingsForSource = vi.fn<
      SettingsWriter['mutateSettingsForSource']
    >((_source, mutation) => {
      mutation({});
      return {};
    });

    rememberApproval({
      permission: permission.module,
      scope: 'persist',
      suggestions: [suggestion],
      settingsWriter: {
        getSettingsForSource: () => ({}),
        mutateSettingsForSource,
      },
    });

    expect(mutateSettingsForSource).toHaveBeenCalled();
    expect(mutateSettingsForSource.mock.calls[0][0]).toBe('localSettings');
    // And the live rules see it immediately, not only after a restart.
    // （さらに、実行中のルールにも再起動を待たず即座に反映される）
    expect(permission.current().allow).toEqual({
      localSettings: [READ_FILE_TOOL_NAME],
    });
  });

  // 【補足】権限モード変更の提案（setMode）は、権限マネージャーを直接変えずにホスト側のコールバック（onModeChange）へ渡す。
  it('routes a mode change through the host rather than the module', () => {
    const permission = permissionSpy();
    const onModeChange = vi.fn();

    rememberApproval({
      permission: permission.module,
      scope: 'session',
      suggestions: [
        { type: 'setMode', destination: 'session', mode: 'acceptEdits' },
      ],
      onModeChange,
    });

    expect(onModeChange).toHaveBeenCalledWith('acceptEdits');
  });

  // 【補足】ディレクトリ追加の提案（addDirectories）は、作業ディレクトリ以外の信頼済みディレクトリとして追加される。
  it('adds a trusted directory when the option carried one', () => {
    const permission = permissionSpy();

    rememberApproval({
      permission: permission.module,
      scope: 'session',
      suggestions: [
        { type: 'addDirectories', destination: 'session', directories: ['/w'] },
      ],
    });

    expect(permission.setAdditionalDirectories).toHaveBeenCalledWith(['/w']);
  });
});

// 【補足】bypassImmune（バイパス不可）な ask: 例えばホームディレクトリの rm -rf のような致命的操作の安全チェック。
// yolo 等でもスキップできず、「常に許可」として保存もできないことを確認する。
describe('promptForCheck and a bypass-immune ask', () => {
  const catastrophic = {
    kind: 'ask' as const,
    reason: reason({
      message: "Dangerous rm operation detected: '~'",
      attribution: {
        type: 'safetyCheck',
        reason: 'Dangerous rm operation on critical path: ~',
        safetyCheckKind: 'dangerousRemoval',
        bypassImmune: true,
      },
    }),
    suggestions: [],
  };

  it('is neither skippable nor persistable', () => {
    const prompt = promptForCheck(catastrophic, {
      toolUseId: 'c',
      toolName: 'Bash',
      input: { command: 'rm -rf ~' },
    });
    expect(prompt.skippable).toBe(false);
    expect(prompt.persistable).toBe(false);
  });

  // 【補足】比較用: 通常の ask は保存可能。
  it('an ordinary ask stays persistable', () => {
    const prompt = promptForCheck(
      { kind: 'ask', reason: reason() },
      { toolUseId: 'c', toolName: READ_FILE_TOOL_NAME, input: {} },
    );
    expect(prompt.persistable).toBe(true);
  });
});
