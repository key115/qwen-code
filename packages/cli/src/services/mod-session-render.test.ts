/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  ModRenderHost,
  ModRuntime,
} from '@qwen-code/qwen-code-core/mods/runtime.js';
import {
  ENGINE_NODE,
  type ModAssistantMessageInput,
  type ModBandInput,
  type ModRenderElement,
  type ModRenderSite,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import type { ModToolCall } from '@qwen-code/qwen-code-core/mods/tool-events.js';
import { MOD_MAX_BYTES } from '@qwen-code/qwen-code-core/mods/types.js';
import { ModSession, type ModTerminalHost } from './mod-session.js';

// 【補足】このファイルの役割: ./mod-session.ts の ModSession のうち「Mod による UI 描画（ui.render）」まわりの単体テスト。
// 描画対象は 2 種類ある:
//   - バンド（band）: ターミナルの入力欄の上（AbovePrompt）に Mod が描く領域。setRenderInput() で入力を受け取り、
//     レート制御（約 30fps、遅い描画の後は 10fps）・リサイズ後の待機（150ms）を掛けて runtime.render() を呼び、
//     結果のツリーを host.draw() に渡す。
//   - 行（row）: トランスクリプトの 1 行（AssistantMessage など）。ターミナルは watchRow()/rowProps()、
//     デスクトップ（ACP）クライアントは askRow() で Mod に書き換えてもらう（内部は ./mod-rows.ts の ModRows）。
// 検証観点は、描画のタイミング（フェイクタイマーで時間を進めて確認）、セッション切替（/clear・/resume）時の
// 取り消しと再描画、ツール呼び出しフックとの直列化、ワーカー失敗やタイムアウト時の振る舞いなど。
// Mod の読み込み（discovery）とランタイム（ModRuntime.createGroup）はモックで、runtime は偽物のオブジェクト。

// 【補足】vi.mock より先に評価される必要があるモック関数は vi.hoisted() の中で作る。
const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  dependencies: vi.fn(),
  create: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/mods/discovery.js', () => ({
  loadModSource: mocks.load,
  loadModDependencies: mocks.dependencies,
}));
vi.mock('@qwen-code/qwen-code-core/mods/runtime.js', () => ({
  ModRuntime: { createGroup: mocks.create },
}));

// 【補足】バンド（AbovePrompt）の描画入力を作るヘルパー。columns/rows は端末の幅/高さ、maxRows はバンドに
// 使える最大行数、isWorking はエージェントが応答生成中かどうか。既定値は 80x24、maxRows 8。
const input = ({
  columns = 80,
  rows = 24,
  maxRows = 8,
  isWorking = false,
}: {
  columns?: number;
  rows?: number;
  maxRows?: number;
  isWorking?: boolean;
} = {}): ModBandInput => ({
  surface: 'terminal',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  viewport: { columns, rows, isFullscreen: false },
  props: {
    hasSurvey: false,
    isWorking,
    maxRows,
    bodyColumns: columns - 5,
    scroll: { offset: 0, bodyRows: maxRows - 1 },
    view: {},
  },
});

// 【補足】Mod が返す描画ツリー（Ink の Box/Text 相当の要素）の 1 行分。偽 runtime.render は列数をテキストにした
// line() を返すので、host.draw の引数を見れば「どの幅の入力で描画されたか」が分かる。
const line = (text: string): ModRenderElement => ({
  type: 'Box',
  children: [{ type: 'Text', children: [text] }],
});

// 【補足】トランスクリプト行（ターミナルのアシスタント返答）のサンプル。
const replyRow: ModAssistantMessageInput = {
  surface: 'terminal',
  component: 'AssistantMessage',
  requestId: '1',
  props: { text: 'Original', isFirstOfReply: true },
};

// 【補足】外から resolve できる Promise。遅い描画やツール実行を任意のタイミングで完了させるのに使う。
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Mod session renders', () => {
  const sessions: ModSession[] = [];

  // 【補足】setTimeout と Date をフェイクにし、vi.advanceTimersByTimeAsync(ms) で時間を進めて描画タイミングを検証する。
  // Promise（マイクロタスク）は本物のままなので、非同期処理自体は通常どおり進む。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(sessions.splice(0).map((session) => session.close()));
    vi.resetAllMocks();
  });

  // 【補足】テスト用 ModSession を組み立てるヘルパー。
  //   sites: ホストが描画する場所（既定はバンドのみ）、desktop: true なら ACP（デスクトップ）ホスト。
  //   extension: Mod を含む拡張機能 1 個（isActive を false にすると「無効化された」状態を作れる）。
  //   config: Config の偽物。Mods を許可する条件（信頼済み・フック有効など）をすべて満たすようにしてある。
  //   runtime: ModRuntime の偽物。render は描画のたびに order に 'render <列数>' を記録し、end は 'end' を記録する
  //            （呼ばれた順序をテストで確認するため）。runTool はツールフックで、そのまま本物の処理（next）を呼ぶ。
  //   host: ターミナルホストの偽物。draw(ツリー, 描画した Mod 名) が呼ばれたかを記録する。
  //   renderHost(): ModRuntime.createGroup に渡された 10 番目の引数（描画ホスト: sites と invalidate を持つ）を取り出す。
  //            Mod 側が「再描画して」と要求する経路（invalidate）をテストから叩くために使う。
  function setup({
    sites = ['AbovePrompt'],
    desktop = false,
  }: { sites?: readonly ModRenderSite[]; desktop?: boolean } = {}) {
    const sessionId = vi.fn(() => 'session-1');
    const extension = {
      id: 'id',
      name: 'token-weather',
      version: '0.1.0',
      path: '/mod',
      isActive: true,
    };
    const config = {
      getSessionId: sessionId,
      getTargetDir: () => '/workspace',
      getProjectRoot: () => '/workspace',
      getModel: () => 'model',
      getCliVersion: () => '1.2.3',
      getExtensions: () => [extension],
      isInteractive: () => !desktop,
      getExperimentalZedIntegration: () => desktop,
      isTrustedFolder: () => true,
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      getExecutionEnvironment: () => undefined,
      getExecutionEnvironmentFactory: () => undefined,
      getHookSystem: () => undefined,
      getSandbox: () => undefined,
      isSessionAgentSession: () => false,
      getChatRecordingService: () => undefined,
      getContentGeneratorConfig: () => undefined,
      getResumedSessionData: () => undefined,
    };
    const order: string[] = [];
    const runtime = {
      hasToolHooks: false,
      renderHooks: ['token-weather'],
      renderHooksFor(site: ModRenderSite): readonly string[] {
        return sites.includes(site) ? this.renderHooks : [];
      },
      turnHooks: { start: false, complete: [] as string[] },
      getCommands: () => [],
      runTool: vi.fn<ModToolCall>(async (call, next, signal) =>
        next(call, signal, async (_input, verdict) => verdict),
      ),
      render: vi.fn<ModRuntime['render']>(async (request) => {
        order.push(`render ${request.viewport?.columns}`);
        return { tree: line(`${request.viewport?.columns}`), notes: [] };
      }),
      end: vi.fn(async () => {
        order.push('end');
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    mocks.load.mockResolvedValue({
      root: '/mod',
      entry: '/mod/entry.js',
      source: 'export function register() {}',
      dependencies: [],
    });
    mocks.dependencies.mockResolvedValue([]);
    mocks.create.mockResolvedValue(runtime);
    const host = {
      surface: 'terminal' as const,
      log: vi.fn(),
      presentation: () => ({ isFullscreen: false, columns: 80 }),
      sites: () => sites,
      draw: vi.fn<NonNullable<ModTerminalHost['draw']>>(),
    };
    const session = new ModSession(
      config as unknown as Config,
      desktop
        ? { surface: 'desktop', log: host.log, sites: () => sites }
        : host,
    );
    sessions.push(session);
    const renderHost = () =>
      mocks.create.mock.lastCall![9] as ModRenderHost | undefined;
    return { config, runtime, host, session, order, renderHost, extension };
  }

  // 【補足】initialize()（Mod の読み込みと session.start）が終わる前は描画せず、終わった後に保留中の入力で
  // 1 回描画し、Mod が返したツリーと描画した Mod 名を host.draw に渡すことを確認する。
  it('renders after session.start and draws the tree the chain settled on', async () => {
    const { session, runtime, host, renderHost } = setup();
    session.setRenderInput(input());
    expect(runtime.render).not.toHaveBeenCalled();
    await session.initialize(new AbortController().signal);
    expect(renderHost()?.sites).toEqual(['AbovePrompt']);
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.render).toHaveBeenCalledOnce();
    expect(runtime.render.mock.calls[0][0]).toEqual(input());
    expect(host.draw).toHaveBeenCalledWith(line('80'), 'token-weather');
  });

  // 【補足】描画中にセッションが切り替わる（/clear または /resume）と、実行中の描画の AbortSignal が中断され、
  // 古いセッションの描画結果（'old-session'）は表示されない。その後、新しいセッションで描画し直される。
  it.each(['clear', 'resume'] as const)(
    'cancels a pending render and suppresses its result on %s',
    async (reason) => {
      const { session, config, runtime, host } = setup();
      await session.initialize(new AbortController().signal);
      runtime.render.mockImplementationOnce(async (_input, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { tree: line('old-session'), notes: [] };
      });
      session.setRenderInput(input());
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.render).toHaveBeenCalledOnce();
      const renderSignal = runtime.render.mock.calls[0][1];
      config.getSessionId.mockReturnValue('session-2');
      await session.syncSession(reason);
      expect(renderSignal.aborted).toBe(true);
      expect(host.draw).not.toHaveBeenCalledWith(
        line('old-session'),
        'token-weather',
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(host.draw).toHaveBeenLastCalledWith(line('80'), 'token-weather');
    },
  );

  // 【補足】invalidateTools()（セッション切替の開始でディスパッチを取り消す）→ restoreTools()（切替が取りやめになり
  // 元に戻す）の流れで、取り消された描画の結果は捨て、改めて描画し直すことを確認する。
  it('renders again when a session switch is rolled back', async () => {
    const { session, runtime, host } = setup();
    await session.initialize(new AbortController().signal);
    runtime.render.mockImplementationOnce(async (_input, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { tree: line('cancelled'), notes: [] };
    });
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(0);
    session.invalidateTools();
    await session.restoreTools();
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.draw).not.toHaveBeenCalledWith(
      line('cancelled'),
      'token-weather',
    );
    expect(host.draw).toHaveBeenLastCalledWith(line('80'), 'token-weather');
  });

  // 【補足】ターミナルがどの描画場所も持たない（sites が空）場合、Mod に描画ホストを渡さず、描画もしない。
  it('offers no site and renders nothing where the terminal draws none', async () => {
    const { session, runtime, renderHost } = setup({ sites: [] });
    await session.initialize(new AbortController().signal);
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(200);
    expect(renderHost()).toBeUndefined();
    expect(runtime.render).not.toHaveBeenCalled();
  });

  // 【補足】setRenderInput() の再描画条件を時間を追って確認する:
  // 1. 最初の入力で描画（render 80）。
  // 2. 端末の高さ（rows）だけ変わっても描画しない（描画キーに高さは含まれない）。
  // 3. isWorking が変わる（props の変化）とすぐ描画（2 回目、幅は 80 のまま）。
  // 4. 幅を 90→100→110 と 100ms 間隔で変えている間は描画しない（リサイズは 150ms 落ち着くまで待つ。
  //    変わるたびに待ち時間がリセットされる）。最後の変更から 150ms 経って render 110（3 回目）。
  // 5. maxRows の変化もリサイズ扱いで、149ms では描画されず 150ms で 4 回目が maxRows: 10 で走る。
  it('renders on a change of the input key, a resize once it settles, and not for height alone', async () => {
    const { session, runtime, order } = setup();
    await session.initialize(new AbortController().signal);
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(100);
    session.setRenderInput(input({ rows: 30 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(runtime.render).toHaveBeenCalledOnce();
    session.setRenderInput(input({ isWorking: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.render).toHaveBeenCalledTimes(2);
    for (const columns of [90, 100, 110]) {
      session.setRenderInput(input({ columns, isWorking: true }));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(runtime.render).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50);
    session.setRenderInput(input({ columns: 110, maxRows: 10 }));
    await vi.advanceTimersByTimeAsync(149);
    expect(order).toEqual(['render 80', 'render 80', 'render 110']);
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.render).toHaveBeenCalledTimes(4);
    expect(runtime.render.mock.calls[3][0]).toMatchObject({
      props: { maxRows: 10 },
    });
  });

  // 【補足】描画中に再描画要求が何度来ても（invalidate × 3 と入力変更）、実行中の描画は取り消さず（signal は未中断）、
  // 待機する描画は 1 つにまとめられる。完了後の 2 回目の描画はその時点の最新入力（isWorking: true）を読む。
  // 実行中の描画を取り消さないのは、ワーカーが処理しきれない取り消しが全 Mod を終了させてしまうため。
  it('folds requests into one waiting render and never cancels a running one', async () => {
    const { session, runtime, order, renderHost } = setup();
    await session.initialize(new AbortController().signal);
    const release = deferred();
    runtime.render.mockImplementationOnce(async (request, signal) => {
      order.push(`render ${request.viewport?.columns}`);
      await release.promise;
      expect(signal.aborted).toBe(false);
      return { tree: line('slow'), notes: [] };
    });
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 3; i++) renderHost()!.invalidate('token-weather');
    session.setRenderInput(input({ isWorking: true }));
    await vi.advanceTimersByTimeAsync(500);
    expect(runtime.render).toHaveBeenCalledOnce();
    release.resolve();
    await vi.advanceTimersByTimeAsync(500);
    expect(runtime.render).toHaveBeenCalledTimes(2);
    expect(runtime.render.mock.calls[1][0]).toMatchObject({
      props: { isWorking: true },
    });
  });

  // 【補足】バンド描画とツール呼び出しフックは同じディスパッチキューで直列化される。ツール実行中に来た描画要求は
  // ツール完了まで待ち、実行時には最新の入力（isWorking: true）を使う。order で「描画 → ツール → 描画」の順を確認。
  it('waits behind a tool call and reads the latest input when it runs', async () => {
    const { session, runtime, order, renderHost } = setup();
    runtime.hasToolHooks = true;
    await session.initialize(new AbortController().signal);
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(100);
    const tool = deferred();
    const call = session.toolCall(() => {})!(
      { tool: 'write_file' },
      async () => {
        order.push('tool');
        await tool.promise;
        return { result: {} };
      },
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    renderHost()!.invalidate('token-weather');
    session.setRenderInput(input({ isWorking: true }));
    renderHost()!.invalidate('token-weather');
    await vi.advanceTimersByTimeAsync(500);
    expect(order).toEqual(['render 80', 'tool']);
    tool.resolve();
    await call;
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['render 80', 'tool', 'render 80']);
    expect(runtime.render.mock.calls[1][0]).toMatchObject({
      props: { isWorking: true },
    });
  });

  // 【補足】描画頻度の上限の確認（RENDER_LIVE_MS=34ms、RENDER_STEADY_MS=100ms）:
  // 1. 通常は前回の描画開始から 34ms 経つまで次の描画をしない（33ms ではまだ 1 回、34ms で 2 回目）。
  // 2. 3 回目の描画は 50ms かかる（34ms より遅い）ようにする → その後 1 秒間は 100ms 間隔に落とす。
  // 3. そのため 4 回目は、遅い描画の開始から 100ms（終了から 50ms）経つまで待たされる（49ms ではまだ）。
  it('keeps to the live rate, and to the steady rate after a slow render', async () => {
    const { session, runtime, renderHost } = setup();
    await session.initialize(new AbortController().signal);
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(0);
    renderHost()!.invalidate('token-weather');
    await vi.advanceTimersByTimeAsync(33);
    expect(runtime.render).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.render).toHaveBeenCalledTimes(2);
    runtime.render.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { tree: line('slow'), notes: [] };
    });
    await vi.advanceTimersByTimeAsync(40);
    renderHost()!.invalidate('token-weather');
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.render).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(50);
    renderHost()!.invalidate('token-weather');
    await vi.advanceTimersByTimeAsync(49);
    expect(runtime.render).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.render).toHaveBeenCalledTimes(4);
  });

  // 【補足】/clear で切り替えると、古いセッションの Mod に session.end（'end'）を送ってから、新しいセッションで描画し直す。
  it('renders again once a session switch has ended the old session', async () => {
    const { session, config, runtime, order } = setup();
    await session.initialize(new AbortController().signal);
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(100);
    config.getSessionId.mockReturnValue('session-2');
    await session.syncSession('clear');
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['render 80', 'end', 'render 80']);
    expect(runtime.render).toHaveBeenCalledTimes(2);
  });

  // 【補足】Mod ワーカーが落ちて描画が例外になると、バンドには空ノード（ENGINE_NODE）を描く（古い表示を残さない）。
  // close() 後は入力変更や invalidate が来ても描画しない。
  it('draws nothing once the worker fails, and renders nothing after close', async () => {
    const { session, runtime, host, renderHost } = setup();
    await session.initialize(new AbortController().signal);
    runtime.render.mockRejectedValueOnce(new Error('Mod worker exited (1).'));
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(100);
    expect(host.draw).toHaveBeenLastCalledWith(ENGINE_NODE, 'token-weather');
    session.setRenderInput(input({ columns: 100 }));
    await session.close();
    renderHost()!.invalidate('token-weather');
    await vi.advanceTimersByTimeAsync(500);
    expect(runtime.render).toHaveBeenCalledOnce();
  });

  // 【補足】描画が失敗し、さらにフォールバック（空ノード）の host.draw まで例外を投げても、ディスパッチキューが
  // 詰まらず後続のツール呼び出しフックと次の描画が動くことを確認する。
  it('leaves the queue to the hooks behind a render whose drawing throws', async () => {
    const { session, runtime, host, order, renderHost } = setup();
    runtime.hasToolHooks = true;
    await session.initialize(new AbortController().signal);
    runtime.render.mockRejectedValueOnce(new Error('Mod worker exited (1).'));
    host.draw.mockImplementationOnce(() => {
      throw new Error('listener failed');
    });
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(100);
    await session.toolCall(() => {})!(
      { tool: 'write_file' },
      async () => {
        order.push('tool');
        return { result: {} };
      },
      new AbortController().signal,
    );
    renderHost()!.invalidate('token-weather');
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(['tool', 'render 80']);
    expect(host.draw).toHaveBeenLastCalledWith(line('80'), 'token-weather');
  });

  // 【補足】拡張機能が無効化された（isActive=false）後の再描画要求では Mod を呼ばず、バンドを空ノードで消す。
  it('clears the band once its plugin is disabled', async () => {
    const { session, runtime, host, renderHost, extension } = setup();
    await session.initialize(new AbortController().signal);
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(100);
    extension.isActive = false;
    renderHost()!.invalidate('token-weather');
    await vi.advanceTimersByTimeAsync(100);
    expect(runtime.render).toHaveBeenCalledOnce();
    expect(host.draw).toHaveBeenLastCalledWith(ENGINE_NODE, 'token-weather');
  });

  // 【補足】複数の Mod がバンドを描く場合、描画者の名前は個別の Mod 名ではなく 'hooks' になる。
  it('names the hooks when more than one plugin draws', async () => {
    const { session, runtime, host } = setup();
    runtime.renderHooks = ['token-weather', 'other'];
    await session.initialize(new AbortController().signal);
    session.setRenderInput(input());
    await vi.advanceTimersByTimeAsync(0);
    expect(host.draw).toHaveBeenCalledWith(line('80'), 'hooks');
  });

  // 【補足】セッション切替後は、新しいセッション（採用したトランスクリプト）の行だけを描画する:
  // - 古いセッション ID での watchRow は undefined（受け付けない）。
  // - 新しいセッションの行は描画され、rowProps はセッション ID と入力の両方が一致したときだけ答えを返す。
  // - 古い購読の release が後から呼ばれても新しい行には影響しない。
  it.each(['clear', 'resume'] as const)(
    'only renders rows from the adopted transcript after %s',
    async (reason) => {
      const { config, runtime, session } = setup({
        sites: ['AssistantMessage'],
      });
      await session.initialize(new AbortController().signal);
      runtime.render.mockResolvedValue({
        tree: ENGINE_NODE,
        notes: [],
        props: { ...replyRow.props, text: 'Rewritten' },
      });
      const release = session.watchRow('session-1', replyRow, () => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.render).toHaveBeenCalledOnce();

      config.getSessionId.mockReturnValue('session-2');
      await session.syncSession(reason);
      expect(session.watchRow('session-1', replyRow, () => {})).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.render).toHaveBeenCalledOnce();

      const adoptedRow = {
        ...replyRow,
        props: { ...replyRow.props, text: 'Adopted' },
      };
      session.watchRow('session-2', adoptedRow, () => {});
      release?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.render).toHaveBeenCalledTimes(2);
      expect(runtime.render.mock.lastCall?.[0]).toEqual(adoptedRow);
      expect(session.rowProps('session-1', adoptedRow)).toBeUndefined();
      expect(session.rowProps('session-2', replyRow)).toBeUndefined();
      expect(session.rowProps('session-2', adoptedRow)).toEqual({
        ...replyRow.props,
        text: 'Rewritten',
      });
    },
  );

  // 【補足】トランスクリプト（UI）が先に新しいセッションへ切り替わり、Mods 側はまだ古いセッションのままという
  // すれ違いの状態を扱う。その間の watchRow は undefined だが、syncSession() で Mods が新セッションを採用すると
  // subscribeSession のリスナーが呼ばれ、UI が問い合わせ直せば新セッションで描画される。
  it('tells a transcript that switched first when the Mods adopt its session', async () => {
    const { config, runtime, session } = setup({ sites: ['AssistantMessage'] });
    await session.initialize(new AbortController().signal);
    runtime.render.mockResolvedValue({
      tree: ENGINE_NODE,
      notes: [],
      props: { ...replyRow.props, text: 'Rewritten' },
    });
    const adopted = vi.fn();
    session.subscribeSession(adopted);
    // The transcript already belongs to the new session; the Mods do not yet.
    // トランスクリプトはすでに新しいセッションのものだが、Mods はまだ切り替わっていない。
    config.getSessionId.mockReturnValue('session-2');
    expect(session.rowSession).toBe('session-1');
    expect(session.watchRow('session-2', replyRow, () => {})).toBeUndefined();

    await session.syncSession('resume');
    expect(adopted).toHaveBeenCalledOnce();
    expect(session.rowSession).toBe('session-2');
    // Asked again, the row renders for the adopted session.
    // 問い合わせ直すと、採用されたセッション向けに行が描画される。
    session.watchRow('session-2', replyRow, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.render).toHaveBeenCalledOnce();
    expect(session.rowProps('session-2', replyRow)).toEqual({
      ...replyRow.props,
      text: 'Rewritten',
    });
  });

  // 【補足】デスクトップ（ACP）クライアントが描く行に対する askRow() のテスト群。
  describe('rows a desktop client draws', () => {
    const props = { text: 'Original', isFirstOfReply: true };

    // 【補足】デスクトップホストでは、ModRuntime.createGroup に surface='desktop' と、クライアントが描く行のサイトだけを渡す。
    // プロンプト投入・ツールフックなどターミナル固有の機能は無効のままであることを引数位置で確認する。
    it('loads on the desktop surface with the rows its client draws', async () => {
      const { session, renderHost } = setup({
        sites: ['AssistantMessage'],
        desktop: true,
      });
      await session.initialize(new AbortController().signal);
      const args = mocks.create.mock.lastCall!;
      // surface, prompts, queuePrompt and tools stay the ACP host's.
      // surface・prompts・queuePrompt・tools は ACP ホストの値のままである。
      expect([args[5], args[10], args[11], args[14]]).toEqual([
        'desktop',
        false,
        undefined,
        false,
      ]);
      expect(renderHost()?.sites).toEqual(['AssistantMessage']);
    });

    // 【補足】askRow はフックの書き換え結果を返す。requestId は (component, props) の SHA-256 先頭 32 桁で、
    // 同じ内容の props（別オブジェクトでも）なら 1 回目の答えを再利用し、内容が違えば別の requestId で描画し直す。
    it('answers a row with what its hooks rewrote, the same props from the first answer', async () => {
      const { runtime, session } = setup({
        sites: ['AssistantMessage'],
        desktop: true,
      });
      await session.initialize(new AbortController().signal);
      runtime.render.mockImplementation(async (request) => ({
        tree: ENGINE_NODE,
        props: { ...request.props, text: `译 ${request.requestId.length}` },
        notes: [],
      }));
      const signal = new AbortController().signal;
      await expect(
        session.askRow('AssistantMessage', props, signal),
      ).resolves.toEqual({
        status: 'answered',
        props: { text: '译 32', isFirstOfReply: true },
      });
      const [asked] = runtime.render.mock.lastCall!;
      expect(asked).toEqual({
        surface: 'desktop',
        component: 'AssistantMessage',
        requestId: expect.stringMatching(/^[0-9a-f]{32}$/),
        props,
      });
      await session.askRow('AssistantMessage', { ...props }, signal);
      expect(runtime.render).toHaveBeenCalledOnce();
      await session.askRow(
        'AssistantMessage',
        { ...props, isFirstOfReply: false },
        signal,
      );
      expect(runtime.render).toHaveBeenCalledTimes(2);
      expect(runtime.render.mock.lastCall![0].requestId).not.toBe(
        asked.requestId,
      );
    });

    // 【補足】askRow の特殊ケース:
    // - 大きすぎる行（MOD_MAX_BYTES 超）は Mod に渡さず 'answered'（書き換えなし＝そのまま描画）。
    // - フックの無いサイト（Thinking）や、フックが 0 個になったサイトは 'unhooked'。
    // - ターミナルホストでの askRow は常に 'unhooked'（ターミナルの行は watchRow で自分で描くため）。
    it('answers unhooked where no hook hears the site, and draws a row too large as it is', async () => {
      const { runtime, session } = setup({
        sites: ['AssistantMessage'],
        desktop: true,
      });
      await session.initialize(new AbortController().signal);
      const signal = new AbortController().signal;
      await expect(
        session.askRow(
          'AssistantMessage',
          { text: 'x'.repeat(MOD_MAX_BYTES), isFirstOfReply: true },
          signal,
        ),
      ).resolves.toEqual({ status: 'answered' });
      await expect(
        session.askRow('Thinking', { text: 'thought' }, signal),
      ).resolves.toEqual({ status: 'unhooked' });
      runtime.renderHooks = [];
      await expect(
        session.askRow('AssistantMessage', props, signal),
      ).resolves.toEqual({ status: 'unhooked' });
      expect(runtime.render).not.toHaveBeenCalled();
      // A terminal's rows are its own to draw.
      // ターミナルの行はターミナル自身が描くもの。
      const terminal = setup({ sites: ['AssistantMessage'] });
      await terminal.session.initialize(new AbortController().signal);
      await expect(
        terminal.session.askRow('AssistantMessage', props, signal),
      ).resolves.toEqual({ status: 'unhooked' });
    });

    // 【補足】行描画には絶対時間のタイムアウト（ROW_RENDER_TIMEOUT_MS=30 秒）がある。AbortSignal.timeout をスパイして
    // 手動で中断できるシグナルに差し替え、タイムアウトを即座に起こす。タイムアウトした問い合わせは 'unanswered' となり、
    // 次の問い合わせで再描画されて書き換え結果が返る（失敗が永久にキャッシュされない）。
    it('leaves a timed-out render unanswered and can rewrite it on the next ask', async () => {
      const { runtime, session } = setup({
        sites: ['AssistantMessage'],
        desktop: true,
      });
      const signal = new AbortController().signal;
      await session.initialize(signal);
      const deadline = new AbortController();
      const timeout = vi
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValueOnce(deadline.signal);
      runtime.render
        .mockImplementationOnce(async (_request, renderSignal) => {
          await new Promise<void>((resolve) =>
            renderSignal.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
          renderSignal.throwIfAborted();
          return { tree: ENGINE_NODE, notes: [] };
        })
        .mockResolvedValue({
          tree: ENGINE_NODE,
          notes: [],
          props: { ...props, text: 'Rewritten' },
        });
      try {
        const asked = session.askRow('AssistantMessage', props, signal);
        await vi.advanceTimersByTimeAsync(0);
        expect(timeout).toHaveBeenCalledWith(30_000);
        deadline.abort();
        await expect(asked).resolves.toEqual({ status: 'unanswered' });
        expect(runtime.render).toHaveBeenCalledOnce();

        await expect(
          session.askRow('AssistantMessage', props, signal),
        ).resolves.toEqual({
          status: 'answered',
          props: { ...props, text: 'Rewritten' },
        });
        expect(runtime.render).toHaveBeenCalledTimes(2);
      } finally {
        timeout.mockRestore();
      }
    });

    // 【補足】拡張機能が無効な間は Mod を呼ばず 'unanswered'。有効に戻せば描画され、2 回目以降はキャッシュから答える
    // （render は 1 回だけ）。Mod が props をそのまま返した場合は書き換えなしの 'answered'。
    it('leaves a skipped render unanswered until the session can render it', async () => {
      const { runtime, session, extension } = setup({
        sites: ['AssistantMessage'],
        desktop: true,
      });
      const signal = new AbortController().signal;
      await session.initialize(signal);
      extension.isActive = false;
      await expect(
        session.askRow('AssistantMessage', props, signal),
      ).resolves.toEqual({ status: 'unanswered' });
      expect(runtime.render).not.toHaveBeenCalled();

      extension.isActive = true;
      runtime.render.mockResolvedValue({ tree: ENGINE_NODE, notes: [], props });
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(
          session.askRow('AssistantMessage', props, signal),
        ).resolves.toEqual({ status: 'answered' });
      }
      expect(runtime.render).toHaveBeenCalledOnce();
    });
  });

  // 【補足】ターミナルの行描画が止まったまま（Mod が応答しない）でも、30 秒のタイムアウトで中断され、
  // 後ろで待っていたツール呼び出しフック（runTool）が実行されることを確認する。これが無いと、1 つの行の描画で
  // ツール実行全体が永遠に止まってしまう。中断された行は書き換えなし（rowProps は undefined）。
  it('aborts a stalled row on its wall-clock deadline and releases the next tool', async () => {
    const { runtime, session } = setup({ sites: ['AssistantMessage'] });
    runtime.hasToolHooks = true;
    await session.initialize(new AbortController().signal);
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(deadline.signal);
    runtime.render.mockImplementationOnce(async (_request, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
      return { tree: ENGINE_NODE, notes: [] };
    });
    try {
      session.watchRow('session-1', replyRow, () => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(timeout).toHaveBeenCalledWith(30_000);
      const tool = session.toolCall(() => {})!(
        { tool: 'write_file' },
        async () => ({ result: {} }),
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.runTool).not.toHaveBeenCalled();
      deadline.abort();
      await tool;
      expect(runtime.runTool).toHaveBeenCalledOnce();
      expect(session.rowProps('session-1', replyRow)).toBeUndefined();
    } finally {
      timeout.mockRestore();
    }
  });
});
