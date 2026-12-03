/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Issue #17479 B.2 — re-admission after the boot channel downgrade.
 *
 * A `qwen serve` daemon whose settings-derived channel selection conflicts
 * with the channel-service pidfile at boot downgrades to "Continuing
 * without channels" and keeps serving. That decision must stand for the
 * daemon's lifetime: when a non-primary trusted workspace with its own
 * `serve.channels` registers after boot, the late restore must NOT start
 * channel workers (side-effecting polling / outbound API calls) behind the
 * operator's back. Only an explicit operator re-enable or a restart may
 * bring hosting back.
 *
 * The harness mirrors the late-registration fixtures in
 * run-qwen-serve.test.ts: fake bridge, fake per-workspace supervisors and
 * mocked pidfile deps, so no real channel adapter, child process or model
 * credential is involved.
 *
 * 日本語
 * Issue #17479 B.2 — 起動時のチャネル格下げ（downgrade）後の「再受け入れ（re-admission）」の検証。
 *
 * `qwen serve` デーモンの起動時、設定から導いたチャネル選択がチャネルサービスの pidfile
 * （他プロセスがチャネルを担当中であることを示す記録ファイル）と衝突すると、デーモンは
 * 「Continuing without channels（チャネル無しで続行）」に格下げしてサービスを続ける。この判断は
 * デーモンの生存期間中ずっと有効でなければならない: 起動後に、独自の `serve.channels` を持つ
 * プライマリ以外の信頼済みワークスペースが登録されても、遅れて走る復元（late restore）が
 * オペレーターの知らないうちにチャネルワーカー（ポーリングや外部 API 呼び出しといった副作用を伴う）を
 * 起動してはならない。チャネルのホスティングを戻せるのは、オペレーターによる明示的な再有効化か再起動だけ。
 *
 * テストの土台（ハーネス）は run-qwen-serve.test.ts の「遅延登録」用フィクスチャに倣う:
 * 偽のブリッジ、ワークスペースごとの偽スーパーバイザー、モック化した pidfile 依存を使うので、
 * 本物のチャネルアダプター・子プロセス・モデルの認証情報は一切関わらない。
 *
 * 【補足】背景: チャネル（Telegram / Feishu 等のボット）は同じボットを 2 つのデーモンが同時にポーリングすると
 * メッセージの二重処理などが起きるため、pidfile による「単一インスタンスのリース（lease）」で 1 デーモンに限定している。
 * このファイルでは「ゲート（gate）」= 起動時にリース競合で格下げしたことを覚えておき、後からの自動復元を
 * 止める仕組み（./run-qwen-serve.ts 内）が、どの条件でラッチ（latch: 固定）され、どの条件で解除されるかを検証する。
 * 各テストは runQwenServe() で実際に HTTP サーバーを立て、fetch で REST API（/workspaces, /workspace/channel）を叩く
 * 結合テストに近い形をとる。
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
  type MockInstance,
} from 'vitest';
import { runQwenServe } from './run-qwen-serve.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import * as qwenCore from '@qwen-code/qwen-code-core';
import * as settingsRuntime from '../config/settings.js';
import * as trustedFoldersRuntime from '../config/trustedFolders.js';
import type {
  ChannelWorkerSnapshot,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import type { ServiceInfo } from '../commands/channel/pidfile.js';
import type { WorkspaceRegistrationStore } from './workspace-registration-store.js';

// Same isolation as run-qwen-serve.test.ts: discovery records must never
// land in the ambient runtime root (this suite may run under a live daemon).
// （run-qwen-serve.test.ts と同じ隔離: ディスカバリー記録が実環境のランタイムルートに書かれてはならない。
// このテストスイートは稼働中のデーモンがあるマシンで実行されることもあるため）
// 【補足】QWEN_RUNTIME_DIR を一時ディレクトリへ向け、afterAll で元に戻して削除する。モジュール読み込み時
// （トップレベル）に設定しているのは、テスト対象が読み込まれる前に環境変数を効かせるため【推測】。
const originalTestRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
const isolatedTestRuntimeDir = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-readmission-')),
);
process.env['QWEN_RUNTIME_DIR'] = isolatedTestRuntimeDir;

afterAll(() => {
  if (originalTestRuntimeDir === undefined) {
    delete process.env['QWEN_RUNTIME_DIR'];
  } else {
    process.env['QWEN_RUNTIME_DIR'] = originalTestRuntimeDir;
  }
  fs.rmSync(isolatedTestRuntimeDir, { recursive: true, force: true });
});

// The first case pays this file's cold module load (~12.5s idle); the default
// 15s timeout leaves too little margin under CI shard load.
// （最初のテストケースがこのファイルのモジュール初回読み込みコスト（無負荷で約 12.5 秒）を負担するため、
// 既定の 15 秒タイムアウトでは CI のシャード負荷下で余裕が少なすぎる）
vi.setConfig({ testTimeout: 60_000 });

// 【補足】偽ブリッジの getDaemonStatusSnapshot() が返す固定のステータス（/daemon/status 等で使われる）。
// 値自体はテストの関心事ではなく、型を満たす現実的な既定値。
const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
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

// 【補足】ACP ブリッジ（エージェントの子プロセスとセッションを管理する層）の偽物。本物だとモデル呼び出し用の
// 子プロセスが起動してしまうので、全メソッドを何もしない vi.fn に置き換える。
// `as unknown as HttpAcpBridge` は「一部のメソッドしか無いが型としてはこれとみなす」という強制キャスト。
function makeFakeBridge(): HttpAcpBridge {
  return {
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
    isChannelLive: vi.fn().mockReturnValue(true),
  } as unknown as HttpAcpBridge;
}

// 【補足】チャネルワーカー（チャネルを処理する子プロセス）のスーパーバイザーの偽物。start/stop は即座に成功し、
// snapshot() は渡された固定の状態を返す。配信系（enqueueWebhookTask 等）は「未起動」エラーで失敗させる。
function makeWorker(snapshot: ChannelWorkerSnapshot) {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    restart: vi.fn().mockResolvedValue(snapshot),
    killAllSync: vi.fn(),
    snapshot: vi.fn(() => snapshot),
    enqueueWebhookTask: vi
      .fn()
      .mockRejectedValue(new Error('Channel worker is not running.')),
    deliverChannelMessage: vi
      .fn()
      .mockRejectedValue(new Error('Channel worker is not running.')),
  };
}

// 【補足】runQwenServe に注入するスーパーバイザー生成関数（channelWorkerSupervisorFactory）のフェイク。
// このテストの最重要の観測点で、`factory` が呼ばれた＝チャネルワーカーが起動されようとした、を意味する。
//  - workers: ワークスペース → 生成したワーカー（後で snapshot を取り出すため）
//  - exitCallbacks: ワークスペース → onExit コールバック（ワーカー終了を模擬するため）
// start() が呼ばれたら onReady を呼んで「起動完了」を通知する。pid は 40000 から連番の偽値。
function makePerWorkspaceWorkerFactory() {
  const workers = new Map<string, ReturnType<typeof makeWorker>>();
  const exitCallbacks = new Map<
    string,
    (snapshot: ChannelWorkerSnapshot) => void
  >();
  const factory = vi.fn((opts: CreateChannelWorkerSupervisorOptions) => {
    const channels =
      opts.selection.mode === 'names' ? [...opts.selection.names] : [];
    const worker = makeWorker({
      enabled: true,
      state: 'running',
      channels,
      requestedChannels: channels,
      pid: 40000 + workers.size,
    });
    worker.start.mockImplementation(async () => {
      opts.onReady?.(worker.snapshot());
    });
    if (opts.onExit) {
      exitCallbacks.set(opts.workspace, opts.onExit);
    }
    workers.set(opts.workspace, worker);
    return worker;
  });
  return { factory, workers, exitCallbacks };
}

// 【補足】チャネルサービス pidfile 操作のモック一式（../commands/channel/pidfile.ts の代わり）。
//  - readServiceInfo: 現在の保持者（holder）情報を読む。null = 誰も保持していない
//  - reserveServeServiceInfo: リースを排他的に予約する（ファイルの排他作成。既にあれば EEXIST）
// 各テストは mockReturnValueOnce / mockImplementationOnce で「何回目の呼び出しで何を返すか」を細かく制御し、
// 起動時と後の登録時で pidfile の見え方が変わる状況を作る。
function makePidfileDeps() {
  return {
    readServiceInfo: vi.fn<() => ServiceInfo | null>(() => null),
    writeServeServiceInfo: vi.fn(),
    reserveServeServiceInfo: vi.fn(),
    removeServiceInfo: vi.fn(),
    removeServeServiceInfo: vi.fn(() => true),
  };
}

// 【補足】ワークスペースの .qwen/settings.json を実ファイルとして書き出す（設定読み込みは本物のコードを通す）。
function writeWorkspaceSettings(
  workspace: string,
  settings: Record<string, unknown>,
) {
  fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.qwen', 'settings.json'),
    JSON.stringify(settings),
  );
}

// 【補足】pidfile を保持している「別の qwen serve デーモン」（PID 9999）を表す記録。これが読めると
// 起動時のチャネル予約は「既に他で稼働中」と判断され、格下げが起きる。
const HOLDER: ServiceInfo = {
  owner: 'serve',
  pid: 9999,
  startedAt: new Date().toISOString(),
  channels: ['telegram'],
  servePid: 9999,
};

describe('issue #17479 B.2: boot channel downgrade vs late workspace registration', () => {
  let tmpDir: string | undefined;
  let qwenHome: string | undefined;
  let previousQwenHome: string | undefined;

  // 【補足】各テストごとに QWEN_HOME（ユーザー設定の置き場所）を新しい一時ディレクトリにし、実ユーザーの
  // ~/.qwen の設定がテストに混ざらないようにする。reset...ForTesting() は、HOME 由来の環境変数の初期化を
  // 1 回だけ行うキャッシュをリセットし、新しい QWEN_HOME を確実に反映させるためのもの。
  // afterEach ではスパイ（vi.spyOn）を戻し、一時ディレクトリを削除し、環境変数を元に戻す。
  beforeEach(() => {
    previousQwenHome = process.env['QWEN_HOME'];
    qwenHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-home-')),
    );
    process.env['QWEN_HOME'] = qwenHome;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
    if (qwenHome) {
      fs.rmSync(qwenHome, { recursive: true, force: true });
      qwenHome = undefined;
    }
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    previousQwenHome = undefined;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  // The primary workspace configures channels so boot actually attempts the
  // settings-derived reservation; the secondary workspace is the one that
  // registers after boot with its own serve.channels.
  //
  // 日本語
  // プライマリワークスペースにはチャネルを設定しておき、起動時に設定由来の予約が実際に試みられるようにする。
  // セカンダリワークスペースは、独自の serve.channels を持って起動後に登録される側。
  // 【補足】makeDowngradedDaemon は次を準備して返す:
  //  1. primary（telegram）/ secondary（feishu）の設定ファイル
  //  2. テレメトリ無効化、ワークスペースを常に「信頼済み」とするスパイ、偽ブリッジの注入
  //  3. ワークスペース登録ストアのフェイク（primary のみ登録済みの状態）
  //  4. start(): runQwenServe を port 0（OS が空きポートを割り当て）で起動する関数
  // 名前は「格下げされたデーモン」だが、格下げが起きるかは渡す pidfile モックの振る舞いで決まる。
  function makeDowngradedDaemon(pidfile: ReturnType<typeof makePidfileDeps>) {
    const primary = path.join(tmpDir!, 'primary');
    const secondary = path.join(tmpDir!, 'secondary');
    writeWorkspaceSettings(primary, {
      channels: { telegram: { type: 'telegram' } },
      serve: { channels: ['telegram'] },
    });
    writeWorkspaceSettings(secondary, {
      channels: { feishu: { type: 'feishu' } },
      serve: { channels: ['feishu'] },
    });
    vi.spyOn(qwenCore, 'resolveTelemetrySettings').mockResolvedValue({
      enabled: false,
      sensitiveSpanAttributeMaxLength: 1024 * 1024,
    });
    vi.spyOn(trustedFoldersRuntime, 'getWorkspaceTrustStatus').mockReturnValue({
      effective: { state: 'trusted' },
    } as ReturnType<typeof trustedFoldersRuntime.getWorkspaceTrustStatus>);
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );
    const store = {
      read: vi.fn().mockResolvedValue({
        schemaVersion: 1,
        primaryWorkspace: canonicalizeWorkspace(primary),
        workspaces: [],
      }),
      add: vi.fn().mockResolvedValue(true),
      removeById: vi.fn().mockResolvedValue(true),
      removeByIds: vi.fn().mockResolvedValue(1),
    } as unknown as WorkspaceRegistrationStore;
    const { factory, workers, exitCallbacks } = makePerWorkspaceWorkerFactory();
    return {
      primary,
      secondary,
      factory,
      workers,
      exitCallbacks,
      headers: {
        Authorization: 'Bearer secret',
        'Content-Type': 'application/json',
      },
      start: (workspaces?: string[]) =>
        runQwenServe(
          {
            port: 0,
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            workspace: workspaces ?? primary,
            token: 'secret',
            serveWebShell: false,
          },
          {
            preheatBridge: false,
            daemonLogBaseDir: path.join(tmpDir!, 'debug'),
            channelWorkerSupervisorFactory: factory,
            channelServicePidfile: pidfile,
            workspaceRegistrationStore: store,
          },
        ),
    };
  }

  // 【補足】起動時に格下げが起きたことの共通確認:
  //  - stderr に「PID 9999 の qwen serve が既にチャネルサービスを実行中なので復元しなかった」と
  //    「Continuing without channels.」が出ている
  //  - ワーカー生成（factory）もリース予約も行われていない
  //  - GET /workspace/channel が enabled: false, selection: null を返す
  // handle.runtimeReady は、HTTP の待ち受け開始後に非同期で進むランタイム初期化の完了を表す Promise。
  async function expectBootDowngrade(
    daemon: ReturnType<typeof makeDowngradedDaemon>,
    handle: Awaited<ReturnType<typeof runQwenServe>>,
    stderr: MockInstance<typeof process.stderr.write>,
    pidfile: ReturnType<typeof makePidfileDeps>,
  ) {
    await handle.runtimeReady;
    const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(written).toContain(
      'workspace serve.channels was not restored: Channel service is already running under qwen serve (PID 9999).',
    );
    expect(written).toContain('Continuing without channels.');
    expect(daemon.factory).not.toHaveBeenCalled();
    expect(pidfile.reserveServeServiceInfo).not.toHaveBeenCalled();
    const control = await fetch(`${handle.url}/workspace/channel`, {
      headers: daemon.headers,
    });
    expect(await control.json()).toMatchObject({
      enabled: false,
      selection: null,
    });
  }

  // renderCtx JSON.stringify-quotes values containing whitespace or '=', so a
  // TMPDIR with a space renders workspaceCwd="…"; match the rendered form so
  // the assertions pass under any temporary directory.
  // （renderCtx は空白や '=' を含む値を JSON.stringify で引用符付きにするので、TMPDIR に空白があると
  // workspaceCwd="…" と出力される。どんな一時ディレクトリでもアサーションが通るよう、出力される形に合わせる）
  function renderedCtxValue(value: string): string {
    return /[\s=]/.test(value) ? JSON.stringify(value) : value;
  }

  // The registration hook skips a declined restore before consuming the
  // workspace's once-per-run mark; the skip log is the deterministic settle
  // marker for the absence assertions below.
  //
  // 日本語
  // 登録フック（ワークスペース登録時に走る処理）は、拒否された復元を、そのワークスペースの
  // 「1 回の実行につき 1 度だけ」の印（once-per-run mark）を消費する前にスキップする。そのスキップのログが、
  // 以下の「起きていないこと」を確認するアサーションのための、決定的な「処理が落ち着いた」目印になる。
  // 【補足】「〜が呼ばれていない」の確認は、処理がまだ走っていないだけでも通ってしまう。そこで daemon.log に
  // スキップのログが出るまで vi.waitFor（条件が満たされるまで再試行して待つ）で待ってから確認する。
  async function waitForDeclineSkip(workspace: string) {
    await vi.waitFor(() => {
      const skip = fs
        .readFileSync(
          path.join(tmpDir!, 'debug', 'daemon', 'daemon.log'),
          'utf8',
        )
        .split('\n')
        .find((line) =>
          line.includes(
            'skipping serve.channels for a workspace registered after boot: channel hosting was declined at boot',
          ),
        );
      expect(skip).toContain(
        `workspaceCwd=${renderedCtxValue(canonicalizeWorkspace(workspace))}`,
      );
      // The skip restates the boot decline reason (the conflicting holder's
      // PID) so it stays diagnosable after the boot warn rotates out.
      // （スキップのログには起動時の拒否理由（競合した保持者の PID）を再掲するので、起動時の警告ログが
      // ローテーションで消えた後でも原因を診断できる）
      expect(skip).toContain('PID 9999');
    });
  }

  // 【補足】本 Issue の中心ケース。起動時は保持者がいて格下げ → その後保持者が消えた状態で
  // セカンダリを POST /workspaces で登録しても、ワーカーは起動せずリースも取らない（起動時の判断を維持）。
  it('does not start channel workers when a workspace registers after a boot pidfile-conflict downgrade', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-readmit-')),
    );
    const pidfile = makePidfileDeps();
    // The holder owns the pidfile when boot reads it, forcing the conflict
    // downgrade. By the time a workspace registers after boot the record no
    // longer blocks (the holder exited or its record was swept) — exactly
    // the window in which the incident's duplicate daemon admitted workers.
    //
    // 日本語
    // 起動時に pidfile を読んだ時点では保持者がいるので、競合による格下げが起きる。ワークスペースが
    // 起動後に登録される頃には、その記録はもう妨げにならない（保持者が終了したか、記録が掃除された）。
    // これはまさに、障害（incident）で重複デーモンがワーカーを受け入れてしまったタイミングである。
    // 【補足】mockReturnValueOnce なので HOLDER を返すのは 1 回目（起動時）だけで、以降は既定の null。
    pidfile.readServiceInfo.mockReturnValueOnce(HOLDER);
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await expectBootDowngrade(daemon, handle, stderr, pidfile);

      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      // Registration answers before the hook runs; settle on the skip marker
      // so the absence assertions cannot pass before the gate is exercised.
      // （登録 API はフックが走る前に応答を返す。ゲートが実際に働く前に「起きていない」確認が通ってしまわないよう、
      // スキップの目印を待つ）
      await waitForDeclineSkip(daemon.secondary);

      // The boot decision stands: no supervisor may be created for any
      // workspace, and the channel-service lease must not be taken.
      // （起動時の判断は維持される: どのワークスペースにもスーパーバイザーを作ってはならず、
      // チャネルサービスのリースも取ってはならない）
      expect(daemon.factory).not.toHaveBeenCalled();
      expect(pidfile.reserveServeServiceInfo).not.toHaveBeenCalled();
      const control = await fetch(`${handle.url}/workspace/channel`, {
        headers: daemon.headers,
      });
      expect(await control.json()).toMatchObject({
        enabled: false,
        selection: null,
      });
    } finally {
      await handle.close();
    }
  });

  // 【補足】保持者が登録時にもまだ居続けるケース（mockReturnValue で常に HOLDER）。この場合も拒否される。
  it('keeps refusing the late restore while the conflicting holder still owns the pidfile', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-holder-')),
    );
    const pidfile = makePidfileDeps();
    // Boundary control: the refusal stands while the holder's record
    // persists too — the gate does not depend on the pidfile's current
    // state. The runtime lease re-check on its own is pinned separately
    // (no boot downgrade) below.
    //
    // 日本語
    // 境界条件の対照実験: 保持者の記録が残っている間も拒否は維持される。つまりゲートは pidfile の
    // 現在の状態には依存しない。実行時のリース再確認（runtime lease re-check）単独の挙動は、
    // 後述の別テスト（起動時の格下げ無し）で固定している。
    pidfile.readServiceInfo.mockReturnValue(HOLDER);
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await expectBootDowngrade(daemon, handle, stderr, pidfile);

      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      await waitForDeclineSkip(daemon.secondary);
      expect(daemon.factory).not.toHaveBeenCalled();
      expect(pidfile.reserveServeServiceInfo).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  // 【補足】ゲートをラッチしてはいけないケース 1: リース競合ではない格下げ（pidfile 書き込みの一時的な権限エラー
  // EACCES）。起動時はチャネル無しで続行するが、後からの登録ではセカンダリの feishu ワーカーが普通に起動する。
  it('still late-restores after a downgrade that was not a lease conflict', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-nonconflict-')),
    );
    const pidfile = makePidfileDeps();
    // A transient pidfile write failure downgrades the settings restore too,
    // but it is not a single-instance conflict: the boot decision must not
    // gate later restores. The runtime reservation retry succeeds.
    // （pidfile 書き込みの一時的な失敗でも設定の復元は格下げされるが、これは単一インスタンスの競合ではない。
    // 起動時の判断で後の復元を止めてはならない。実行時の予約の再試行は成功する）
    pidfile.reserveServeServiceInfo.mockImplementationOnce(() => {
      throw Object.assign(new Error('pidfile write denied'), {
        code: 'EACCES',
      });
    });
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await handle.runtimeReady;
      const written = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(written).toContain('Continuing without channels.');
      expect(daemon.factory).not.toHaveBeenCalled();

      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      await vi.waitFor(() =>
        expect(daemon.factory).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: canonicalizeWorkspace(daemon.secondary),
            selection: { mode: 'names', names: ['feishu'] },
          }),
        ),
      );
    } finally {
      await handle.close();
    }
  });

  // 【補足】ゲートをラッチしてはいけないケース 2: 「already starting（起動中）」の一時的な競合。
  // 予約（排他作成）が 2 回 EEXIST になるが保持者の記録は一度も読めない＝実際にリースを持つ者はいない。
  // 3 回目の予約は成功するので、後から登録したワークスペースは通常どおり復元される。
  it('does not latch the gate on the transient already-starting race', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-starting-')),
    );
    const pidfile = makePidfileDeps();
    // The exclusive-create race: no holder record is ever readable, and the
    // reservation hits EEXIST twice (boot's two attempts) before the race
    // clears. This downgrades the boot restore but must NOT latch the gate —
    // no instance ever held the lease, so once the race clears a registering
    // workspace restores normally.
    //
    // 日本語
    // 排他作成（exclusive-create）の競合: 保持者の記録は一度も読めず、予約は競合が解消するまでに
    // 2 回（起動時の 2 回の試行）EEXIST になる。これで起動時の復元は格下げされるが、ゲートを
    // ラッチしてはならない — どのインスタンスもリースを保持していなかったので、競合が解消すれば
    // 登録されるワークスペースは通常どおり復元される。
    pidfile.reserveServeServiceInfo
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      });
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await handle.runtimeReady;
      const written = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(written).toContain('Continuing without channels.');
      expect(written).toContain('already starting');
      expect(daemon.factory).not.toHaveBeenCalled();

      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      // The race cleared (third reservation succeeds): the restore fires
      // because the transient decline did not latch the gate.
      // （競合は解消した（3 回目の予約は成功）: 一時的な拒否ではゲートがラッチされないので、復元が実行される）
      await vi.waitFor(() =>
        expect(daemon.factory).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: canonicalizeWorkspace(daemon.secondary),
            selection: { mode: 'names', names: ['feishu'] },
          }),
        ),
      );
    } finally {
      await handle.close();
    }
  });

  // 【補足】前のテストと似ているが、再試行時のロック付き確認で「生きている保持者」が見つかるケース。
  // これは本物の競合なのでゲートをラッチすべき。readServiceInfo の呼び出し順に応じて返す値:
  //  1 回目 null（予約前の読み取り）→ 2 回目 null（1 回目の EEXIST 後）→ 3 回目 HOLDER（ロック付き再確認）→ 以降 null
  it('latches the gate when the reservation retry hits a live holder', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-liveholder-')),
    );
    const pidfile = makePidfileDeps();
    // A competing holder acquires the lease after the last pre-reservation
    // read: both boot reads see nothing and the exclusive create hits EEXIST
    // twice, but the locked retry check now sees a LIVE holder. The boot gate
    // must latch on that real holder, not treat it as the transient race. The
    // holder releases before registration, so a missed latch would let the
    // registering workspace start a worker (the reported lease race).
    //
    // 日本語
    // 競合する保持者が、予約前の最後の読み取りの後でリースを取得する: 起動時の 2 回の読み取りは何も見えず、
    // 排他作成は 2 回 EEXIST になるが、ロック付きの再試行確認では「生きている」保持者が見える。起動時の
    // ゲートは、これを一時的な競合として扱わず、この本物の保持者に対してラッチしなければならない。
    // 保持者は登録前に解放するので、ラッチし損ねると登録されたワークスペースがワーカーを起動してしまう
    // （報告されたリース競合）。
    pidfile.readServiceInfo
      .mockReturnValueOnce(null) // boot pre-reservation read （起動時の予約前の読み取り）
      .mockReturnValueOnce(null) // read after the first EEXIST （1 回目の EEXIST 後の読み取り）
      .mockReturnValueOnce(HOLDER) // locked retry check recovers the holder （ロック付き再確認で保持者が見つかる）
      .mockReturnValue(null); // holder released by registration time （登録時点では保持者は解放済み）
    pidfile.reserveServeServiceInfo
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      });
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await handle.runtimeReady;
      const written = stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .join('');
      expect(written).toContain('Continuing without channels.');
      // The decline names the real holder, not the transient "already
      // starting" race — the gate latched on a live holder.
      // （拒否メッセージは一時的な "already starting" 競合ではなく本物の保持者を示す — ゲートは生きた保持者にラッチした）
      expect(written).toContain(`PID ${HOLDER.pid}`);
      expect(written).not.toContain('already starting');
      expect(daemon.factory).not.toHaveBeenCalled();

      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      // The holder has released, but the real-holder decline latched the gate:
      // the refused workspace skips and no worker starts.
      // （保持者は解放済みだが、本物の保持者による拒否でゲートはラッチされている: 拒否されたワークスペースは
      // スキップされ、ワーカーは起動しない）
      await waitForDeclineSkip(daemon.secondary);
      expect(daemon.factory).not.toHaveBeenCalled();
      // Only the two boot reservation attempts ran; the gate skipped the
      // restore before any runtime reservation.
      // （実行されたのは起動時の 2 回の予約試行だけ。ゲートは実行時の予約より前に復元をスキップした）
      expect(pidfile.reserveServeServiceInfo).toHaveBeenCalledTimes(2);
    } finally {
      await handle.close();
    }
  });

  // 【補足】ゲートの解除条件: オペレーターが PUT /workspace/channel で明示的にチャネル選択を確定（commit）すると、
  // リースを取得してワーカーが起動し、ゲートも解除される。その後に登録されたワークスペースは自動復元される。
  it('lets an explicit operator selection commit clear the conflict gate', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-override-')),
    );
    const pidfile = makePidfileDeps();
    pidfile.readServiceInfo.mockReturnValueOnce(HOLDER);
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await expectBootDowngrade(daemon, handle, stderr, pidfile);

      // The operator explicitly chooses to host on this daemon; the holder
      // record is gone, so the commit takes the lease and clears the gate.
      // （オペレーターがこのデーモンでホストすることを明示的に選ぶ。保持者の記録は既に無いので、
      // 確定処理がリースを取得し、ゲートを解除する）
      const put = await fetch(`${handle.url}/workspace/channel`, {
        method: 'PUT',
        headers: daemon.headers,
        body: JSON.stringify({
          selection: { mode: 'names', names: ['telegram'] },
        }),
      });
      expect(put.status).toBeLessThan(300);
      await vi.waitFor(() =>
        expect(daemon.factory).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: canonicalizeWorkspace(daemon.primary),
            selection: { mode: 'names', names: ['telegram'] },
          }),
        ),
      );

      // With the gate cleared, a registering workspace late-restores again.
      // （ゲートが解除されたので、登録されるワークスペースは再び遅延復元される）
      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      await vi.waitFor(() =>
        expect(daemon.factory).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: canonicalizeWorkspace(daemon.secondary),
            selection: { mode: 'names', names: ['feishu'] },
          }),
        ),
      );
    } finally {
      await handle.close();
    }
  });

  // 【補足】ゲートとは別の防御線の確認。プライマリにチャネル設定が無い（起動時の格下げもゲートも無い）状態で、
  // 起動後に現れた保持者がいれば、遅延復元時のリース再確認だけで拒否され、「復元されなかった」ログが残る。
  it('runtime lease re-check refuses a late restore when no boot downgrade happened', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-recheck-')),
    );
    const pidfile = makePidfileDeps();
    // No boot selection (primary configures no channels), so no downgrade
    // and no gate: the refusal must come from the runtime lease re-check
    // alone, which sees the holder that appeared after boot.
    // （起動時の選択が無い（プライマリはチャネルを設定しない）ので、格下げもゲートも無い: 拒否は
    // 起動後に現れた保持者を見る実行時のリース再確認だけから来なければならない）
    pidfile.readServiceInfo.mockReturnValue(HOLDER);
    const daemon = makeDowngradedDaemon(pidfile);
    writeWorkspaceSettings(daemon.primary, {});
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await handle.runtimeReady;
      expect(
        stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
      ).not.toContain('Continuing without channels.');
      expect(daemon.factory).not.toHaveBeenCalled();

      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      await vi.waitFor(() => {
        const failure = fs
          .readFileSync(
            path.join(tmpDir!, 'debug', 'daemon', 'daemon.log'),
            'utf8',
          )
          .split('\n')
          .find((line) =>
            line.includes(
              'serve.channels for a workspace registered after boot were not restored',
            ),
          );
        expect(failure).toContain(
          `workspaceCwd=${renderedCtxValue(canonicalizeWorkspace(daemon.secondary))}`,
        );
      });
      expect(daemon.factory).not.toHaveBeenCalled();
      expect(pidfile.reserveServeServiceInfo).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  // 【補足】「1 回の実行につき 1 度だけ」の復元トークンの扱いの検証。手順:
  //  1. ゲート中にセカンダリを登録 → 拒否（ただしトークンは消費しない）
  //  2. オペレーターの PUT でゲート解除
  //  3. セカンダリを DELETE で削除し、再登録 → 今度は feishu が復元される
  // 拒否時にトークンを消費してしまうと、3 で「既に 1 度復元を試みた」と扱われ二度と復元されなくなる。
  it('gives a refused workspace its restore back after an explicit commit clears the gate', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-token-')),
    );
    const pidfile = makePidfileDeps();
    pidfile.readServiceInfo.mockReturnValueOnce(HOLDER);
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await expectBootDowngrade(daemon, handle, stderr, pidfile);

      // Refused during the decline — without consuming the once-per-run mark.
      // （拒否中に登録 → 拒否されるが、1 回限りの印は消費しない）
      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      const workspaceId = ((await added.json()) as { id: string }).id;
      await waitForDeclineSkip(daemon.secondary);
      expect(daemon.factory).not.toHaveBeenCalled();

      // The operator's explicit commit takes the lease (the holder record is
      // gone) and clears the gate.
      // （オペレーターの明示的な確定がリースを取得し（保持者の記録は既に無い）、ゲートを解除する）
      const put = await fetch(`${handle.url}/workspace/channel`, {
        method: 'PUT',
        headers: daemon.headers,
        body: JSON.stringify({
          selection: { mode: 'names', names: ['telegram'] },
        }),
      });
      expect(put.status).toBeLessThan(300);
      await vi.waitFor(() =>
        expect(daemon.factory).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: canonicalizeWorkspace(daemon.primary),
            selection: { mode: 'names', names: ['telegram'] },
          }),
        ),
      );

      // Leaving and coming back must restore the workspace's own channels:
      // the refusal did not spend its once-per-run token.
      // （一度外れて戻ってきたら、そのワークスペース自身のチャネルが復元されなければならない:
      // 拒否は 1 回限りのトークンを使っていない）
      const removed = await fetch(`${handle.url}/workspaces/${workspaceId}`, {
        method: 'DELETE',
        headers: daemon.headers,
      });
      expect(removed.status).toBe(200);
      const readded = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(readded.status).toBe(201);
      await vi.waitFor(() =>
        expect(daemon.factory).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: canonicalizeWorkspace(daemon.secondary),
            selection: { mode: 'names', names: ['feishu'] },
          }),
        ),
      );
    } finally {
      await handle.close();
    }
  });

  // 【補足】ゲートは「確定が成功した後」に解除されることの確認。存在しないチャネル 'ghost' を指定した PUT は
  // 4xx で失敗し、ゲートは残ったまま（後の登録は引き続きスキップされる）。
  it('keeps the gate when an explicit selection commit fails', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-failedput-')),
    );
    const pidfile = makePidfileDeps();
    pidfile.readServiceInfo.mockReturnValueOnce(HOLDER);
    const daemon = makeDowngradedDaemon(pidfile);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const handle = await daemon.start();

    try {
      await expectBootDowngrade(daemon, handle, stderr, pidfile);

      // The holder record is gone, but a selection naming a channel no
      // workspace defines cannot commit — a failed PUT must not clear the
      // gate (cleared after the commit, not before).
      // （保持者の記録は無いが、どのワークスペースにも定義されていないチャネルを指定した選択は確定できない —
      // 失敗した PUT でゲートを解除してはならない（解除は確定の後であって、前ではない））
      const put = await fetch(`${handle.url}/workspace/channel`, {
        method: 'PUT',
        headers: daemon.headers,
        body: JSON.stringify({
          selection: { mode: 'names', names: ['ghost'] },
        }),
      });
      expect(put.status).toBeGreaterThanOrEqual(400);

      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: daemon.headers,
        body: JSON.stringify({ cwd: daemon.secondary }),
      });
      expect(added.status).toBe(201);
      await waitForDeclineSkip(daemon.secondary);
      expect(daemon.factory).not.toHaveBeenCalled();
      expect(pidfile.reserveServeServiceInfo).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  // Pins the serve-boot wiring of the log identity (issue #17479 B.3): the
  // port in the file log must be the actual listening port, not the requested
  // one — this fixture boots with port: 0.
  //
  // 日本語
  // ログの識別情報（log identity）の serve 起動時の配線を固定する（issue #17479 B.3）: ファイルログ内の
  // port は、要求したポートではなく実際に待ち受けているポートでなければならない — このフィクスチャは port: 0 で起動する。
  // 【補足】port: 0 は「OS に空きポートを選ばせる」指定なので、要求値（0）と実際の値が必ず異なり、取り違えを検出できる。
  // また待ち受け開始前に出る 'daemon started' の行にはまだ port= が付かないことも確認している。
  it('attributes post-listen file records with the actual listening port', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-port-')),
    );
    const pidfile = makePidfileDeps();
    const daemon = makeDowngradedDaemon(pidfile);
    const handle = await daemon.start();

    try {
      await handle.runtimeReady;
      const port = Number(new URL(handle.url).port);
      expect(port).toBeGreaterThan(0);
      await fetch(`${handle.url}/daemon/status`, { headers: daemon.headers });
      const logPath = path.join(tmpDir!, 'debug', 'daemon', 'daemon.log');
      await vi.waitFor(() => {
        const lines = fs.readFileSync(logPath, 'utf8').split('\n');
        expect(
          lines.some(
            (line) =>
              line.includes(`port=${port}`) &&
              line.includes('request completed'),
          ),
        ).toBe(true);
      });
      const boot = fs
        .readFileSync(logPath, 'utf8')
        .split('\n')
        .find((line) => line.endsWith('daemon started'));
      expect(boot).toBeDefined();
      expect(boot).not.toContain('port=');
    } finally {
      await handle.close();
    }
  });

  // 【補足】複数ワークスペースで起動した場合のログ形式の検証。ワーカーの起動完了（channel worker ready）と
  // 終了（channel worker exited）のログ行に、ワーカーの PID が childPid= として入り、デーモン自身の pid= は
  // 1 つだけであること（ワーカー PID が pid= として重複・上書きされないこと）を確認する。
  it('records the worker pid as childPid in multi-workspace ready and exit records', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-17479-childpid-')),
    );
    const pidfile = makePidfileDeps(); // no holder: boot hosts both workspaces （保持者なし: 起動時に両ワークスペースをホストする）
    const daemon = makeDowngradedDaemon(pidfile);
    const handle = await daemon.start([daemon.primary, daemon.secondary]);

    try {
      await handle.runtimeReady;
      const logPath = path.join(tmpDir!, 'debug', 'daemon', 'daemon.log');
      // Both boot workspaces host a worker; each ready record carries the
      // worker pid as childPid and exactly one lowercase daemon pid= key (the
      // capital-P childPid is not a second pid=). Reverting the call site to
      // ctx.pid would let stripIdentityCtx drop the worker pid silently.
      //
      // 日本語
      // 起動時の両ワークスペースがワーカーをホストする。各 ready 記録はワーカー PID を childPid として持ち、
      // 小文字の pid= キー（デーモンの PID）はちょうど 1 つ（大文字 P の childPid は 2 つ目の pid= ではない）。
      // 呼び出し箇所を ctx.pid に戻してしまうと、stripIdentityCtx がワーカー PID を黙って捨ててしまう。
      // 【補足】/pid=/g は大文字小文字を区別するので 'childPid=' には一致しない（'Pid=' のため）。
      await vi.waitFor(() => {
        const ready = fs
          .readFileSync(logPath, 'utf8')
          .split('\n')
          .filter((line) => line.includes('channel worker ready'));
        expect(ready.length).toBeGreaterThanOrEqual(2);
        for (const line of ready) {
          expect(line).toContain('childPid=');
          expect(line.match(/pid=/g)).toHaveLength(1);
        }
      });

      // Trigger a worker exit; the exit record also names the worker childPid,
      // not a second daemon-meaning pid= key.
      // （ワーカーの終了を発生させる。終了記録もワーカーの childPid を示し、デーモンを意味する 2 つ目の pid= キーは持たない）
      // 【補足】exitCallbacks に保存しておいた onExit を直接呼び、state: 'exited' のスナップショットで終了を模擬する。
      const secondaryKey = canonicalizeWorkspace(daemon.secondary);
      const worker = daemon.workers.get(secondaryKey);
      const exit = daemon.exitCallbacks.get(secondaryKey);
      expect(worker).toBeDefined();
      expect(exit).toBeDefined();
      exit!({ ...worker!.snapshot(), state: 'exited' });
      await vi.waitFor(() => {
        const exited = fs
          .readFileSync(logPath, 'utf8')
          .split('\n')
          .filter((line) => line.includes('channel worker exited'));
        expect(exited.length).toBeGreaterThanOrEqual(1);
        for (const line of exited) {
          expect(line).toContain('childPid=');
          expect(line.match(/pid=/g)).toHaveLength(1);
        }
      });
    } finally {
      await handle.close();
    }
  });
});
