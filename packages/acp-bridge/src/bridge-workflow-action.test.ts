/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー（スクリプトで記述された自動実行タスク）の操作要求について、
// 1) 入口（HTTP ルート packages/cli/src/serve/routes/session.ts、ACP-HTTP の
//    packages/cli/src/serve/acp-http/dispatch.ts）がリクエスト本文から開始入力を読み出す
//    readServeWorkflowActionInput()（status.ts）と、
// 2) ブリッジの controlSessionWorkflowTask() が子プロセスへ送る拡張メソッド
//    （SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction）のパラメーター
// を検証する。開始系アクション（run-script / run-saved）だけが script・args・sourceRef を運び、
// 制御系アクション（rerun など）は従来どおりの要求のままであることが要点。
import { describe, expect, it } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  readServeWorkflowActionInput,
  SERVE_CONTROL_EXT_METHODS,
} from './status.js';

/**
 * What an entry point reads off a request body. Values are not checked here —
 * the session runtime refuses a malformed `sourceRef` or a missing script, so
 * one refusal text serves the HTTP route and the ACP method alike.
 *
 * 日本語
 * 入口がリクエスト本文から何を読み取るか。値の検証はここでは行わない — 不正な `sourceRef` や
 * スクリプトの欠落はセッションランタイム（子プロセス）が拒否するので、HTTP ルートでも ACP メソッドでも
 * 同じ 1 つの拒否メッセージを使える。
 */
describe('readServeWorkflowActionInput', () => {
  // 【補足】開始用の 3 フィールド（script / args / sourceRef）を読み取り、action は含めないこと、
  // args が null でも捨てずに保持すること（null は「入力なし」を明示する正当な JSON 値）を確認する。
  it('reads the three start fields, keeping a null args value', () => {
    expect(
      readServeWorkflowActionInput({
        action: 'run-script',
        script: 'return 1',
        args: null,
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
      }),
    ).toEqual({
      script: 'return 1',
      args: null,
      sourceRef: { id: 'definition-7', revision: 'rev-3' },
    });
  });

  // 【補足】開始用フィールドを 1 つも持たない本文では undefined（入力なし）を返すこと。
  it('reads nothing from a body that carries none of them', () => {
    expect(readServeWorkflowActionInput({ action: 'rerun' })).toBeUndefined();
  });

  // 【補足】形式が不正な値（sourceRef がオブジェクトでなく文字列）でも捨てずにそのまま転送すること。
  it('forwards a malformed value rather than dropping it', () => {
    // Dropping it would turn "your sourceRef is wrong" into a run that starts
    // without one, and the host would never learn its correlation was lost.
    // 日本語訳: 捨ててしまうと「sourceRef が間違っている」というエラーが、sourceRef 無しで開始される実行に
    // すり替わり、ホストは対応付け（correlation）が失われたことを知り得ない。
    expect(
      readServeWorkflowActionInput({ action: 'run-saved', sourceRef: 'rev-3' }),
    ).toEqual({ sourceRef: 'rev-3' });
  });
});

/**
 * What a workflow action sends the child. The start actions carry the caller's
 * own args, `sourceRef` and script; the control actions carry none of it, so a
 * client that never sends start input keeps the request it always sent.
 *
 * 日本語
 * ワークフローの操作が子プロセスに何を送るか。開始系アクションは呼び出し側自身の args、`sourceRef`、
 * script を運ぶ。制御系アクションはそのどれも運ばないので、開始入力を一度も送らないクライアントは
 * 従来と同じ要求を送り続けることになる（後方互換）。
 */
describe('controlSessionWorkflowTask start input', () => {
  // 【補足】ワークフロー操作の拡張メソッドに成功応答（running, taskId='wf_compiled1'）を返す偽エージェントで
  // ブリッジとセッションを準備する共通処理。
  async function setup() {
    const handle = makeChannel({
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction
          ? { changed: true, status: 'running', taskId: 'wf_compiled1' }
          : {},
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    return { bridge, handle, session };
  }

  // 【補足】偽エージェントが最後に受け取ったワークフロー操作要求のパラメーターを返す。
  // `Awaited<ReturnType<typeof setup>>['handle']` は「setup() の Promise を解決した値の handle プロパティの型」を
  // 型レベルで取り出す記法（型を別途宣言せずに済ませている）。
  function lastWorkflowParams(
    handle: Awaited<ReturnType<typeof setup>>['handle'],
  ): Record<string, unknown> {
    const calls = handle.agent.extMethodCalls.filter(
      (call) =>
        call.method === SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
    );
    return calls[calls.length - 1]?.params as Record<string, unknown>;
  }

  // 【補足】run-script の開始入力（script / args / sourceRef）が子プロセスへの要求にそのまま載り、
  // 子の応答（changed, taskId）が呼び出し元に返ることを確認する。
  it('forwards args, sourceRef and script to the session runtime', async () => {
    const { bridge, handle, session } = await setup();
    try {
      await expect(
        bridge.controlSessionWorkflowTask(
          session.sessionId,
          'definition-7',
          'run-script',
          { clientId: session.clientId },
          {
            script: 'return 1',
            args: { question: 'which tables grew?' },
            sourceRef: { id: 'definition-7', revision: 'rev-3' },
          },
        ),
      ).resolves.toMatchObject({ changed: true, taskId: 'wf_compiled1' });

      expect(lastWorkflowParams(handle)).toEqual({
        sessionId: session.sessionId,
        taskId: 'definition-7',
        action: 'run-script',
        script: 'return 1',
        args: { question: 'which tables grew?' },
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
      });
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】開始入力なし（引数省略）でも、全フィールドが無い空オブジェクト `{}` でも、要求は
  // sessionId / taskId / action の 3 つだけ（余計なキーが付かない）であることを確認する。
  it('sends the same request as before when there is no start input', async () => {
    const { bridge, handle, session } = await setup();
    try {
      await bridge.controlSessionWorkflowTask(
        session.sessionId,
        'wf-1',
        'rerun',
        { clientId: session.clientId },
      );
      expect(lastWorkflowParams(handle)).toEqual({
        sessionId: session.sessionId,
        taskId: 'wf-1',
        action: 'rerun',
      });

      // An input object whose fields are all absent is no input either.
      // 日本語訳: フィールドがすべて欠けている入力オブジェクトも「入力なし」として扱う。
      await bridge.controlSessionWorkflowTask(
        session.sessionId,
        'wf-1',
        'rerun',
        { clientId: session.clientId },
        {},
      );
      expect(lastWorkflowParams(handle)).toEqual({
        sessionId: session.sessionId,
        taskId: 'wf-1',
        action: 'rerun',
      });
    } finally {
      await bridge.shutdown();
    }
  });

  // `null` is a JSON value a script can be handed; dropping it would turn an
  // explicit "no input" into the script's own default.
  // 日本語訳: `null` はスクリプトに渡しうる JSON 値であり、捨ててしまうと明示的な「入力なし」が
  // スクリプト自身の既定値にすり替わってしまう。
  it('keeps a null args value', async () => {
    const { bridge, handle, session } = await setup();
    try {
      await bridge.controlSessionWorkflowTask(
        session.sessionId,
        'deep-review',
        'run-saved',
        { clientId: session.clientId },
        { args: null },
      );
      expect(lastWorkflowParams(handle)).toEqual({
        sessionId: session.sessionId,
        taskId: 'deep-review',
        action: 'run-saved',
        args: null,
      });
    } finally {
      await bridge.shutdown();
    }
  });
});
