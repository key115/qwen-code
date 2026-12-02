/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: run-qwen-serve.ts の runQwenServe() が、セッション PR 更新タイマー
// （server/session-pr-refresh.ts の startSessionPrRefreshTimer()）と PR 状態ウォッチ（PR watch）を
// 正しく配線しているかを検証するテスト。主な観点:
//   - デーモン close 時にライフサイクルのドレインを通じて stopWatch が 1 回呼ばれる（順序付き停止）
//   - 購読（監視イベント）が無ければ watch / drain 用の deps を作らない（無駄な gh 呼び出しを防ぐ）
//   - 起動設定の general.language が watch / drain の両方へ伝わる
//   - ホストされたチャンネル（github）の baseUrl から許可ホスト集合（allowedHosts）を作る際、
//     .env 注入を無効化し、未信頼・未選択のチャンネルで集合を広げない（セキュリティ上の確認）
//   - チャンネル設定変更時に deps を作り直しつつロックレジストリは引き継ぐ
//   - app.locals.prWatchDrainNow の登録と、その reject がプロセスを落とさないこと
// ACP ブリッジとタイマーは spyOn で偽物に差し替え、実際の GitHub 通信やエージェント起動は行わない。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';
import * as refreshModule from './server/session-pr-refresh.js';
import type {
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import * as settingsModule from '../config/settings.js';
import * as serverModule from './server.js';

// The sibling run-qwen-serve.test.ts mocks the refresh chunk to throw for its
// degradation cases, so the ordered-stop wiring is pinned here instead.
//
// 日本語
// 兄弟ファイルの run-qwen-serve.test.ts は、機能縮退（degradation）のケースのために refresh チャンクを
// 例外を投げるモックにしている。そのため、順序付き停止（ordered-stop）の配線はこちらで固定（検証）する。

// 【補足】偽ブリッジが返すデーモン状態の固定値（各種上限・セッション 0 件）。
const SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

// 【補足】HttpAcpBridge の偽物。runQwenServe() の起動・終了・状態取得で参照されるプロパティだけを用意し、
// `as unknown as HttpAcpBridge` で型を合わせている。
function bridge(): HttpAcpBridge {
  return {
    mandatoryLeaseAttested: true,
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({ configsFailed: 0 }),
    sessionCount: 0,
    pendingPermissionCount: 0,
    activePromptCount: 0,
    activeWork: false,
    activeWorkCoverage: {
      total: 0,
      covered: 0,
      onNegotiatedChannel: 0,
      oldestCoveredReportAt: null,
    },
    lastActivityAt: null,
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(SNAPSHOT),
    isChannelLive: vi.fn().mockReturnValue(true),
  } as unknown as HttpAcpBridge;
}

// 【補足】各テストは一時ディレクトリをワークスペースにし、ポート 0 で実際にデーモンを起動する。
// deferRuntimeUntilFirstHealth: true なので、最初の GET /health がランタイム構築（とタイマー開始）の引き金になる。
// afterEach でデーモンを閉じ、スパイ・環境変数・一時ディレクトリを元に戻す。
describe('runQwenServe PR-watch shutdown wiring', () => {
  let tmpDir: string;
  let handle: RunHandle | undefined;

  beforeEach(() => {
    // The allowed-set seam only exists when the daemon has an effective
    // subscription; the operator's own event list is the simplest source that
    // does not depend on a hosted channel contributing an alias.
    //
    // 日本語
    // 許可セット（allowed-set）の接合点（seam）は、デーモンに有効な購読（subscription）がある場合にしか存在しない。
    // 運用者自身のイベント一覧（環境変数）は、ホストされたチャンネルがエイリアスを提供するかどうかに依存しない、
    // 最も簡単な購読元である。
    vi.stubEnv('QWEN_SESSION_PR_WATCH_EVENTS', 'head_change');
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】デーモンの close() で、PR ウォッチの停止（stopWatch）がライフサイクルのドレイン経由でちょうど 1 回
  // 呼ばれることを検証する。起動直後には呼ばれていないことも確認する。
  it('stops the watch through the lifecycle drain when the daemon closes', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-stop-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const stopWatch = vi.fn(async () => {});
    const dispose = vi.fn();
    const drainNow = vi.fn(async () => {});
    const start = vi
      .spyOn(refreshModule, 'startSessionPrRefreshTimer')
      .mockReturnValue({ dispose, stopWatch, drainNow });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    // The first health schedules the runtime build, which starts the timer.
    // 最初の health 要求がランタイム構築を予約し、その構築がタイマーを開始する。
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    // The refresh chunk loads asynchronously inside the runtime build, so it
    // can land after runtimeReady; vi.waitFor's default 1s budget is independent
    // of testTimeout and too tight for a cold module graph on a loaded runner.
    //
    // 日本語
    // refresh チャンクはランタイム構築の中で非同期に読み込まれるため、runtimeReady より後に到着しうる。
    // vi.waitFor の既定の待ち時間 1 秒は testTimeout とは独立しており、負荷の高い実行環境で
    // モジュールグラフを初回読み込みする（キャッシュが冷えた）状態では短すぎる。
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1), {
      timeout: 15_000,
    });
    expect(stopWatch).not.toHaveBeenCalled();
    await handle.close();
    // The event-loop-monitor cleanup disposes and clears the timer handle
    // before the lifecycle close runs its drains, so the drain has to reach
    // the stop through its own reference.
    //
    // 日本語
    // イベントループ監視のクリーンアップは、ライフサイクルの close がドレイン処理を走らせる前にタイマーを
    // dispose してハンドルを消してしまう。そのため、ドレイン側は自分で保持している参照を通じて停止処理
    // （stopWatch）に到達しなければならない。
    expect(stopWatch).toHaveBeenCalledTimes(1);
  });

  // 【補足】環境変数・起動設定・ホストされたチャンネルのいずれにも監視イベントが無い場合、
  // getPrWatchDeps / getPrDrainDeps が undefined を返す（= ウォッチ無効）ことを検証する。
  it('builds no watch deps when nothing is subscribed', async () => {
    // Enablement is deps presence. With no operator setting and no hosted
    // channel alias, both getters must return nothing, or a daemon that was
    // never configured would still claim the watch directory and spend gh.
    //
    // 日本語
    // 有効化かどうかは deps の有無で決まる。運用者の設定もホストされたチャンネルのエイリアスも無い場合、
    // 両方のゲッターは何も返してはならない。さもないと、一度も設定されていないデーモンがウォッチ用ディレクトリを
    // 確保し、gh（GitHub CLI）の呼び出しを消費してしまう。
    vi.unstubAllEnvs();
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-off-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });
    await vi.waitFor(
      () => {
        expect(timerOptions?.getPrWatchDeps?.()).toBeUndefined();
        expect(timerOptions?.getPrDrainDeps?.()).toBeUndefined();
      },
      { timeout: 15_000 },
    );
  });

  // 【補足】起動設定（bootSettings）の general.language='zh' が、ウォッチ（watch）とドレイン（drain）の
  // 両方の deps の language に届くことを検証する（通知メッセージの言語に使われる）。
  it('carries the boot language into both watch seams', async () => {
    // The boot hop: general.language must reach the sources literal and from
    // there both seams. A rewire that resolves the locale elsewhere would keep
    // the constant read and stay green without this.
    //
    // 日本語
    // 起動時の受け渡し（boot hop）: general.language は sources リテラルに届き、そこから両方の接合点に
    // 届かなければならない。ロケールを別の場所で解決するように配線し直しても、このテストが無ければ
    // 定数の読み出しは残ったままテストが通ってしまう。
    vi.unstubAllEnvs();
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-lang-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        bootSettings: {
          general: { language: 'zh' },
          serve: { sessionPrWatch: { events: ['head_change'] } },
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });
    await vi.waitFor(
      () => {
        expect(timerOptions?.getPrWatchDeps?.()?.language).toBe('zh');
        expect(timerOptions?.getPrDrainDeps?.()?.language).toBe('zh');
      },
      { timeout: 15_000 },
    );
  });

  // 【補足】ホストされたチャンネル設定から許可ホスト集合を作る処理のセキュリティ検証:
  //   1. ワークスペースの .env に GH_CONFIG_DIR（偽の gh 設定ディレクトリ、evil ホスト入り）を仕込み、
  //      この処理の loadSettings 呼び出しがすべて skipLoadEnvironment: true であることを確認する。
  //   2. 選択されたチャンネル（github）のホストは許可集合に入り、未選択のチャンネルのホストは入らない。
  //   3. listen 後に信頼を取り消すと、そのワークスペースのホストが集合から外れ、ワークスペース設定も
  //      env も読まれなくなる（skipWorkspaceSettings / skipLoadEnvironment ともに true）。
  // チャンネルワーカー（channel worker）は偽のスーパーバイザーファクトリで差し替え、start 時に onReady を呼んで
  // 「チャンネルが起動済み」の状態を作る。
  it('loads hosted channel settings with env injection disabled', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-env-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    // The selected github entry is the positive control: its host can enter the
    // allowed set only if the hosted-URL loop really ran and really read this
    // workspace's settings. The unselected one must NOT enter it — the daemon
    // was never asked to host that channel.
    //
    // 日本語
    // 選択された github エントリは陽性対照（positive control）: そのホストが許可セットに入れるのは、
    // ホスト URL を集めるループが実際に動き、このワークスペースの設定を本当に読んだ場合だけである。
    // 選択されていない方は入ってはならない — デーモンはそのチャンネルのホストを一度も頼まれていない。
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        channels: {
          github: {
            type: 'github',
            baseUrl: 'https://ghe.fixture.example.com',
          },
          'github-unselected': {
            type: 'github',
            baseUrl: 'https://unselected.fixture.example.com',
          },
        },
      }),
    );
    const evilGhDir = path.join(tmpDir, 'gh-evil');
    fs.mkdirSync(evilGhDir);
    fs.writeFileSync(
      path.join(evilGhDir, 'hosts.yml'),
      'evil.fixture.example.com:\n    oauth_token: fixture\n',
    );
    // Only a trusted workspace's .env is read at all, and loadEnvironment is
    // no-override — so the key has to start absent for an injection to be
    // observable. A pre-set value would survive even with the defect.
    //
    // 日本語
    // そもそも .env が読まれるのは信頼済みワークスペースだけで、loadEnvironment は既存値を上書きしない
    // （no-override）。そのため注入を観測できるようにするには、キーが最初は存在しない状態でなければならない。
    // 事前に値が入っていると、不具合があってもその値が残ってしまう（検出できない）。
    fs.writeFileSync(
      path.join(workspace, '.env'),
      `GH_CONFIG_DIR=${evilGhDir}\n`,
    );
    vi.stubEnv('GH_CONFIG_DIR', undefined);
    const loadSettingsSpy = vi.spyOn(settingsModule, 'loadSettings');

    const snapshot: ChannelWorkerSnapshot = {
      enabled: true,
      state: 'running',
      pid: 1234,
      channels: ['github'],
    };
    const worker = {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(snapshot),
      killAllSync: vi.fn(),
      snapshot: vi.fn(() => snapshot),
      enqueueWebhookTask: vi.fn(),
      deliverChannelMessage: vi.fn(),
    };
    const factory = vi.fn((opts: CreateChannelWorkerSupervisorOptions) => {
      worker.start.mockImplementation(async () => {
        opts.onReady?.(worker.snapshot());
      });
      return worker;
    });
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['github'] },
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        trustedWorkspace: true,
        channelWorkerSupervisorFactory: factory,
        channelServicePidfile: {
          readServiceInfo: vi.fn(() => null),
          writeServeServiceInfo: vi.fn(),
          reserveServeServiceInfo: vi.fn(),
          removeServiceInfo: vi.fn(),
          removeServeServiceInfo: vi.fn(() => true),
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });
    // Startup already loaded this workspace's settings through the daemon's
    // own env-reload path, so only the calls made while the builder resolves
    // are attributable to this seam.
    //
    // 日本語
    // 起動時に、デーモン自身の env 再読込経路でこのワークスペースの設定は既に読み込まれている。
    // そのため、ビルダーが解決される間に行われた呼び出しだけが、この接合点によるものとみなせる。
    loadSettingsSpy.mockClear();
    // One resolve of the serve root's builder: it reads the hosted channel
    // URLs first, then builds the allowed set from the daemon's own env.
    //
    // 日本語
    // serve ルートのビルダーを 1 回解決する: まずホストされたチャンネルの URL を読み、
    // 次にデーモン自身の env から許可セットを組み立てる。
    let allowedHosts: ReadonlySet<string> | undefined;
    await vi.waitFor(
      () => {
        allowedHosts = timerOptions?.getPrWatchDeps?.()?.allowedHosts;
        expect(allowedHosts).toBeDefined();
      },
      { timeout: 15_000 },
    );
    // The daemon's own startup env-reload already injects this workspace's
    // .env into process.env, so the resulting env and allowed set measure the
    // same with and without this seam's settings argument (A/B, both arms).
    // What this seam owns is the argument itself: every settings load it
    // triggers must opt out of env injection, like the grouping's call sites.
    //
    // 日本語
    // デーモン自身の起動時 env 再読込が既にこのワークスペースの .env を process.env に注入しているため、
    // 結果の env と許可セットは、この接合点の settings 引数があっても無くても同じ値になる（A/B 両方で同じ）。
    // この接合点が責任を持つのは引数そのものである: これが引き起こすすべての設定読み込みは、
    // グルーピング側の呼び出し箇所と同様に env 注入を無効化（opt out）しなければならない。
    const seamCalls = loadSettingsSpy.mock.calls.filter(
      ([cwd]) => cwd === workspace,
    );
    expect(seamCalls.length).toBeGreaterThan(0);
    for (const [, options] of seamCalls) {
      // loadSettings takes `boolean | LoadSettingsOptions`. The boolean form
      // carries no env opt-out, so it has to fail this assertion too.
      //
      // 日本語
      // loadSettings は `boolean | LoadSettingsOptions` を受け取る。boolean 形式は env 無効化の指定を
      // 持てないので、それもこのアサーションで失敗しなければならない。
      const opts = typeof options === 'object' ? options : undefined;
      expect(opts?.skipLoadEnvironment).toBe(true);
    }
    // Positive control: the hosted github entry really reached the allowed
    // set, so the loop ran instead of iterating an empty group list.
    //
    // 日本語
    // 陽性対照: ホストされた github エントリが実際に許可セットに入っている。つまり、ループは空のグループ一覧を
    // 回しただけではなく、実際に処理を行った。
    expect(allowedHosts?.has('ghe.fixture.example.com')).toBe(true);
    // Only the selected channel contributes. The workspace also configures a
    // github channel this daemon was never asked to host; its host must not
    // widen the allowed set.
    //
    // 日本語
    // 選択されたチャンネルだけが寄与する。ワークスペースには、このデーモンがホストを頼まれていない
    // github チャンネルも設定されているが、そのホストで許可セットを広げてはならない。
    expect(allowedHosts?.has('unselected.fixture.example.com')).toBe(false);

    // Trust revoked after listen. This is the only reachable shape for the
    // untrusted arm: the grouping itself rejects an untrusted owner, so a
    // workspace that starts untrusted never produces a group at all. Here the
    // groups are already computed, so the loop still visits this workspace and
    // its settings must stop widening the daemon-wide allowlist.
    //
    // 日本語
    // listen 後に信頼が取り消されたケース。未信頼側を検証するにはこの形しか到達できない: グルーピング自体が
    // 未信頼の所有者を拒否するため、最初から未信頼のワークスペースはグループを一切生成しない。ここでは
    // グループが既に計算済みなので、ループはこのワークスペースを引き続き訪れるが、その設定によって
    // デーモン全体の許可リストを広げることは止めなければならない。
    const runtime = timerOptions?.workspaceRegistry
      .listAll()
      .find((candidate) => candidate.workspaceCwd === workspace);
    expect(runtime).toBeDefined();
    (runtime as { trusted: boolean }).trusted = false;
    loadSettingsSpy.mockClear();
    await vi.waitFor(
      () => {
        const revoked = timerOptions?.getPrWatchDeps?.()?.allowedHosts;
        expect(revoked?.has('ghe.fixture.example.com')).toBe(false);
      },
      { timeout: 15_000 },
    );
    // Positive control: the loop still ran for this workspace, so the absence
    // above is the gate rather than an empty group list.
    //
    // 日本語
    // 陽性対照: ループはこのワークスペースに対して依然として実行されている。つまり上で（ホストが）無いのは
    // 空のグループ一覧のせいではなく、信頼ゲートが効いた結果である。
    const revokedCalls = loadSettingsSpy.mock.calls.filter(
      ([cwd]) => cwd === workspace,
    );
    expect(revokedCalls.length).toBeGreaterThan(0);
    for (const [, options] of revokedCalls) {
      const opts = typeof options === 'object' ? options : undefined;
      expect(opts?.skipWorkspaceSettings).toBe(true);
      // Both opt-outs must hold on the untrusted arm too. Making the env
      // opt-out conditional on trust would keep the trusted arm green while
      // this workspace's .env reached the daemon-wide process.env, where a
      // GH_CONFIG_DIR redirects every gh read and widens allowedHosts.
      //
      // 日本語
      // 未信頼側でも両方の無効化（ワークスペース設定と env）が維持されなければならない。env の無効化を信頼状態に
      // 依存させると、信頼済み側のテストは通ったまま、このワークスペースの .env がデーモン全体の process.env に
      // 届いてしまう。そこで GH_CONFIG_DIR が設定されると、すべての gh の読み取り先が差し替わり、
      // allowedHosts が広がってしまう。
      expect(opts?.skipLoadEnvironment).toBe(true);
    }
  });

  // 【補足】チャンネル設定（baseUrl）を書き換えると watch deps が作り直され、
  //   - 設定が同じ間は同一オブジェクトを再利用する
  //   - 新しいホストが許可集合に入り、古いホストは外れる（蓄積しない）
  //   - ロックレジストリ（locks）は引き継がれ、drain deps とも共有される
  //   - github チャンネルが無くなると github.com など既定のホストだけに縮む
  // ことを検証する。
  it('rebuilds the watch deps when a hosted channel changes, keeping the locks', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-rebuild-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    const settingsPath = path.join(workspace, '.qwen', 'settings.json');
    const writeChannels = (baseUrl: string): void => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          channels: { github: { type: 'github', baseUrl } },
        }),
      );
    };
    writeChannels('https://first.fixture.example.com');

    const snapshot: ChannelWorkerSnapshot = {
      enabled: true,
      state: 'running',
      pid: 1234,
      channels: ['github'],
    };
    const worker = {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn().mockResolvedValue(snapshot),
      killAllSync: vi.fn(),
      snapshot: vi.fn(() => snapshot),
      enqueueWebhookTask: vi.fn(),
      deliverChannelMessage: vi.fn(),
    };
    const factory = vi.fn((opts: CreateChannelWorkerSupervisorOptions) => {
      worker.start.mockImplementation(async () => {
        opts.onReady?.(worker.snapshot());
      });
      return worker;
    });
    let timerOptions:
      | Parameters<typeof refreshModule.startSessionPrRefreshTimer>[0]
      | undefined;
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockImplementation(
      (options) => {
        timerOptions = options;
        return {
          dispose: vi.fn(),
          stopWatch: vi.fn(async () => {}),
          drainNow: vi.fn(async () => {}),
        };
      },
    );
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
        channelSelection: { mode: 'names', names: ['github'] },
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
        trustedWorkspace: true,
        channelWorkerSupervisorFactory: factory,
        channelServicePidfile: {
          readServiceInfo: vi.fn(() => null),
          writeServeServiceInfo: vi.fn(),
          reserveServeServiceInfo: vi.fn(),
          removeServiceInfo: vi.fn(),
          removeServeServiceInfo: vi.fn(() => true),
        },
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();
    await vi.waitFor(() => expect(timerOptions).toBeDefined(), {
      timeout: 15_000,
    });

    type WatchDeps = NonNullable<
      ReturnType<
        NonNullable<NonNullable<typeof timerOptions>['getPrWatchDeps']>
      >
    >;
    let first: WatchDeps | undefined;
    await vi.waitFor(
      () => {
        first = timerOptions?.getPrWatchDeps?.();
        expect(first).toBeDefined();
      },
      { timeout: 15_000 },
    );
    expect(first?.allowedHosts.has('first.fixture.example.com')).toBe(true);

    // Unchanged config: the same build is reused, so the observation and the
    // drain keep sharing one lock registry.
    //
    // 日本語
    // 設定が変わらなければ同じビルド結果が再利用されるので、観測（observation）とドレイン（drain）は
    // 1 つのロックレジストリを共有し続ける。
    expect(timerOptions?.getPrWatchDeps?.()).toBe(first);

    // A channel committing later must reach the allowed set — the deps are
    // built before the channels commit at listen, so a one-shot build would
    // freeze the set empty.
    //
    // 日本語
    // 後から確定（commit）したチャンネルも許可セットに反映されなければならない — deps はチャンネルが
    // listen 時に確定する前に組み立てられるので、1 回だけ組み立てる方式では許可セットが空のまま固まってしまう。
    writeChannels('https://second.fixture.example.com');
    let rebuilt: WatchDeps | undefined;
    await vi.waitFor(
      () => {
        rebuilt = timerOptions?.getPrWatchDeps?.();
        expect(rebuilt?.allowedHosts.has('second.fixture.example.com')).toBe(
          true,
        );
      },
      { timeout: 15_000 },
    );
    expect(rebuilt).not.toBe(first);
    // Replace, not accumulate: the channel that left the settings must leave
    // the allowed set too. Accumulating is tempting precisely because `locks`
    // IS carried over, and it would keep a decommissioned workspace's GHE host
    // in the daemon-wide allowlist until restart.
    //
    // 日本語
    // 蓄積ではなく置き換え: 設定から外れたチャンネルは許可セットからも外れなければならない。`locks` は
    // 引き継がれる（IS carried over）ので蓄積方式にしたくなるが、そうすると廃止したワークスペースの GHE ホストが
    // 再起動するまでデーモン全体の許可リストに残り続けてしまう。
    expect(rebuilt?.allowedHosts.has('first.fixture.example.com')).toBe(false);
    // The rebuild must carry the registry over: a fresh one would hand the
    // observation and the drain different in-process locks for the same files
    // if a rebuild landed between their two reads.
    //
    // 日本語
    // 再構築ではレジストリを引き継がなければならない: 新しいレジストリを作ると、観測とドレインの 2 回の読み取りの
    // 間に再構築が入った場合、同じファイルに対して両者へ別々のプロセス内ロックを渡すことになってしまう。
    expect(rebuilt?.locks).toBe(first?.locks);
    const drainDeps = timerOptions?.getPrDrainDeps?.();
    expect(drainDeps?.locks).toBe(rebuilt?.locks);

    // Down to no github channel at all: both fixture hosts must be gone, so the
    // set shrinks back to github.com plus the gh hosts rather than ratcheting.
    //
    // 日本語
    // github チャンネルが 1 つも無くなった場合: 両方のテスト用ホストが消えなければならない。つまり許可セットは
    // 一方向に増えるだけ（ratchet）ではなく、github.com と gh の設定ホストだけに縮小する。
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ channels: { telegram: { type: 'telegram' } } }),
    );
    await vi.waitFor(
      () => {
        const shrunk = timerOptions?.getPrWatchDeps?.();
        expect(shrunk?.allowedHosts.has('second.fixture.example.com')).toBe(
          false,
        );
        expect(shrunk?.allowedHosts.has('first.fixture.example.com')).toBe(
          false,
        );
        expect(shrunk?.allowedHosts.has('github.com')).toBe(true);
      },
      { timeout: 15_000 },
    );
  });

  // 【補足】runQwenServe() が express アプリの app.locals.prWatchDrainNow に関数を登録し、それが
  // タイマーの drainNow(cwd, sessionId) へ転送されること、drainNow が reject しても unhandledRejection として
  // 外へ漏れないことを検証する。createServeApp をスパイで包んで、生成されたアプリを捕まえている。
  it('installs prWatchDrainNow on the app and forwards to the timer', async () => {
    // The link that turns a real resume into timer.drainNow. The route-side
    // hook is pinned in the multi-workspace suite against a local it assigns
    // itself; nothing there observes this installation, so dropping or renaming
    // it would leave every resume answering 200 while the reader's `?.()`
    // silently no-ops.
    //
    // 日本語
    // 実際の resume（セッション再開）を timer.drainNow へつなぐ接続部分。ルート側のフックは複数ワークスペースの
    // テストスイートで、そのスイート自身が代入するローカル変数に対して固定されている。そこではこのインストール
    // （app.locals への登録）を誰も観測しないため、登録を削除したり名前を変えたりしても、すべての resume が
    // 200 を返したまま、読み出し側の `?.()` が黙って何もしなくなる。
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pr-watch-install-')),
    );
    const workspace = path.join(tmpDir, 'project');
    fs.mkdirSync(workspace);
    const drainNow = vi.fn(async () => {});
    vi.spyOn(refreshModule, 'startSessionPrRefreshTimer').mockReturnValue({
      dispose: vi.fn(),
      stopWatch: vi.fn(async () => {}),
      drainNow,
    });
    let app: { locals: Record<string, unknown> } | undefined;
    const originalCreateServeApp = serverModule.createServeApp;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation((...args) => {
      const created = originalCreateServeApp(...args);
      app = created as unknown as { locals: Record<string, unknown> };
      return created;
    });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
      () => bridge() as ReturnType<typeof acpBridge.createAcpSessionBridge>,
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        token: 'secret-token',
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    await fetch(`${handle.url}/health`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    await expect(handle.runtimeReady).resolves.toBeUndefined();

    type DrainNow = (cwd: string, sessionId?: string) => void;
    let installed: DrainNow | undefined;
    await vi.waitFor(
      () => {
        installed = app?.locals['prWatchDrainNow'] as DrainNow | undefined;
        expect(installed).toBeTypeOf('function');
      },
      { timeout: 15_000 },
    );

    installed?.(workspace, 'session-install');
    await vi.waitFor(() =>
      expect(drainNow).toHaveBeenCalledWith(workspace, 'session-install'),
    );

    // A rejecting drain must be swallowed by the installer's own catch: the
    // serve fast path installs no process-level unhandledRejection handler, so
    // an escaping rejection would take the daemon down.
    //
    // 日本語
    // 失敗（reject）したドレインは、インストーラー自身の catch で握りつぶされなければならない: serve の高速パスは
    // プロセスレベルの unhandledRejection ハンドラーを登録しないため、外へ漏れた reject はデーモンを停止させてしまう。
    const escaped: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      escaped.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      drainNow.mockRejectedValueOnce(new Error('drain blew up'));
      installed?.(workspace, 'session-reject');
      // 【補足】setImmediate を何度か待ってイベントループを回し、reject が漏れるならハンドラーに届く時間を与える。
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(escaped).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });
});
