/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worker-sideband.ts（Agent View のワーカー＝スーパーバイザー配下で
// 動く qwen CLI プロセス側の「サイドバンド」通信）を検証する単体テスト。
// サイドバンドとは、端末（PTY）の入出力とは別経路で、ワーカーがスーパーバイザーへ
// 状態（working/idle/needs_input など）・ハートビートを送り、スーパーバイザーから
// 制御イベント（追加プロンプト・承認の回答・再描画など）をポーリングで受け取る IPC のこと。
// 接続先・セッション ID・トークンは環境変数 QWEN_AGENT_VIEW_* でワーカーへ渡される。
// supervisor-client.ts の callAgentViewSupervisor() をモックし、送信内容と回数を検証する。
// 主な検証観点: 環境変数の生成/解釈、状態報告の重複排除と直列化、送信失敗時の再送、
// プロンプト ID との対応付け（どのプロンプトに対する状態かをスーパーバイザーに伝える）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_VIEW_WORKER_ENV_KEYS,
  createAgentViewWorkerSidebandEnv,
  isAgentViewWorkerEnv,
  QWEN_AGENT_VIEW_ACTIVE_CWD,
  QWEN_AGENT_VIEW_SESSION_ID,
  QWEN_AGENT_VIEW_SIDEBAND,
  QWEN_AGENT_VIEW_TOKEN,
  QWEN_AGENT_VIEW_WORKER,
  readAgentViewWorkerSidebandEnv,
  readAgentViewWorkerControlEvents,
  reportAgentViewWorkerState,
  resetAgentViewWorkerStateReportForTests,
  sendAgentViewWorkerEvent,
  startAgentViewWorkerHeartbeat,
} from './worker-sideband.js';

// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこで参照するモック関数は vi.hoisted() で同じく先に作っておく必要がある。
// 実際のソケット通信は行わず、既定では { accepted: true } を返す。
const mockCallAgentViewSupervisor = vi.hoisted(() =>
  vi.fn(async (): Promise<unknown> => ({ accepted: true })),
);

vi.mock('./supervisor-client.js', () => ({
  callAgentViewSupervisor: mockCallAgentViewSupervisor,
}));

describe('worker sideband env', () => {
  // 【補足】worker-sideband.ts はモジュールレベルの Map（直前の報告キー、アクティブなプロンプトなど）
  // で状態を持つため、テスト間で漏れないよう resetAgentViewWorkerStateReportForTests() で毎回初期化する。
  beforeEach(() => {
    mockCallAgentViewSupervisor.mockClear();
    mockCallAgentViewSupervisor.mockResolvedValue({ accepted: true });
    resetAgentViewWorkerStateReportForTests();
  });

  // 【補足】スーパーバイザーがワーカー起動時に渡す環境変数 5 つが正しく組み立てられることを検証する。
  it('builds the worker-mode environment variables', () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: 'unix:/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    expect(env).toEqual({
      [QWEN_AGENT_VIEW_WORKER]: '1',
      [QWEN_AGENT_VIEW_SESSION_ID]: 'session-1',
      [QWEN_AGENT_VIEW_SIDEBAND]: 'unix:/tmp/qwen-agent-view.sock',
      [QWEN_AGENT_VIEW_TOKEN]: 'token-1',
      [QWEN_AGENT_VIEW_ACTIVE_CWD]: '/repo',
    });
    expect(AGENT_VIEW_WORKER_ENV_KEYS).toContain(QWEN_AGENT_VIEW_WORKER);
  });

  // 【補足】ワーカーモードは QWEN_AGENT_VIEW_WORKER が厳密に '1' のときだけ有効（'true' は不可）。
  it('detects worker mode only when explicitly enabled', () => {
    expect(isAgentViewWorkerEnv({ [QWEN_AGENT_VIEW_WORKER]: '1' })).toBe(true);
    expect(isAgentViewWorkerEnv({ [QWEN_AGENT_VIEW_WORKER]: 'true' })).toBe(
      false,
    );
    expect(isAgentViewWorkerEnv({})).toBe(false);
  });

  // 【補足】生成した環境変数を読み戻すと元の設定値に戻る（往復で一致する）ことを検証する。
  it('reads a complete sideband environment', () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: 'pipe:qwen',
      token: 'token-1',
      activeCwd: '/repo',
    });

    expect(readAgentViewWorkerSidebandEnv(env)).toEqual({
      sessionId: 'session-1',
      sidebandEndpoint: 'pipe:qwen',
      token: 'token-1',
      activeCwd: '/repo',
    });
  });

  // 【補足】5 つのキーのどれか 1 つでも欠けると undefined（サイドバンド無効）になることを、
  // キーを 1 つずつ削除して網羅的に検証する。`as const` で配列をリテラル型のタプルにし、
  // delete env[missingKey] が型エラーにならないようにしている。
  it('returns undefined outside worker mode or when required fields are absent', () => {
    expect(readAgentViewWorkerSidebandEnv({})).toBeUndefined();
    for (const missingKey of [
      QWEN_AGENT_VIEW_WORKER,
      QWEN_AGENT_VIEW_SESSION_ID,
      QWEN_AGENT_VIEW_SIDEBAND,
      QWEN_AGENT_VIEW_TOKEN,
      QWEN_AGENT_VIEW_ACTIVE_CWD,
    ] as const) {
      const env = createAgentViewWorkerSidebandEnv({
        sessionId: 'session-1',
        sidebandEndpoint: 'pipe:qwen',
        token: 'token-1',
        activeCwd: '/repo',
      });
      delete env[missingKey];
      expect(readAgentViewWorkerSidebandEnv(env)).toBeUndefined();
    }
  });

  // 【補足】ワーカーイベントが 'workerEvent' 操作として送られ、送信時刻 at・sessionId・token が
  // 自動付与されることを検証する。token はスーパーバイザー側のサイドバンド認可に使われる。
  it('sends worker events through the configured sideband endpoint', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await expect(
      sendAgentViewWorkerEvent(
        {
          type: 'ready',
          cwd: '/repo',
          capabilities: ['ready'],
        },
        env,
      ),
    ).resolves.toEqual({ accepted: true });

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledWith(
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      {
        type: 'ready',
        cwd: '/repo',
        capabilities: ['ready'],
        at: expect.any(String),
        sessionId: 'session-1',
        token: 'token-1',
      },
    );
  });

  // 【補足】ワーカー側からのデタッチ要求（端末の切り離し）も同じ経路で送られることを検証する。
  it('sends detach requests through the configured sideband endpoint', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await sendAgentViewWorkerEvent({ type: 'detach' }, env);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledWith(
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      {
        type: 'detach',
        at: expect.any(String),
        sessionId: 'session-1',
        token: 'token-1',
      },
    );
  });

  // 【補足】制御イベントのポーリング（'workerControl'、タイムアウト 1 秒）を検証する。
  //   1 回目: redraw / prompt / answer は通り、promptId と text を欠く不正な prompt（sequence 4）は除外される
  //   2 回目: 既に受信済み（アクティブ）の promptId と同じ prompt が再配信されても、重複として除外される
  // 重複除外が無いと、同じ追加プロンプトをエージェントが 2 回実行してしまう。
  it('reads worker control events through the configured sideband endpoint', async () => {
    mockCallAgentViewSupervisor.mockResolvedValueOnce({
      events: [
        {
          type: 'redraw',
          sequence: 1,
          at: '2026-07-17T00:00:00.000Z',
        },
        {
          type: 'prompt',
          sequence: 2,
          promptId: 'prompt-1',
          text: 'next step',
          at: '2026-07-17T00:00:01.000Z',
        },
        {
          type: 'answer',
          sequence: 3,
          text: 'yes',
          outcome: 'proceed_once',
          payload: { answers: { 0: 'yes' } },
          at: '2026-07-17T00:00:02.000Z',
        },
        {
          type: 'prompt',
          sequence: 4,
          at: '2026-07-17T00:00:03.000Z',
        },
      ],
    });
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await expect(readAgentViewWorkerControlEvents(env)).resolves.toEqual([
      {
        type: 'redraw',
        sequence: 1,
        at: '2026-07-17T00:00:00.000Z',
      },
      {
        type: 'prompt',
        sequence: 2,
        promptId: 'prompt-1',
        text: 'next step',
        at: '2026-07-17T00:00:01.000Z',
      },
      {
        type: 'answer',
        sequence: 3,
        text: 'yes',
        outcome: 'proceed_once',
        payload: { answers: { 0: 'yes' } },
        at: '2026-07-17T00:00:02.000Z',
      },
    ]);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledWith(
      '/tmp/qwen-agent-view.sock',
      'workerControl',
      {
        sessionId: 'session-1',
        token: 'token-1',
      },
      { timeoutMs: 1000 },
    );

    mockCallAgentViewSupervisor.mockResolvedValueOnce({
      events: [
        {
          type: 'prompt',
          sequence: 3,
          promptId: 'prompt-1',
          text: 'next step',
          at: '2026-07-17T00:00:01.000Z',
        },
      ],
    });
    await expect(readAgentViewWorkerControlEvents(env)).resolves.toEqual([]);
    expect(mockCallAgentViewSupervisor).toHaveBeenLastCalledWith(
      '/tmp/qwen-agent-view.sock',
      'workerControl',
      {
        sessionId: 'session-1',
        token: 'token-1',
      },
      { timeoutMs: 1000 },
    );
  });

  // 【補足】応答が null・空オブジェクト・events が配列でない場合は、例外にせず空配列を返す。
  it('ignores malformed worker control responses', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    for (const response of [null, {}, { events: 'invalid' }]) {
      mockCallAgentViewSupervisor.mockResolvedValueOnce(response);
      await expect(readAgentViewWorkerControlEvents(env)).resolves.toEqual([]);
    }
  });

  // 【補足】状態報告とプロンプト ID の対応付け（correlation）を検証する。worker-sideband.ts の
  // activePrompts は phase を received → ready → accepted と進める:
  //   - prompt を受信: received（この時点の working 報告=呼び出し 2 は前のターンのものなので promptId なし）
  //   - idle 報告: ready（入力受付可能になった。呼び出し 3、まだ promptId なし）
  //   - working 報告: accepted（このプロンプトの実行開始。呼び出し 4 に promptId 付与）
  //   - completed 報告: promptId 付きで送信後、アクティブなプロンプトを解除（呼び出し 5）
  // スーパーバイザーはこれで「送ったプロンプトが受理・完了したか」を判断できる。
  it('correlates state reports with the accepted prompt', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    mockCallAgentViewSupervisor.mockResolvedValueOnce({
      events: [
        {
          type: 'prompt',
          sequence: 1,
          promptId: 'prompt-1',
          text: 'next step',
          at: '2026-07-17T00:00:01.000Z',
        },
      ],
    });
    await readAgentViewWorkerControlEvents(env);
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);
    await reportAgentViewWorkerState({ sessionState: 'idle' }, env);
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);
    await reportAgentViewWorkerState({ sessionState: 'completed' }, env);

    expect(mockCallAgentViewSupervisor).toHaveBeenNthCalledWith(
      2,
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      expect.not.objectContaining({ promptId: expect.any(String) }),
    );
    expect(mockCallAgentViewSupervisor).toHaveBeenNthCalledWith(
      4,
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      expect.objectContaining({
        sessionState: 'working',
        promptId: 'prompt-1',
      }),
    );
    expect(mockCallAgentViewSupervisor).toHaveBeenNthCalledWith(
      5,
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      expect.objectContaining({
        sessionState: 'completed',
        promptId: 'prompt-1',
      }),
    );
  });

  // 【補足】プロンプト受信後の idle 報告が、直前と同一内容のため重複排除されて送信されなくても、
  // phase は ready に進み、続く working 報告に promptId が付くことを検証する
  // （送信回数は idle・ポーリング・working の計 3 回）。
  it('correlates working even when the pre-submit idle report is deduplicated', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await reportAgentViewWorkerState({ sessionState: 'idle' }, env);
    mockCallAgentViewSupervisor.mockResolvedValueOnce({
      events: [
        {
          type: 'prompt',
          sequence: 1,
          promptId: 'prompt-1',
          text: 'next step',
          at: '2026-07-17T00:00:01.000Z',
        },
      ],
    });
    await readAgentViewWorkerControlEvents(env);
    await reportAgentViewWorkerState({ sessionState: 'idle' }, env);
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(3);
    expect(mockCallAgentViewSupervisor).toHaveBeenLastCalledWith(
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      expect.objectContaining({
        sessionState: 'working',
        promptId: 'prompt-1',
      }),
    );
  });

  // 【補足】promptId 付きの状態報告が失敗した場合、最新の報告（completed）を pendingStateReports に
  // 保持し、次の制御ポーリングの前に再送することを検証する。呼び出し順は
  // 1:poll 2:idle 3:working(失敗) 4:completed(失敗) 5:completed(再送) 6:poll なので、
  // 4 回目と 5 回目がどちらも completed + promptId になる。これが無いとスーパーバイザーが
  // プロンプトの完了を知らないままになる。
  it('retries a lost correlated state response on the next control poll', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });
    mockCallAgentViewSupervisor.mockResolvedValueOnce({
      events: [
        {
          type: 'prompt',
          sequence: 1,
          promptId: 'prompt-1',
          text: 'next step',
          at: '2026-07-17T00:00:01.000Z',
        },
      ],
    });
    await readAgentViewWorkerControlEvents(env);
    await reportAgentViewWorkerState({ sessionState: 'idle' }, env);
    mockCallAgentViewSupervisor.mockRejectedValueOnce(
      new Error('response lost'),
    );
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);
    mockCallAgentViewSupervisor.mockRejectedValueOnce(
      new Error('supervisor unavailable'),
    );
    await reportAgentViewWorkerState({ sessionState: 'completed' }, env);
    mockCallAgentViewSupervisor.mockResolvedValueOnce({ events: [] });
    await readAgentViewWorkerControlEvents(env);

    for (const call of [4, 5]) {
      expect(mockCallAgentViewSupervisor).toHaveBeenNthCalledWith(
        call,
        '/tmp/qwen-agent-view.sock',
        'workerEvent',
        expect.objectContaining({
          sessionState: 'completed',
          promptId: 'prompt-1',
        }),
      );
    }
  });

  // 【補足】状態報告は type: 'state' の workerEvent として、詳細（summary/waitingFor など）付きで送られる。
  it('reports worker state through the configured sideband endpoint', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await reportAgentViewWorkerState(
      {
        sessionState: 'needs_input',
        cwd: '/repo',
        summary: 'Waiting for Bash',
        waitingFor: 'Bash',
      },
      env,
    );

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledWith(
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      {
        type: 'state',
        sessionState: 'needs_input',
        cwd: '/repo',
        summary: 'Waiting for Bash',
        waitingFor: 'Bash',
        at: expect.any(String),
        sessionId: 'session-1',
        token: 'token-1',
      },
    );
  });

  // 【補足】以下 3 つは重複排除の粒度を検証する: 同一内容の報告は 1 回だけ送る / 重複判定は
  // セッションごと（別セッションなら同じ内容でも送る）/ 状態が同じでも詳細が変われば送る。
  // 判定キーはイベント全体の JSON.stringify（at を除く）。
  it('does not resend identical worker state reports', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await reportAgentViewWorkerState({ sessionState: 'working' }, env);
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(1);
  });

  it('deduplicates worker state reports per session', async () => {
    const firstEnv = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });
    const secondEnv = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-2',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-2',
      activeCwd: '/repo',
    });

    await reportAgentViewWorkerState({ sessionState: 'working' }, firstEnv);
    await reportAgentViewWorkerState({ sessionState: 'working' }, secondEnv);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(2);
  });

  it('sends same-state reports when details change', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await reportAgentViewWorkerState(
      { sessionState: 'working', summary: 'Running build' },
      env,
    );
    await reportAgentViewWorkerState(
      { sessionState: 'working', summary: 'Waiting for approval' },
      env,
    );

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(2);
  });

  // 【補足】cwd 未指定時は環境変数の activeCwd を使う。process.cwd() は作業ディレクトリが削除されると
  // ENOENT で例外になるため、それを避ける設計（worker-sideband.ts のコメント参照）。
  it('defaults worker state report cwd to the sideband active cwd', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await reportAgentViewWorkerState({ sessionState: 'working' }, env);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledWith(
      '/tmp/qwen-agent-view.sock',
      'workerEvent',
      expect.objectContaining({
        cwd: '/repo',
      }),
    );
  });

  // 【補足】送信に失敗した報告は「送信済み」として記録されないので、同じ内容でも次回は再送される。
  it('retries identical worker state reports after a send failure', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });
    mockCallAgentViewSupervisor
      .mockRejectedValueOnce(new Error('supervisor unavailable'))
      .mockResolvedValueOnce({ accepted: true });

    await reportAgentViewWorkerState({ sessionState: 'working' }, env);
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(2);
  });

  // 【補足】同一内容の報告が同時に 2 つ発生し、1 つ目の送信が失敗した場合、2 つ目は重複扱いされず
  // 実際に送信されることを検証する（成功を確認してから重複キーを記録するため）。
  it('does not deduplicate concurrent state reports before send succeeds', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });
    let rejectFirst: (error: Error) => void = () => {};
    mockCallAgentViewSupervisor
      .mockImplementationOnce(
        () =>
          new Promise<unknown>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce({ accepted: true });

    const first = reportAgentViewWorkerState({ sessionState: 'working' }, env);
    const second = reportAgentViewWorkerState({ sessionState: 'working' }, env);
    rejectFirst(new Error('supervisor unavailable'));

    await Promise.all([first, second]);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(2);
  });

  // 【補足】報告はセッションごとに Promise チェーン（stateReportChains）で直列化される。
  // 1 つ目（working）が終わるまで 2 つ目（needs_input）は送られず（呼び出し 1 回のまま）、
  // その後の working は直前が needs_input なので重複扱いされず送られる。
  // 並行に送ると到着順が入れ替わり、スーパーバイザーが古い状態を最新と誤認しうる。
  it('serializes concurrent state reports before recording dedupe keys', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });
    let resolveFirst: (value: unknown) => void = () => {};
    mockCallAgentViewSupervisor
      .mockImplementationOnce(
        () =>
          new Promise<unknown>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ accepted: true })
      .mockResolvedValueOnce({ accepted: true });

    const first = reportAgentViewWorkerState({ sessionState: 'working' }, env);
    const second = reportAgentViewWorkerState(
      { sessionState: 'needs_input' },
      env,
    );

    await Promise.resolve();
    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(1);

    resolveFirst({ accepted: true });
    await Promise.all([first, second]);
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);

    expect(
      mockCallAgentViewSupervisor.mock.calls.map(
        (call) =>
          ((call as unknown[])[2] as { sessionState?: string } | undefined)
            ?.sessionState,
      ),
    ).toEqual(['working', 'needs_input', 'working']);
  });

  // 【補足】ワーカーモードでない（通常の対話 CLI として起動された）場合、イベント送信・制御読み取り・
  // ハートビートはすべて何もしない。通常利用時に余計な IPC が発生しないことの保証。
  it('skips worker events, control reads, and heartbeats outside worker mode', async () => {
    await expect(
      sendAgentViewWorkerEvent({ type: 'heartbeat' }, {}),
    ).resolves.toBeUndefined();
    await expect(readAgentViewWorkerControlEvents({})).resolves.toEqual([]);
    expect(startAgentViewWorkerHeartbeat({})).toBeUndefined();

    expect(mockCallAgentViewSupervisor).not.toHaveBeenCalled();
  });

  // 【補足】working → needs_input（失敗）→ working の順のとき、最後の working は再送される。
  // 失敗で記録済みキーが消えるため、スーパーバイザーが受け取った最後の状態と食い違わない。
  it('re-sends a state after an intervening failed report', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });

    await reportAgentViewWorkerState({ sessionState: 'working' }, env);
    mockCallAgentViewSupervisor.mockRejectedValueOnce(new Error('offline'));
    await reportAgentViewWorkerState({ sessionState: 'needs_input' }, env);
    await reportAgentViewWorkerState({ sessionState: 'working' }, env);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(3);
  });

  // 【補足】同一内容の報告が同時に 2 つ発生し、1 つ目が成功した場合は、直列化された 2 つ目が
  // 重複として省略され、送信は 1 回だけになる。
  it('sends one event for concurrent identical state reports', async () => {
    const env = createAgentViewWorkerSidebandEnv({
      sessionId: 'session-1',
      sidebandEndpoint: '/tmp/qwen-agent-view.sock',
      token: 'token-1',
      activeCwd: '/repo',
    });
    let release: (value: unknown) => void = () => {};
    mockCallAgentViewSupervisor.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const first = reportAgentViewWorkerState({ sessionState: 'working' }, env);
    const second = reportAgentViewWorkerState({ sessionState: 'working' }, env);
    release({ accepted: true });
    await Promise.all([first, second]);

    expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(1);
  });

  it('skips worker state reports outside worker mode', async () => {
    await reportAgentViewWorkerState({ sessionState: 'idle' }, {});

    expect(mockCallAgentViewSupervisor).not.toHaveBeenCalled();
  });

  // 【補足】ハートビート（生存通知）は一定間隔で送られ、dispose() 後は止まることを検証する。
  // vi.useFakeTimers() で setInterval を仮想時間で進め、実時間を待たずに検証している。
  // スーパーバイザー側は受信時に lastHeartbeatAt を記録する（supervisor-process.ts の
  // applyWorkerHeartbeatEvent()）。【推測】途絶えたワーカーの検出に使われる。
  it('sends heartbeat events until disposed', async () => {
    vi.useFakeTimers();
    try {
      const env = createAgentViewWorkerSidebandEnv({
        sessionId: 'session-1',
        sidebandEndpoint: '/tmp/qwen-agent-view.sock',
        token: 'token-1',
        activeCwd: '/repo',
      });

      const heartbeat = startAgentViewWorkerHeartbeat(env, 100);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(100);

      expect(mockCallAgentViewSupervisor).toHaveBeenCalledWith(
        '/tmp/qwen-agent-view.sock',
        'workerEvent',
        {
          type: 'heartbeat',
          at: expect.any(String),
          sessionId: 'session-1',
          token: 'token-1',
        },
      );
      expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(2);

      heartbeat?.dispose();
      mockCallAgentViewSupervisor.mockClear();
      await vi.advanceTimersByTimeAsync(100);
      expect(mockCallAgentViewSupervisor).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ハートビート送信の失敗は握りつぶされ、未処理の Promise 拒否でワーカーが落ちないことを検証する。
  it('ignores heartbeat send failures', async () => {
    vi.useFakeTimers();
    try {
      const env = createAgentViewWorkerSidebandEnv({
        sessionId: 'session-1',
        sidebandEndpoint: '/tmp/qwen-agent-view.sock',
        token: 'token-1',
        activeCwd: '/repo',
      });
      mockCallAgentViewSupervisor.mockRejectedValueOnce(
        new Error('supervisor unavailable'),
      );

      const heartbeat = startAgentViewWorkerHeartbeat(env, 100);
      await vi.advanceTimersByTimeAsync(100);

      expect(mockCallAgentViewSupervisor).toHaveBeenCalledTimes(1);
      heartbeat?.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
