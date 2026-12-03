// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  useContextUsageControls,
  type ContextUsageControls,
} from './useContextUsageControls';

// 【補足】このファイルの役割: useContextUsageControls.ts のテスト。このフックは
// 「コンテキスト使用量」パネルの圧縮ボタン用に、/compress の送信 → 完了待ち →
// getContextUsage() による使用量の再取得、という一連の処理と、その可否（canCompress）・
// 実行中（compressing）・結果（result）を提供する。
// テストの主眼は「非同期処理の途中で状況が変わったときに、古い処理の結果が新しい
// セッションへ紛れ込まないこと」:
// - セッション/ワークスペースの切り替え、アンマウント、クライアント差し替え（generation）、
//   同一セッションの再接続（recovery）が途中で起きたときの result の扱い
// - 古い compress コールバックを後から呼んでも実行されないこと
// - コマンド失敗（failed）と使用量再取得の失敗（refreshFailed）の区別
// 【補足】<StrictMode> で描画しているのは、開発モードで effect が 2 回実行されても
// 正しく動くこと（mounted フラグなどの扱い）も合わせて確認するため。

// 【補足】act() 使用時の警告を抑える React のテスト環境フラグ。roots は後片付け用に
// 生成した React ルートを溜め、各テスト後にすべてアンマウントする。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => act(() => roots.splice(0).forEach((root) => root.unmount())));

// 【補足】外から resolve/reject できる Promise を作るヘルパー（Deferred パターン）。
// テスト側が「コマンド完了」「使用量の読み込み完了」のタイミングを自由に制御でき、
// その途中でセッション切り替えなどを差し込める。`let resolve!:` の `!` は
// 「代入前に使わないので未初期化エラーを出さないで」という明確代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】daemon が返すコンテキスト使用量のダミー（100 トークン中 30 使用）。
// sessionId を変えると「別セッションの読み込み結果」を表現できる。
function usage(sessionId = 'session-a'): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'test',
      totalTokens: 30,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 5,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: 15,
        freeSpace: 60,
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: true,
    },
  };
}

// 【補足】フックを描画し、テストから状況を操作するためのハンドル（h）を返す。
// - command / read: sendPrompt('/compress') と getContextUsage() が返す Deferred
// - connection: 接続状態。既定は session-a・接続済み・ゴールなし・'compress' コマンドあり
// - generation: クライアント差し替え（セッション変更も含む）で増える世代番号
// - recovery: 同一セッションの再接続で増える番号
// - captureOwner: 呼ばれた時点の世代を覚え、isCurrent() で「まだ同じ所有者か」を返す
//   ownerGuard のモック。includeRecovery 指定時は再接続も所有者変更とみなす。
// 返り値の recover() / replaceClient() / update() / unmount() で途中の状況変化を再現する。
function mount() {
  const command = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
  const read = deferred<DaemonSessionContextUsageStatus>();
  const onBeforeCompress = vi.fn();
  const sendPrompt = vi.fn().mockReturnValue(command.promise);
  const getContextUsage = vi.fn().mockReturnValue(read.promise);
  const actions = {
    sendPrompt,
    getContextUsage,
  } as unknown as DaemonSessionActions;
  let connection: DaemonConnectionState = {
    sessionId: 'session-a',
    workspaceCwd: '/workspace',
    status: 'connected',
    goalState: { v: 2, goal: null, activity: 'idle' },
    commands: [
      { name: 'compress', description: '', source: 'builtin-command' },
    ],
  };
  let generation = 0;
  let recovery = 0;
  const captureOwner = vi.fn((options?: { includeRecovery?: boolean }) => {
    const captured = generation;
    const capturedRecovery = recovery;
    return {
      isCurrent: () =>
        generation === captured &&
        (!options?.includeRecovery || recovery === capturedRecovery),
    };
  });
  const ownerGuard = { capture: captureOwner };
  let busy = false;
  let writeBlocked = false;
  let latest: ContextUsageControls | undefined;
  function Probe() {
    latest = useContextUsageControls({
      connection,
      actions,
      ownerGuard,
      busy,
      writeBlocked,
      onBeforeCompress,
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const render = () =>
    act(() =>
      root.render(
        <StrictMode>
          <Probe />
        </StrictMode>,
      ),
    );
  render();
  return {
    command,
    read,
    sendPrompt,
    getContextUsage,
    onBeforeCompress,
    captureOwner,
    get controls() {
      return latest!;
    },
    recover() {
      recovery++;
      render();
    },
    replaceClient() {
      generation++;
      render();
    },
    update(
      patch: Partial<DaemonConnectionState>,
      active = false,
      blocked = false,
    ) {
      if (
        patch.sessionId !== undefined &&
        patch.sessionId !== connection.sessionId
      )
        generation++;
      connection = { ...connection, ...patch };
      busy = active;
      writeBlocked = blocked;
      render();
    },
    unmount() {
      act(() => root.unmount());
      roots.splice(roots.indexOf(root), 1);
    },
  };
}

describe('useContextUsageControls', () => {
  // 【補足】captureOwner() は includeRecovery: true で取得されるため、再接続（recover）
  // 後は古いスナップショットが無効になる。セッション切替や元に戻した場合も古いものは無効。
  it('captures recovery-aware owners for retained counter reconciliation', () => {
    const h = mount();
    const original = h.controls.captureOwner();
    expect(original.isCurrent()).toBe(true);
    h.recover();
    expect(original.isCurrent()).toBe(false);
    expect(h.captureOwner).toHaveBeenLastCalledWith({ includeRecovery: true });
    expect(h.controls.captureOwner().isCurrent()).toBe(true);
    h.update({ sessionId: 'session-b' });
    expect(original.isCurrent()).toBe(false);
    expect(h.controls.captureOwner().isCurrent()).toBe(true);
    h.update({ sessionId: 'session-a' });
    expect(original.isCurrent()).toBe(false);
    expect(h.controls.captureOwner().isCurrent()).toBe(true);
  });

  // 【補足】同一セッションの再接続は compress 自身の所有者判定（includeRecovery なし）
  // では所有者変更とみなさないので、コマンド中・読み込み中のどちらで起きても completed になる。
  it.each(['command', 'reading'])(
    'settles compression after same-session recovery during the %s',
    async (phase) => {
      const h = mount();
      let operation!: Promise<void>;
      act(() => {
        operation = h.controls.compress();
      });
      if (phase === 'command') h.recover();
      await act(async () => h.command.resolve({ stopReason: 'end_turn' }));
      if (phase === 'reading') h.recover();
      expect(h.controls.compressing).toBe(true);
      await act(async () => {
        h.read.resolve(usage());
        await operation;
      });
      expect(h.controls.result).toEqual({ kind: 'completed', usage: usage() });
      expect(h.controls.compressing).toBe(false);
    },
  );

  // 【補足】クライアント差し替え（generation 増加）が途中で起きた場合:
  // 実行中表示は維持して二重送信を防ぎ、完了（成功・失敗どちらでも）したら
  // 結果が不明なので 'interrupted' を報告する。その後は再び圧縮できること。
  it.each([
    ['command', 'resolve'],
    ['command', 'reject'],
    ['reading', 'resolve'],
    ['reading', 'reject'],
  ] as const)(
    'keeps compression pending across client replacement during the %s, then reports an unknown outcome on %s',
    async (phase, settlement) => {
      const h = mount();
      let operation!: Promise<void>;
      act(() => {
        operation = h.controls.compress();
      });
      if (phase === 'reading') {
        await act(async () => h.command.resolve({ stopReason: 'end_turn' }));
      }
      h.replaceClient();
      expect(h.controls.compressing).toBe(true);
      expect(h.controls.canCompress).toBe(false);
      act(() => void h.controls.compress());
      expect(h.sendPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        if (settlement === 'reject') {
          (phase === 'command' ? h.command : h.read).reject(
            new Error('offline'),
          );
        } else if (phase === 'command') {
          h.command.resolve({ stopReason: 'end_turn' });
        } else h.read.resolve(usage());
        await operation;
      });
      expect(h.controls.compressing).toBe(false);
      expect(h.controls.canCompress).toBe(true);
      expect(h.controls.result).toEqual({ kind: 'interrupted' });
      expect(h.getContextUsage).toHaveBeenCalledTimes(
        phase === 'command' ? 0 : 1,
      );
      h.sendPrompt.mockResolvedValueOnce({ stopReason: 'cancelled' });
      await act(async () => h.controls.compress());
      expect(h.sendPrompt).toHaveBeenCalledTimes(2);
      expect(h.controls.result).toEqual({ kind: 'cancelled' });
    },
  );

  // 【補足】一度別のセッション/ワークスペースへ移って戻ってきたとき、移る前に始めた
  // 処理や古いコールバックが「復活」して結果を表示したり再送信したりしないこと。
  it.each(['sessionId', 'workspaceCwd'] as const)(
    'does not resurrect a pending operation or callback after leaving and returning to %s',
    async (field) => {
      const h = mount();
      const original = h.controls.compress;
      let operation!: Promise<void>;
      act(() => {
        operation = original();
      });
      h.update({ [field]: field === 'sessionId' ? 'session-b' : '/other' });
      h.update({ [field]: field === 'sessionId' ? 'session-a' : '/workspace' });
      expect(h.controls.compressing).toBe(false);
      await act(async () => {
        await original();
        h.command.resolve({ stopReason: 'end_turn' });
        await operation;
      });
      expect(h.sendPrompt).toHaveBeenCalledOnce();
      expect(h.getContextUsage).not.toHaveBeenCalled();
      expect(h.controls.result).toBeUndefined();
    },
  );

  // 【補足】正常系: 連打しても送信は 1 回、onBeforeCompress は送信より前に 1 回、
  // '/compress' は入力履歴に残さず送る。コマンド完了後に silent + syncCounters で
  // 使用量を読み、読み終わるまで compressing は true のまま。最後に completed。
  it('waits for completion, submits once, and reads fresh usage through the owner', async () => {
    const h = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
      void h.controls.compress();
    });
    expect(h.onBeforeCompress).toHaveBeenCalledOnce();
    expect(h.onBeforeCompress.mock.invocationCallOrder[0]).toBeLessThan(
      h.sendPrompt.mock.invocationCallOrder[0],
    );
    expect(h.sendPrompt).toHaveBeenCalledExactlyOnceWith('/compress', {
      suppressInputHistory: true,
    });
    expect(h.getContextUsage).not.toHaveBeenCalled();
    expect(h.controls.compressing).toBe(true);
    expect(h.controls.canCompress).toBe(false);
    await act(async () => h.command.resolve({ stopReason: 'end_turn' }));
    expect(h.getContextUsage).toHaveBeenCalledExactlyOnceWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(h.controls.compressing).toBe(true);
    await act(async () => {
      h.read.resolve(usage());
      await operation;
    });
    expect(h.controls.result).toEqual({ kind: 'completed', usage: usage() });
    expect(h.controls.canCompress).toBe(true);
  });

  it.each([
    { status: 'disconnected' as const },
    { status: 'error' as const },
    { loadingTranscript: true },
    { catchingUp: true },
    { goalState: undefined },
    {
      goalState: {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'g1',
          revision: 1,
          objective: 'ship it',
          status: 'active',
          evidenceCursor: { recordId: null },
          turnCount: 0,
          activeTimeMs: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      },
    },
    { commands: undefined },
    { commands: [] },
    {
      commands: [
        { name: 'compress', description: '', source: 'custom-command' },
      ],
    },
  ])('rejects a stale callback after availability changes: %j', (patch) => {
    // 【補足】切断・エラー・トランスクリプト読み込み中・追いつき中・ゴール状態不明・
    // ゴール実行中・コマンド一覧なし・'compress' が組み込みでない、のいずれかになったら
    // canCompress が false になり、変化前に取得した古い compress も送信しないこと。
    // %j は各パッチを JSON 文字列としてテスト名に埋め込む書式。
    const h = mount();
    const old = h.controls.compress;
    h.update(patch as Partial<DaemonConnectionState>);
    expect(h.controls.canCompress).toBe(false);
    act(() => void old());
    expect(h.sendPrompt).not.toHaveBeenCalled();
    expect(h.onBeforeCompress).not.toHaveBeenCalled();
  });

  it.each([
    [true, false],
    [false, true],
  ])(
    // 【補足】エージェント処理中（busy）や書き込み保留中（writeBlocked）は圧縮不可。
    'blocks active work or a pending write (busy=%s, blocked=%s)',
    (busy, blocked) => {
      const h = mount();
      const old = h.controls.compress;
      h.update({}, busy, blocked);
      act(() => void old());
      expect(h.sendPrompt).not.toHaveBeenCalled();
      expect(h.onBeforeCompress).not.toHaveBeenCalled();
      expect(h.controls.canCompress).toBe(false);
    },
  );

  // 【補足】以下 3 つ: セッション変更・ワークスペース変更・アンマウントの後に、古い
  // compress を呼んでも送信しない（別セッションに /compress が飛ぶ事故を防ぐ）。
  it('does not run an old session callback against the replacement session', async () => {
    const h = mount();
    const old = h.controls.compress;
    h.update({ sessionId: 'session-b' });
    await act(async () => old());
    expect(h.sendPrompt).not.toHaveBeenCalled();
    expect(h.onBeforeCompress).not.toHaveBeenCalled();
  });

  it('rejects the old workspace callback and allows the current one', async () => {
    const h = mount();
    const old = h.controls.compress;
    h.update({ workspaceCwd: '/other' });
    await act(async () => old());
    expect(h.sendPrompt).not.toHaveBeenCalled();
    expect(h.onBeforeCompress).not.toHaveBeenCalled();
    act(() => void h.controls.compress());
    expect(h.sendPrompt).toHaveBeenCalledExactlyOnceWith('/compress', {
      suppressInputHistory: true,
    });
  });

  it('does not submit through a callback after unmount', async () => {
    const h = mount();
    const old = h.controls.compress;
    h.unmount();
    await act(async () => old());
    expect(h.sendPrompt).not.toHaveBeenCalled();
    expect(h.onBeforeCompress).not.toHaveBeenCalled();
  });

  // 【補足】読み込み結果が別セッションのもの、またはコンテキストウィンドウが 0
  // （使用量を取得できていない）なら completed ではなく refreshFailed にする。
  it.each(['wrong-session', 'unavailable'] as const)(
    'does not report an invalid reading as completion: %s',
    async (kind) => {
      const h = mount();
      let operation!: Promise<void>;
      act(() => {
        operation = h.controls.compress();
      });
      await act(async () => h.command.resolve({ stopReason: 'end_turn' }));
      const reading = usage(
        kind === 'wrong-session' ? 'session-b' : 'session-a',
      );
      if (kind === 'unavailable') {
        reading.usage.totalTokens = 0;
        reading.usage.contextWindowSize = 0;
      }
      await act(async () => {
        h.read.resolve(reading);
        await operation;
      });
      expect(h.controls.result).toEqual({ kind: 'refreshFailed' });
      expect(h.controls.canCompress).toBe(true);
    },
  );

  // 【補足】コマンド完了前にセッション切替/アンマウントしたら、完了後も使用量を読まない。
  it.each(['switch', 'unmount'] as const)(
    'ignores completion after source %s',
    async (change) => {
      const h = mount();
      let operation!: Promise<void>;
      act(() => {
        operation = h.controls.compress();
      });
      if (change === 'switch') h.update({ sessionId: 'session-b' });
      else h.unmount();
      await act(async () => {
        h.command.resolve({ stopReason: 'end_turn' });
        await operation;
      });
      expect(h.getContextUsage).not.toHaveBeenCalled();
      if (change === 'switch') expect(h.controls.result).toBeUndefined();
    },
  );

  // 【補足】読み込み中にセッションが切り替わったら、遅れて届いた結果は新セッションに表示しない。
  it('does not apply a delayed read to a replacement session', async () => {
    const h = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    await act(async () => h.command.resolve({ stopReason: 'end_turn' }));
    h.update({ sessionId: 'session-b' });
    await act(async () => {
      h.read.resolve(usage());
      await operation;
    });
    expect(h.controls.result).toBeUndefined();
    expect(h.controls.canCompress).toBe(true);
  });

  // 【補足】stopReason が 'cancelled'（ユーザーが中断）なら cancelled とし、使用量は読まない。
  it('reports cancellation without claiming success or refreshing', async () => {
    const h = mount();
    let operation!: Promise<void>;
    act(() => {
      operation = h.controls.compress();
    });
    await act(async () => {
      h.command.resolve({ stopReason: 'cancelled' });
      await operation;
    });
    expect(h.controls.result).toEqual({ kind: 'cancelled' });
    expect(h.getContextUsage).not.toHaveBeenCalled();
  });

  it.each(['command', 'read'] as const)(
    // 【補足】session-a で圧縮中に session-b へ切り替え、session-b で新たに圧縮を開始。
    // その後 session-a 側の古いコマンド/読み込みが完了しても、session-b の実行中状態を
    // 解除したり結果を上書きしたりしないこと。mockReturnValueOnce で 2 回目の呼び出し用に
    // 別の Deferred を返させている。
    'keeps the replacement compression active when a stale %s settles',
    async (stage) => {
      const h = mount();
      let first!: Promise<void>;
      act(() => {
        first = h.controls.compress();
      });
      if (stage === 'read') {
        await act(async () => h.command.resolve({ stopReason: 'end_turn' }));
      }
      h.update({ sessionId: 'session-b' });
      expect(h.controls.canCompress).toBe(true);
      expect(h.controls.compressing).toBe(false);
      expect(h.controls.result).toBeUndefined();
      const nextCommand = deferred<{ stopReason: 'end_turn' }>();
      const nextRead = deferred<DaemonSessionContextUsageStatus>();
      h.sendPrompt.mockReturnValueOnce(nextCommand.promise);
      h.getContextUsage.mockReturnValueOnce(nextRead.promise);
      let second!: Promise<void>;
      act(() => {
        second = h.controls.compress();
      });
      expect(h.sendPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        if (stage === 'command') h.command.resolve({ stopReason: 'end_turn' });
        else h.read.resolve(usage());
        await first;
      });
      expect(h.controls.compressing).toBe(true);
      expect(h.controls.result).toBeUndefined();
      act(() => void h.controls.compress());
      expect(h.sendPrompt).toHaveBeenCalledTimes(2);
      await act(async () => nextCommand.resolve({ stopReason: 'end_turn' }));
      await act(async () => {
        nextRead.resolve(usage('session-b'));
        await second;
      });
      expect(h.controls.result).toEqual({
        kind: 'completed',
        usage: usage('session-b'),
      });
      h.sendPrompt.mockResolvedValueOnce({ stopReason: 'cancelled' });
      await act(async () => h.controls.compress());
      expect(h.sendPrompt).toHaveBeenCalledTimes(3);
      expect(h.controls.result).toEqual({ kind: 'cancelled' });
    },
  );

  // 【補足】/compress 自体の失敗は failed、圧縮は成功したが使用量の再取得に失敗した場合は
  // refreshFailed と区別して報告する（UI で表示メッセージを変えるため）。
  it('distinguishes command failure from post-compression read failure', async () => {
    for (const failRead of [false, true]) {
      const h = mount();
      let operation!: Promise<void>;
      act(() => {
        operation = h.controls.compress();
      });
      await act(async () => {
        if (failRead) {
          h.command.resolve({ stopReason: 'end_turn' });
          await Promise.resolve();
          h.read.reject(new Error('read failed'));
        } else h.command.reject(new Error('compression failed'));
        await operation;
      });
      expect(h.controls.result).toEqual({
        kind: failRead ? 'refreshFailed' : 'failed',
      });
      expect(h.controls.canCompress).toBe(true);
      expect(h.sendPrompt).toHaveBeenCalledTimes(1);
    }
  });
});
