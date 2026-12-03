/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import { ThreadManager } from '../thread-manager/threadManager.js';
import type { CliArgs } from '../config/config.js';
import { AcpServer, createAcpStream } from './acpServer.js';
import type { AcpSessionState } from './acpSessionHost.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import {
  beginResumeRead,
  resolveSameRepoTranscriptSession,
  TranscriptStore,
  ModelTransportManager,
  ResourceService,
  type Config,
  type ResumeTranscriptResult,
} from '@qwen-code/core';
import { SettingsService } from '@qwen-code/resource';
import { createTestPermissionManager } from '../test-utils/permissionManager.js';
import { ThreadSession } from '../thread-manager/thread-session/threadSession.js';
import { SessionQueryRunner } from '../thread-manager/thread-session/query/sessionQueryRunner.js';

// 【補足】このファイルの役割: acpServer.ts の AcpServer（ACP = Agent Client Protocol のエージェント側サーバー。
// Zed や JetBrains などの IDE と JSON-RPC で会話する）のうち、セッション開設まわりの細かな契約を検証するテスト。
// 主な検証対象:
//   1. 追加ディレクトリ（additionalDirectories / 旧フィールド _meta.additionalRoots）の解決と入力検証。
//   2. セッション再開（resume / fork）時に、トランスクリプト読み取りの「準入枠（admission）」が正しく返却されること。
//   3. 製品版向け拡張点 findBlockedPromptCommand によるコマンドのブロック。
//   4. クライアント指定の messageId がユーザーメッセージの uuid に使われること。
//   5. 初期コマンド一覧（available commands）の通知が、セッション準備完了＆応答送信の後に 1 回だけ行われること。
// 【補足】ThreadManager やセッションホストは大半をモック／手書きのフェイクにしているが、
// 「普通恢复候选接线」の 2 番目のテストだけは本物の ThreadManager・TranscriptStore を使う結合寄りのテスト。

// 【補足】vi.mock はモジュール読み込みより前に巻き上げ（hoist）られ、import 先を差し替える。
// ここではツール権限確認のチャネル設定を何もしない関数にして、テストに無関係な権限処理を無効化する。
vi.mock(
  '../thread-manager/thread-session/host/sessionPermissionChannel.js',
  () => ({ installThreadPermissionHandling: vi.fn() }),
);

// 【補足】vi.hoisted() で作った値は、巻き上げられた vi.mock のファクトリー内からも参照できる。
//   notify: セッションホストの sendAvailableCommands()（初期コマンド一覧の通知）が呼ばれたかの観測用。
//   replay: replayHistory()（loadSession 時の履歴再生）の観測・待機制御用。
const mocks = vi.hoisted(() => ({ notify: vi.fn(), replay: vi.fn() }));
// 【補足】以下のモックの意図:
//   - startupLifecycle: 認証後の起動処理を無効化。
//   - acpSupport: モデルアダプター生成などを空実装にし、toLoadedSessionState は値をそのまま返す。
//   - @qwen-code/core: 本物を読み込んだうえで resolveSameRepoTranscriptSession だけを固定値に差し替える
//     （importOriginal で元モジュールを取得し、スプレッド構文で上書きする部分モックの定石）。
//   - acpSessionHost: createAcpSessionHost を軽量なフェイクにし、sendAvailableCommands / replayHistory を
//     上の mocks へつなぐ。dispose で disposed フラグを立てる。
vi.mock('../core/startupLifecycle.js', () => ({
  runAfterAuthAttemptStartup: vi.fn(),
}));
vi.mock('./acpSupport.js', () => ({
  createDefaultAcpModelAdapter: vi.fn(() => ({})),
  disableAskUserQuestionWithoutElicitation: vi.fn(),
  toLoadedSessionState: (value: unknown) => value,
}));
vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveSameRepoTranscriptSession: vi.fn(async () => ({
    sessionPath: '/workspace/session.jsonl',
    sessionInfo: { id: 'source', originalCwd: '/workspace' },
  })),
}));
vi.mock('./acpSessionHost.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAcpSessionHost: (params: { sessionId: string }) => {
    const { sessionId } = params;
    const state = {
      ...params,
      sessionId,
      disposed: false,
      callContext: {},
      host: {
        events: { emit: vi.fn() },
        requests: {},
        sendAvailableCommands: () => mocks.notify(sessionId),
        replayHistory: () => mocks.replay(),
        dispose: async () => {
          state.disposed = true;
        },
      },
    };
    return { state };
  },
  refreshAcpSessionState: vi.fn(),
  getAcpSessionResponse: ({ sessionId }: { sessionId: string }) => ({
    sessionId,
  }),
}));
// 【補足】外から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 「チェックポイント保存が終わるまで待たせる」など、非同期処理の完了タイミングをテストから制御するのに使う。
// `let resolve!:` の `!` は「後で必ず代入される」ことをコンパイラに伝える明確な代入アサーション。
function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
// 【補足】フェイクの ThreadManager とセッションで AcpServer を組み立てる共通フィクスチャ。
// 偽タイマー（vi.useFakeTimers）を有効にするのは、AcpServer がコマンド一覧通知などを setTimeout(…, 0) で
// 「応答送信後」に遅延実行するため。テスト側で vi.runAllTimersAsync() などを呼んでタイミングを制御する。
// 返り値の checkpoint（セッションのチェックポイント保存）、runner（クエリランナー準備）、
// afterResponse（応答送信後の処理）は vi.fn なので、呼び出し確認や待機の差し込みができる。
function fixture(argv = {} as CliArgs) {
  vi.useFakeTimers();
  mocks.notify.mockReset();
  mocks.replay.mockReset();
  const checkpoint = vi.fn(async () => {});
  const runner = vi.fn(async () => ({}));
  const afterResponse = vi.fn(async () => {});
  const session = {
    requireConfig: () => ({}),
    getQueryRunner: runner,
    peekQueryRunner: () => ({ getMessages: () => [] }),
    persistSessionCheckpoint: checkpoint,
  };
  const manager = {
    provideHost: vi.fn(),
    subscribe: vi.fn(),
    open: vi.fn(async () => {}),
    initialize: vi.fn(async () => ({ afterResponseSent: afterResponse })),
    get: () => undefined,
    requireSession: () => session,
    close: vi.fn(async () => {}),
  };
  const server = new AcpServer({
    argv,
    manager: manager as unknown as ThreadManager,
    managerReady: Promise.resolve(),
    connection: {} as acp.AgentSideConnection,
  });
  return { server, manager, checkpoint, runner, afterResponse };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】追加ディレクトリの互換性テスト。AcpServer.resolveAdditionalDirectories() の規則:
//   標準フィールド additionalDirectories があればそれを使い（空配列でも優先）、無い（undefined/null）ときだけ
//   旧フィールド _meta.additionalRoots（テスト名の "Air"。【推測】旧来の JetBrains 系クライアントが送る）を使う。
//   最終的な addDir は「CLI 起動時の --add-dir」の後ろに連結される。
// 3 種類のパス: legacy=旧フィールドの値、standard=標準フィールドの値、startup=起動引数の --add-dir。
describe('ACP additional directory compatibility', () => {
  const legacy = path.resolve(tmpdir(), 'air-skills');
  const standard = path.resolve(tmpdir(), 'workspace-extra');
  const startup = path.resolve(tmpdir(), 'cli-extra');

  // 【補足】本物の ACP 接続（AgentSideConnection）をメモリ上のストリームでつなぎ、JSON-RPC リクエストを
  // 1 件書き込んで応答 1 件を読み取る。メソッド呼び出しの直接テストではなく、ワイヤー形式（改行区切り JSON）
  // 経由にすることで、createAcpStream の null → undefined 変換なども含めて検証できる。
  //   input: クライアント → サーバー方向、output: サーバー → クライアント方向の TransformStream。
  // ここでは実際のストリーム I/O が必要なので偽タイマーを解除（useRealTimers）している。
  async function openSession(method: string, params: Record<string, unknown>) {
    const f = fixture({ addDir: [startup] } as CliArgs);
    vi.useRealTimers();
    const input = new TransformStream<Uint8Array>();
    const output = new TransformStream<Uint8Array>();
    const writer = input.writable.getWriter();
    const reader = output.readable.getReader();
    const connection = new acp.AgentSideConnection(
      () => f.server,
      createAcpStream(output.writable, input.readable),
    );
    try {
      await writer.write(
        new TextEncoder().encode(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method,
            params: {
              cwd: '/workspace',
              sessionId: 'source',
              mcpServers: [],
              ...params,
            },
          }) + '\n',
        ),
      );
      const { value } = await reader.read();
      return {
        response: JSON.parse(new TextDecoder().decode(value)),
        open: f.manager.open,
      };
    } finally {
      await writer.close();
      await connection.closed;
      await reader.cancel();
    }
  }

  // 【補足】it.each は配列の各要素でテストを生成する（%s に値が入る）。4 種類のセッション開設メソッドすべてで、
  // 標準フィールドが無ければ旧フィールドのディレクトリが使われることを確認する。
  it.each(['session/new', 'session/load', 'session/resume', 'session/fork'])(
    'uses Air directories on %s when the standard field is omitted',
    async (method) => {
      const { response, open } = await openSession(method, {
        _meta: { additionalRoots: [legacy] },
      });
      expect(response).toHaveProperty('result.sessionId');
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({
          cliArgs: expect.objectContaining({ addDir: [startup, legacy] }),
        }),
      );
    },
  );

  // 【補足】標準フィールドの値ごとの結果: 値あり → その値、空配列 → 空（旧フィールドは使わない）、
  // null → 未指定扱いで旧フィールドへフォールバック。$value は各ケースのオブジェクトのプロパティ参照。
  it.each([
    { value: [standard], expected: [standard] },
    { value: [], expected: [] },
    { value: null, expected: [legacy] },
  ])(
    'resolves the standard field value $value',
    async ({ value, expected }) => {
      const { response, open } = await openSession('session/new', {
        additionalDirectories: value,
        _meta: { additionalRoots: [legacy] },
      });
      expect(response).toHaveProperty('result.sessionId');
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({
          cliArgs: expect.objectContaining({ addDir: [startup, ...expected] }),
        }),
      );
    },
  );

  it.each([
    { additionalRoots: 'not-an-array' },
    { additionalRoots: [42] },
    { additionalRoots: ['relative/path'] },
  // 【補足】旧フィールドが配列でない・文字列以外を含む・相対パスのときは、JSON-RPC の
  // -32602（Invalid params）エラーを返し、セッションを開かない（open が呼ばれない）こと。
  ])('rejects invalid Air directories $additionalRoots', async (meta) => {
    const { response, open } = await openSession('session/new', {
      _meta: meta,
    });
    expect(response).toMatchObject({ error: { code: -32602 } });
    expect(open).not.toHaveBeenCalled();
  });
});

// 【補足】再開（resume）候補を本物の TranscriptStore で作るヘルパー。手順:
//   1. 一時ディレクトリに空のセッション JSONL（source.jsonl）を書く。
//   2. beginResumeRead() で読み取り試行（attempt）を開始する。これはプロセス全体で同時に 1 つしか走らせない
//      「準入枠（admission）」を取得する処理（core の services/transcript/resume-read-budget.ts）。
//   3. readForResume() で候補を読み、oversizedHistoricalFile=true なら snapshot.size を 64 MiB + 1 に偽装する。
//   4. モック済みの resolveSameRepoTranscriptSession が次の 1 回だけこの候補と attempt を返すように設定する。
// attempt は finish() されると枠を返却し、以後 check() が例外を投げる。テストはこの性質で「枠が返却されたか」を判定する。
// 【補足】`Awaited<ReturnType<typeof f>>` は「関数 f の戻り値の Promise を剥がした型」を取り出すユーティリティ型。
async function readAcpCandidate(oversizedHistoricalFile = false) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'resume-acp-'));
  const filePath = path.join(root, 'source.jsonl');
  const store = new TranscriptStore();
  const writer = await store.acquireSessionWriter({
    filePath,
    sessionId: 'source',
    cwd: root,
    entrypoint: 'cli',
  });
  await writer.recordActiveLeaf(null, { explicit: true, durable: true });
  await writer.close();
  const attempt = await beginResumeRead({});
  const readCandidate = (await store.repository().readForResume(filePath, {
    sessionId: 'source',
    attempt,
  })) as ResumeTranscriptResult;
  const candidate = oversizedHistoricalFile
    ? {
        ...readCandidate,
        snapshot: { ...readCandidate.snapshot, size: 64 * 1024 ** 2 + 1 },
      }
    : readCandidate;
  vi.mocked(resolveSameRepoTranscriptSession).mockResolvedValueOnce({
    sessionPath: filePath,
    messages: candidate.messages,
    fileHistorySnapshots: candidate.fileHistorySnapshots,
    sessionInfo: { id: 'source', originalCwd: root },
    resumeCandidate: candidate,
    resumeAttempt: attempt,
  } as Awaited<ReturnType<typeof resolveSameRepoTranscriptSession>>);
  return {
    root,
    filePath,
    store,
    candidate,
    attempt,
    cleanup: async () => {
      attempt.finish();
      await store.close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

// 【補足】describe 名（中国語）の訳:「ACP 通常の再開候補の接続（配線）」。
// ACP の再開・フォーク要求から、事前に読んだ再開候補が正しく下流へ受け渡され、準入枠が漏れなく返却されることを検証する。
describe('ACP 普通恢复候选接线', () => {
  // 【補足】以前あった 64 MiB の上限を超える過去のトランスクリプトでもフォークを受け付け（拒否しない）、
  // 処理後に準入枠を返却すること。返却の確認は「元の attempt.check() が例外」かつ
  // 「次の beginResumeRead() が待たされずに取得できる」ことで行う。
  it('admits a historical fork candidate above the former 64 MiB ceiling and releases admission', async () => {
    const f = fixture();
    const candidate = await readAcpCandidate(true);
    try {
      await expect(
        f.server.unstable_forkSession({
          sessionId: 'source',
          cwd: candidate.root,
          mcpServers: [],
        }),
      ).resolves.toHaveProperty('sessionId');
      expect(f.manager.open).toHaveBeenCalled();
      expect(() => candidate.attempt.check()).toThrow();
      const next = await beginResumeRead();
      next.finish();
    } finally {
      await candidate.cleanup();
    }
  });

  // 【補足】テスト名（中国語）の訳:「本物の ACP → Manager → ThreadSession → Writer の経路で本文（会話履歴）を
  // 1 回だけ消費し、open がリース（準入枠）を返却した後は新しい attempt で引き継ぐ」。
  // 確認すること:
  //   1. resumeSession() の中で readForResume() が再度呼ばれない（事前に読んだ候補を再利用し、二重読みしない）。
  //   2. セッションライターの取得（acquireSessionWriter）に渡される coldResume.attempt は、元の attempt とは別物。
  //   3. 元の attempt も引き継ぎ用 attempt も、処理完了後には終了済み（check() が例外）＝枠が返却されている。
  //   4. クエリランナーが保持するメッセージが候補のメッセージと一致する。
  // Config は Proxy で「定義していないメソッドは自動で vi.fn() を生やす」万能スタブにしている。
  // ThreadSession.start などはスパイで中身を差し替え、重い初期化を避けている。
  it('真实 ACP → Manager → ThreadSession → Writer 只消费一次正文，open 归还租约后以新 attempt 接管', async () => {
    const f = await readAcpCandidate();
    const resources = new ResourceService();
    const settings = new SettingsService();
    const manager = new ThreadManager({
      permissionManager: createTestPermissionManager(),
      resourceService: resources,
      settingsService: settings,
      modelProviderFactory: () => [],
      modelTransportManager: new ModelTransportManager([]),
    });
    const server = new AcpServer({
      argv: {} as CliArgs,
      manager,
      managerReady: Promise.resolve(),
      connection: {} as acp.AgentSideConnection,
    });
    try {
      await manager.initializeRuntime({ signal: new AbortController().signal });
      const overrides: Record<string, unknown> = {
        getSessionId: () => 'source',
        getWorkingDir: () => f.root,
        getProjectRoot: () => f.root,
        getSessionArtifactProjectRoot: () => f.root,
        getWorkspaceContext: () => ({ getDirectories: () => [f.root] }),
        getTranscriptStore: () => f.store,
        getSessionPersistence: () => true,
        getOutputFormat: () => 'text',
        dispose: async () => {},
        getModel: () => 'm-1',
        getSkillManager: () => ({
          clearInvokedSkillsForAgent: vi.fn(),
          activateSkill: vi.fn(),
        }),
        // 运行配置经 ModelProviderManager 读写，录制路径要能解析出目录项。
        // 実行時設定は ModelProviderManager 経由で読み書きされるため、記録処理の経路からモデルの
        // 一覧項目（エントリ）を解決できるようにしておく必要がある。
        getModelProviderManager: () => ({
          stop: async () => {},
          getModel: async (key: string) => ({ key, enabled: true }),
          getModelConfig: () => undefined,
        }),
      };
      const config = new Proxy(overrides, {
        get(target, key) {
          if (!(key in target)) Reflect.set(target, key, vi.fn());
          return Reflect.get(target, key);
        },
      }) as unknown as Config;
      vi.spyOn(
        ThreadSession.prototype as unknown as { start(): Promise<void> },
        'start',
      ).mockImplementation(async function (this: ThreadSession) {
        Object.assign(this, { config, settings: {} });
      });
      vi.spyOn(
        SessionQueryRunner.prototype as unknown as {
          openSessionStateStore(): unknown;
        },
        'openSessionStateStore',
      ).mockReturnValue({});
      vi.spyOn(manager, 'initialize').mockResolvedValue({
        afterResponseSent: async () => {},
      } as never);
      const read = vi.spyOn(f.store.repository(), 'readForResume');
      const acquire = vi.spyOn(f.store, 'acquireSessionWriter');
      await server.resumeSession({
        sessionId: 'source',
        cwd: f.root,
        mcpServers: [],
      });
      expect(read).not.toHaveBeenCalled();
      const handed = acquire.mock.calls[0][0].coldResume?.attempt;
      expect(handed).toBeDefined();
      expect(handed).not.toBe(f.attempt);
      // open 阶段读完即归还名额；接管用独立 attempt，装配完成后同样释放。
      // open の段階では読み終えた時点で枠を返却する。引き継ぎには独立した attempt を使い、
      // 組み立て（セッション構築）が終わった後に同様に解放する。
      expect(() => f.attempt.check()).toThrow();
      expect(() => handed?.check()).toThrow();
      expect(
        manager.requireSession('source').peekQueryRunner()?.getMessages(),
      ).toEqual(f.candidate.messages);
    } finally {
      await manager.shutdown();
      await resources.dispose();
      await settings.dispose();
      await f.cleanup();
    }
  });

  // 【補足】テスト名（中国語）の訳:「%s が失敗したとき、ACP が本物の候補を冪等に解放する」。
  // 失敗箇所は 2 通り: directories（相対パスの追加ディレクトリで入力検証エラー）と
  // runner（クエリランナー準備の失敗）。どちらでも要求は Error で reject され、元の attempt が終了済みになり、
  // 次の beginResumeRead() が取得できる（枠の取りっぱなし＝以後の再開が永久に待たされる事態を防ぐ）。
  // `as const` で配列を読み取り専用のリテラル型（'directories' | 'runner'）として扱わせる。
  it.each(['directories', 'runner'] as const)(
    '%s 失败由 ACP 幂等释放真实候选',
    async (kind) => {
      const host = fixture();
      vi.useRealTimers();
      const f = await readAcpCandidate();
      try {
        if (kind === 'runner')
          host.runner.mockRejectedValueOnce(new Error('runner failed'));
        const response = host.server.resumeSession({
          sessionId: 'source',
          cwd: f.root,
          mcpServers: [],
          ...(kind === 'directories'
            ? { additionalDirectories: ['relative'] }
            : {}),
        });
        const rejected = response.catch((error: unknown) => error);
        expect(await rejected).toBeInstanceOf(Error);
        expect(() => f.attempt.check()).toThrow();
        const next = await beginResumeRead({});
        next.finish();
      } finally {
        await f.cleanup();
      }
    },
  );
});

// 【補足】findBlockedPromptCommand は AcpServer の protected 拡張点（オープン版は常に null を返す）。
// サブクラスで「/plan を禁止」にしたとき、prompt() がターンを送信（submitMessage）せず、
// 「Unknown command: /plan」をそのままクライアントへ送って end_turn で終わることを確認する。
describe('ACP blocked prompt command hook', () => {
  class BlockingAcpServer extends AcpServer {
    protected override findBlockedPromptCommand(
      prompt: readonly acp.ContentBlock[],
    ): string | null {
      return prompt.length === 1 &&
        prompt[0].type === 'text' &&
        prompt[0].text.trim().startsWith('/plan')
        ? 'plan'
        : null;
    }
  }

  it('returns Unknown command before submitting a turn', async () => {
    const sendDirectText = vi.fn(async () => ({
      stopReason: 'end_turn' as const,
    }));
    const submitMessage = vi.fn();
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(),
      requireSession: () => ({ requireConfig: () => ({}) }),
      submitMessage,
    } as unknown as ThreadManager;
    const server = new BlockingAcpServer({
      argv: {} as CliArgs,
      manager,
      managerReady: Promise.resolve(),
      connection: {} as acp.AgentSideConnection,
    });
    const state = {
      sessionId: 'session-1',
      host: { sendDirectText },
      active: false,
    } as unknown as AcpSessionState;
    // 【補足】private な sessions マップに `as unknown as {...}` で型を付け替えて直接セッションを登録する
    // （TypeScript の private はコンパイル時だけの制約なので、実行時にはアクセスできる）。
    (
      server as unknown as { sessions: Map<string, AcpSessionState> }
    ).sessions.set('session-1', state);

    const response = await server.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: '/plan' }],
    });

    expect(sendDirectText).toHaveBeenCalledWith('Unknown command: /plan');
    expect(response).toEqual({ stopReason: 'end_turn' });
    expect(submitMessage).not.toHaveBeenCalled();
  });
});

// 【補足】クライアントが prompt に messageId を付けて送った場合、それがユーザーメッセージの uuid として
// 使われる（指定が無ければ AcpServer が randomUUID() で採番する）ことを確認する。
// クライアント側のメッセージとサーバー側の履歴を同じ ID で対応付けられないと、巻き戻し（rewind）などで
// 対象メッセージを特定できなくなるため。
describe('ACP prompt identity', () => {
  it('uses the client-provided messageId as the user message uuid', async () => {
    const submitMessage = vi.fn(async (..._args: unknown[]) => {});
    let resolvePrompt!: (response: acp.PromptResponse) => void;
    const beginPrompt = vi.fn(() => ({
      promise: new Promise<acp.PromptResponse>((resolve) => {
        resolvePrompt = resolve;
      }),
      fail: vi.fn(),
    }));
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(),
      requireSession: () => ({ requireConfig: () => ({}) }),
      submitMessage,
    } as unknown as ThreadManager;
    const server = new AcpServer({
      argv: {} as CliArgs,
      manager,
      managerReady: Promise.resolve(),
      connection: {
        sessionUpdate: vi.fn(async () => ({})),
      } as unknown as acp.AgentSideConnection,
    });
    const state = {
      sessionId: 'session-1',
      host: { beginPrompt },
      callContext: {},
      abortController: new AbortController(),
      active: false,
    } as unknown as AcpSessionState;
    (
      server as unknown as { sessions: Map<string, AcpSessionState> }
    ).sessions.set('session-1', state);

    // 【補足】prompt() はターン完了まで解決しないので await せず（void で投げっぱなし）、
    // vi.waitFor で submitMessage が呼ばれるまでポーリングして待つ。最後に resolvePrompt でターンを完了させる。
    // submitMessage.mock.calls[0]![2] は 1 回目の呼び出しの第 3 引数（メッセージのオプション）。
    void server.prompt({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'hi' }],
      messageId: 'client-message-1',
    });

    await vi.waitFor(() => expect(submitMessage).toHaveBeenCalledOnce());
    expect(beginPrompt).toHaveBeenCalledWith('client-message-1', 'hi');
    expect(submitMessage.mock.calls[0]![2]).toMatchObject({
      uuid: 'client-message-1',
    });
    resolvePrompt({ stopReason: 'end_turn' });
  });
});

// 【補足】初期コマンド一覧（スラッシュコマンドなど、available_commands_update 通知）の送信順序のテスト。
// AcpServer.scheduleAvailableCommands() は、セッション準備（チェックポイント保存・履歴再生・ランナー準備）が
// すべて終わり、さらにセッション開設の応答を返した後（setTimeout 0）に通知する。
// 応答より先に通知が届くと、クライアントはまだ知らないセッション ID の通知を受け取り、取りこぼしてしまうため。
// 各テストは deferred() で準備処理を止めておき、「止まっている間は通知されない」「応答後のタイマー実行で 1 回だけ通知」
// を偽タイマーで段階的に確認する。
describe('ACP initial command notification ordering', () => {
  // 【補足】newSession: チェックポイント保存が終わるまで通知しない。応答が返った時点でもまだ通知せず、
  // タイマーを進めて初めて、そのセッション ID で 1 回だけ通知する。
  it('waits for the checkpoint and sends commands after the new-session response', async () => {
    const f = fixture();
    const gate = deferred();
    f.checkpoint.mockImplementation(() => gate.promise);
    const response = f.server.newSession({ cwd: '/workspace', mcpServers: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.checkpoint).toHaveBeenCalledOnce();
    expect(f.afterResponse).toHaveBeenCalledOnce();
    expect(mocks.notify).not.toHaveBeenCalled();
    gate.resolve();
    const { sessionId } = await response;
    expect(mocks.notify).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(sessionId);
  });
  // 【補足】チェックポイント保存が失敗したセッションは、エラー応答になり、コマンド一覧も通知しない
  // （存在しないセッションを告知しない）。
  it('does not advertise a session whose checkpoint fails', async () => {
    const f = fixture();
    const gate = deferred();
    f.checkpoint.mockImplementation(() => gate.promise);
    const response = f.server.newSession({ cwd: '/workspace', mcpServers: [] });
    const rejected = response.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.notify).not.toHaveBeenCalled();
    gate.reject(new Error('checkpoint failed'));
    expect(await rejected).toMatchObject({ message: 'checkpoint failed' });
    await vi.runAllTimersAsync();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  // 【補足】loadSession: 過去の会話履歴をクライアントへ再生（replay）し終えるまで通知しない。
  it('waits for history replay before advertising a loaded session', async () => {
    const f = fixture();
    const gate = deferred();
    mocks.replay.mockImplementation(() => gate.promise);
    const response = f.server.loadSession({
      sessionId: 'source',
      cwd: '/workspace',
      mcpServers: [],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.replay).toHaveBeenCalledOnce();
    expect(mocks.notify).not.toHaveBeenCalled();
    gate.resolve();
    await response;
    expect(mocks.notify).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('source');
  });
  // 【補足】resume / fork: クエリランナー（会話を実行する部品）の準備が終わるまで通知しない。
  it.each(['resume', 'fork'] as const)(
    'waits for runner preparation on %s',
    async (method) => {
      const f = fixture();
      const gate = deferred();
      f.runner.mockImplementation(async () => {
        await gate.promise;
        return {};
      });
      const request = {
        sessionId: 'source',
        cwd: '/workspace',
        mcpServers: [],
      };
      const response =
        method === 'resume'
          ? f.server.resumeSession(request)
          : f.server.unstable_forkSession(request);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.runner).toHaveBeenCalledOnce();
      expect(mocks.notify).not.toHaveBeenCalled();
      gate.resolve();
      await response;
      expect(mocks.notify).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      expect(mocks.notify).toHaveBeenCalledOnce();
    },
  );
  // 【補足】通知がタイマー待ちの間にセッションが閉じられたら、予約済みの通知を送らない
  // （タイマー内で state.disposed を確認している）。閉じたセッションへの通知でクライアントが混乱するのを防ぐ。
  it('does not publish the queued command list after the session closes', async () => {
    const f = fixture();
    const { sessionId } = await f.server.newSession({
      cwd: '/workspace',
      mcpServers: [],
    });
    await f.server.closeSession({ sessionId });
    await vi.runAllTimersAsync();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
