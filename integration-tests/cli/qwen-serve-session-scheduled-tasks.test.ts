import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '@qwen-code/sdk';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  runScheduledTaskManually,
  type ScheduledTaskRunPrompt,
} from '../../packages/web-shell/client/utils/scheduledTaskManualRun.js';
import type { TranslateFn } from '../../packages/web-shell/client/components/dialogs/scheduledTasksSchedule.js';

// 【補足】このファイルの役割: ビルド済みの実 daemon（dist/cli.js serve）を起動し、セッションに紐づく
// 定期実行（scheduled task）まわりの HTTP API を、偽 OpenAI サーバー（モデル応答だけを決定的にしたもの）相手に
// エンドツーエンドで検証する統合テスト。検証する観点:
// 1. セッション内でモデルが cron_create ツールを呼んで作ったセッション限定 cron を列挙・キャンセルでき、
//    それが永続タスク（GET /scheduled-tasks）には現れないこと。
// 2. セッションに紐づく永続タスク（sessionMode: 'persistent'）の手動実行は、/run の記録だけでは
//    プロンプトが送られず、Web Shell の runScheduledTaskManually（packages/web-shell/client/utils/scheduledTaskManualRun.ts）
//    の共通フローを通して初めてセッションにプロンプトが届くこと。
// 3. セッションのタスクキャンセル API で永続タスクはキャンセルできない（not_session_scoped）こと。
// 4. loop_wakeup ツールで作った自己ペースのループ待機を列挙・キャンセルできること。
// 5. 有効な永続タスクを持つアイドルセッションをアーカイブすると、タスクが一時停止（enabled=false）されること。
// テストは describe 内で順に依存する（sessionId / boundPersistentTaskId を共有）点に注意。

// 【補足】ROOT はリポジトリのルート。import.meta.dirname は Node.js の ESM でこのファイルのディレクトリを表す。
// HOME は PID 付きの一時ディレクトリで、ワークスペースも兼ねる。MANUAL_MARKER は手動実行が本当に
// モデルまで届いたかを判定するための目印文字列。
const ROOT = resolve(import.meta.dirname, '../..');
const CLI = join(ROOT, 'dist/cli.js');
const HOME = join(tmpdir(), `qwen-real-session-scheduled-${process.pid}`);
const WORKSPACE = HOME;
const TOKEN = 'integration-session-scheduled-task-token';
const MANUAL_MARKER = 'REAL_BOUND_SESSION_MANUAL_RUN_7742';
let server: ChildProcessWithoutNullStreams;
let fake: FakeOpenAIServer;
let client: DaemonClient;
let baseUrl = '';

/** Launch the real built daemon. All HTTP and ACP subprocess traffic in this
 * test uses real sockets; only LLM responses are deterministic.
 *
 * 日本語
 * ビルド済みの実 daemon を起動する。このテストの HTTP 通信と ACP サブプロセス通信はすべて実ソケットを使い、
 * LLM の応答だけを決定的（deterministic）にしている。
 *
 * 【補足】stdout に出る「qwen serve listening on <URL>」を最大 60 秒ポーリングして待受 URL を得たら
 * DaemonClient（@qwen-code/sdk）を作る。途中で daemon が終了したら stderr ログを添えて失敗させる。
 * ログは HOME 配下の daemon.stdout.log / daemon.stderr.log に追記される。 */
async function startDaemon(): Promise<void> {
  mkdirSync(HOME, { recursive: true });
  let stdoutContent = '';
  // Never inherit the host session's selected provider/model credentials.
  // The previous spread of process.env could route prompts to the real user
  // model even when a fake OpenAI endpoint was supplied.
  //
  // 日本語
  // ホスト側セッションで選択されているプロバイダー/モデルの認証情報を決して継承しない。
  // 以前は process.env を展開していたため、偽の OpenAI エンドポイントを指定しても、
  // プロンプトが実ユーザーのモデルへ送られてしまう可能性があった。
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME,
    TMPDIR: HOME,
    QWEN_RUNTIME_DIR: join(HOME, 'runtime'),
    DEBUG: '1',
    OPENAI_API_KEY: 'fake-key',
    OPENAI_BASE_URL: fake.baseUrl,
    OPENAI_MODEL: 'fake-model',
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  };

  server = spawn(
    process.execPath,
    [
      CLI,
      'serve',
      '--port',
      '0',
      '--hostname',
      '127.0.0.1',
      '--token',
      TOKEN,
      '--workspace',
      WORKSPACE,
      '--initialize-timeout-ms',
      '60000',
    ],
    { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const [stderrFile, stdoutFile] = [
    join(HOME, 'daemon.stderr.log'),
    join(HOME, 'daemon.stdout.log'),
  ];
  server.stderr.setEncoding('utf8');
  server.stderr.on('data', (d) => {
    void appendFile(stderrFile, d);
  });
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (d) => {
    stdoutContent += d;
    void appendFile(stdoutFile, d);
  });

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const endpoint = stdoutContent.match(
      /qwen serve listening on (https?:\/\/\S+)/,
    );
    if (endpoint?.[1]) {
      baseUrl = endpoint[1];
      client = new DaemonClient({ baseUrl, token: TOKEN });
      return;
    }
    if (server.exitCode !== null) {
      throw new Error(
        `serve exited with code ${server.exitCode}: ${await readFile(stderrFile, 'utf-8')}`,
      );
    }
    await sleep(100);
  }
  throw new Error('daemon failed to start within 60s');
}

// 【補足】SIGTERM で停止を依頼し、exit を最大 10 秒待つ。それでも終わらなければ SIGKILL で強制終了する。
async function stopDaemon(): Promise<void> {
  if (!server || server.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    server.once('exit', () => resolve());
    setTimeout(() => resolve(), 10_000);
  });
  server.kill('SIGTERM');
  await closed;
  if (server.exitCode === null) server.kill('SIGKILL');
}

// 【補足】偽 OpenAI サーバーが受け取った Chat Completions リクエストボディから、最後のメッセージが
// user ならそのテキストを取り出す（content は文字列またはパーツ配列の両形式に対応）。応答の振り分けに使う。
function latestUserText(body: string): string {
  const messages = (
    JSON.parse(body) as {
      messages?: Array<{ role?: string; content?: unknown }>;
    }
  ).messages;
  const last = messages?.[messages.length - 1];
  if (last?.role !== 'user') return '';
  if (typeof last.content === 'string') return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .map((part) =>
        typeof part === 'object' &&
        part !== null &&
        'text' in part &&
        typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .join('');
  }
  return '';
}

// 【補足】Bearer 認証付きで daemon の任意パスを呼ぶ汎用ヘルパー。2xx 以外はステータスとボディ付きで例外、
// 空ボディなら undefined、それ以外は JSON をパースして返す。
async function scheduledTaskRequest(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<unknown> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(options.body !== undefined
        ? { 'Content-Type': 'application/json' }
        : {}),
    },
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status} ${path}: ${text}`);
  }
  return text ? JSON.parse(text) : undefined;
}

// 【補足】runScheduledTaskManually に渡す翻訳関数（i18n）のスタブ。必要なキーだけ英文を返し、他はキーをそのまま返す。
const english: TranslateFn = ((key: string) => {
  if (key === 'scheduledTasks.error.runFailed') return 'Run failed';
  if (key === 'scheduledTasks.error.oneShotConsumedButFailed') {
    return 'Task consumed before run';
  }
  return key;
}) as TranslateFn;

// 【補足】偽モデルの応答ルール（最後のユーザーテキストで分岐）:
// - CREATE_SESSION_CRON_* → cron_create ツール呼び出し（セッション限定の毎日 0:00 cron）
// - CREATE_LOOP_WAKEUP_* → loop_wakeup ツール呼び出し（1 時間後に起こす自己ペースループ）
// - CREATE_MANUAL_PROMPT を含む → MANUAL_MARKER 入りの返答（手動実行がモデルに届いた証拠）
// - それ以外 → 'Acknowledged.'
// fakeToolCall はツール呼び出し形式の応答を組み立てるヘルパー（integration-tests/fake-openai-server.ts）。
beforeAll(async () => {
  fake = await startFakeOpenAIServer(({ body }) => {
    const last = latestUserText(JSON.stringify(body));
    if (last.includes('CREATE_SESSION_CRON_')) {
      return {
        toolCalls: [
          fakeToolCall('cron_create', {
            cron: '0 0 * * *',
            prompt: 'A session-only cron audit',
            recurring: true,
          }),
        ],
      };
    }
    if (last.includes('CREATE_LOOP_WAKEUP_')) {
      return {
        toolCalls: [
          fakeToolCall('loop_wakeup', {
            delaySeconds: 3600,
            prompt: 'A pending self-paced loop audit',
          }),
        ],
      };
    }
    if (last === 'SESSION_CRON_CREATED') {
      return { content: 'Created session cron.' };
    }
    if (last.includes(CREATE_MANUAL_PROMPT)) {
      return { content: `Received manual prompt: ${MANUAL_MARKER}` };
    }
    return { content: 'Acknowledged.' };
  });
  await startDaemon();
}, 90_000);

afterAll(async () => {
  await stopDaemon();
  await fake.close();
});

// 【補足】beforeAll のコールバックはテスト実行時に呼ばれるため、ここで後から宣言した定数も参照できる
// （const の TDZ＝宣言前アクセス禁止に引っかからない）。sessionId 等はテスト間で引き継ぐ共有状態。
const CREATE_MANUAL_PROMPT = 'RUN_BOUND_SESSION_MANUALLY';
let sessionId: string;
let boundPersistentTaskId: string;

describe('real daemon session scheduled tasks', () => {
  // 【補足】モデルに cron_create を呼ばせてセッション限定 cron を作り、GET /session/:id/tasks（sessionTasks）で
  // 列挙→キャンセル→空になることを確認する。最後に永続タスク一覧が空のままであることを確認し、
  // セッション限定 cron が永続ストアへ漏れないことを検証する。
  it('enumerates and cancels session cron/jobs and preserves durable tasks', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: HOME,
      approvalMode: 'yolo',
    });
    sessionId = session.sessionId;
    await client.prompt(sessionId, {
      prompt: [{ type: 'text', text: 'CREATE_SESSION_CRON_1' }],
    });
    // Required fixture witness: this protocol test is valid only when the
    // actual ACP subprocess reaches the deterministic local model server.
    // 必須のフィクスチャ確認: このプロトコルテストは、実際の ACP サブプロセスが
    // 決定的なローカルモデルサーバーに到達した場合にのみ有効である。
    expect(fake.requests.length).toBeGreaterThan(0);

    // 【補足】vi.waitFor はコールバックが例外を投げなくなるまで再試行する（非同期にタスクが登録されるのを待つ）。
    await vi.waitFor(async () => {
      const snapshot = await client.sessionTasks(sessionId);
      expect(snapshot.scheduledTasks).toEqual([
        expect.objectContaining({
          source: 'cron',
          cronExpr: '0 0 * * *',
          recurring: true,
          prompt: 'A session-only cron audit',
          nextRunAt: expect.any(Number),
        }),
      ]);
    });
    const cronId = client
      ? (await client.sessionTasks(sessionId)).scheduledTasks![0]!.id
      : '';
    expect(await client.sessionTaskCancel(sessionId, cronId, 'cron')).toEqual({
      cancelled: true,
    });
    await vi.waitFor(async () => {
      expect(
        (await client.sessionTasks(sessionId)).scheduledTasks ?? [],
      ).toEqual([]);
    });

    const route = await scheduledTaskRequest('/scheduled-tasks');
    expect(route).toMatchObject({ tasks: [] });
  }, 60_000);

  // 【補足】セッションに紐づく永続タスクの手動実行の検証。
  // 前半（対照実験）: 素の POST /scheduled-tasks/:id/run は実行履歴（runs の manual）を記録するだけで、
  //   モデルへのリクエストは 1 件も増えず、プロンプトも送られないことを確認する。
  // 後半: runScheduledTaskManually を実 API に接続して呼び、処理順が
  //   fresh（最新一覧の再取得）→ assert-owner（所有セッション確認）→ enqueue（プロンプト送信）→ record（実行記録）
  //   であること、トランスクリプトにモデル応答（MANUAL_MARKER）が現れること、manual 実行が 1 件増えることを確認する。
  it('requires a genuine bound-session prompt for manual runs, not a record-only /run call', async () => {
    const manualSession = await client.createOrAttachSession({
      workspaceCwd: HOME,
      approvalMode: 'yolo',
    });
    sessionId = manualSession.sessionId;
    const created = (await scheduledTaskRequest('/scheduled-tasks', {
      method: 'POST',
      body: {
        cron: '0 0 * * *',
        prompt: CREATE_MANUAL_PROMPT,
        recurring: true,
        sessionId,
        sessionMode: 'persistent',
      },
    })) as DaemonScheduledTask;
    boundPersistentTaskId = created.id;

    // Negative control: previous environment-panel behavior, a bare /run
    // POST, records but cannot ever send this bound-session prompt. Freeze
    // both the request count and prompt bytes at this call's boundary.
    //
    // 日本語
    // 対照実験（negative control）: 以前の環境パネルの挙動である素の /run POST は、記録はするが
    // この紐づきセッションのプロンプトを送ることは決してできない。この呼び出しの境界で
    // リクエスト数とプロンプトのバイト列の両方を固定して確認する。
    // 【補足】直後に別プロンプトを 1 回送るのは、仮に遅れてプロンプトが送られる場合もそれを確実に観測するための待ち合わせ（quiescence）。
    const requestsBeforeBareRun = fake.requests.length;
    const bareRun = (await scheduledTaskRequest(
      `/scheduled-tasks/${created.id}/run`,
      { method: 'POST' },
    )) as DaemonScheduledTask;
    expect(fake.requests).toHaveLength(requestsBeforeBareRun);
    await client.prompt(sessionId, {
      prompt: [{ type: 'text', text: 'POST_BARE_RUN_QUIESCENCE' }],
    });
    expect(JSON.stringify(fake.requests)).not.toContain(CREATE_MANUAL_PROMPT);
    expect(bareRun.runs.filter((run) => run.kind === 'manual')).toHaveLength(
      (created.runs ?? []).filter((run) => run.kind === 'manual').length + 1,
    );

    // 【補足】order に各コールバックの呼び出し順を記録し、最後に期待順と比較する。
    // onRunPrompt は「プロンプトをセッションへ送る」部分で、ここでは DaemonClient.prompt で実送信する。
    const order: string[] = [];
    const onRunPrompt: ScheduledTaskRunPrompt = async (
      prompt,
      boundSessionId,
      workspaceCwd,
    ) => {
      expect(prompt).toBe(CREATE_MANUAL_PROMPT);
      expect(boundSessionId).toBe(sessionId);
      expect(workspaceCwd).toBeUndefined();
      order.push('enqueue');
      await client.prompt(sessionId, {
        prompt: [{ type: 'text', text: prompt }],
      });
    };
    await runScheduledTaskManually(
      created,
      {
        assertScheduledTaskOwnerSelection: async (ownerSessionId) => {
          expect(ownerSessionId).toBe(sessionId);
          order.push('assert-owner');
        },
        listScheduledTasks: async (workspaceId) => {
          order.push('fresh');
          expect(workspaceId).toBeUndefined();
          const response = (await scheduledTaskRequest('/scheduled-tasks')) as {
            tasks: DaemonScheduledTask[];
          };
          return response.tasks;
        },
        runScheduledTask: async (id, workspaceId) => {
          order.push('record');
          return (await scheduledTaskRequest(`/scheduled-tasks/${id}/run`, {
            method: 'POST',
            body: { workspaceCwd: workspaceId },
          })) as DaemonScheduledTask;
        },
      },
      onRunPrompt,
      english,
      {
        reload: () => undefined,
        onError: (error) => {
          throw error;
        },
      },
    );
    expect(order).toEqual(['fresh', 'assert-owner', 'enqueue', 'record']);

    const transcript = await client.getSessionTranscriptPage(sessionId);
    expect(JSON.stringify(transcript)).toContain(
      `Received manual prompt: ${MANUAL_MARKER}`,
    );
    const after = (await scheduledTaskRequest('/scheduled-tasks')) as {
      tasks: DaemonScheduledTask[];
    };
    const actualRun = after.tasks.find((task) => task.id === created.id)!;
    expect(actualRun).toMatchObject({
      id: created.id,
      enabled: true,
      recurring: true,
      sessionId,
    });
    expect(actualRun.runs.filter((run) => run.kind === 'manual')).toHaveLength(
      bareRun.runs.filter((run) => run.kind === 'manual').length + 1,
    );
    expect(actualRun.lastFiredAt).toBeGreaterThanOrEqual(
      bareRun.lastFiredAt ?? 0,
    );

    // The control and actual run both recorded, yet only the shared manual
    // flow reached the ACP session/model and returned visible output.
    // 対照実験と実際の実行はどちらも記録されたが、ACP セッション/モデルに届いて目に見える出力を返したのは
    // 共通の手動実行フローの方だけである。
    const snapshots = await client.sessionTasks(sessionId);
    expect(snapshots.sessionId).toBe(sessionId);
  }, 60_000);

  // 【補足】前テストで作った永続タスクの ID を、セッション用キャンセル API（kind: 'cron'）に渡しても
  // cancelled: false / reason: 'not_session_scoped' で拒否され、永続タスクが残ることを検証する。
  // セッション側の操作で永続（durable）タスクを誤って消せないようにするための境界チェック。
  it('does not let the cron task cancel route cancel a durable task', async () => {
    const tasks = await scheduledTaskRequest('/scheduled-tasks');
    const durable = (tasks as { tasks: DaemonScheduledTask[] }).tasks.find(
      (task) => task.id === boundPersistentTaskId,
    )!;
    expect(durable).toBeDefined();
    expect(durable.sessionId).toBe(sessionId);
    const result = (await scheduledTaskRequest(
      `/session/${sessionId}/tasks/${durable.id}/cancel`,
      { method: 'POST', body: { kind: 'cron' } },
    )) as { cancelled: boolean; reason?: string };
    expect(result).toMatchObject({
      cancelled: false,
      reason: 'not_session_scoped',
    });
    expect(
      (
        (await scheduledTaskRequest('/scheduled-tasks')) as {
          tasks: DaemonScheduledTask[];
        }
      ).tasks.some((task) => task.id === durable.id),
    ).toBe(true);
  }, 30_000);

  // 【補足】promptNonBlocking（ターン完了を待たずに送信）でモデルに loop_wakeup を呼ばせ、
  // source: 'wakeup' の非定期タスクとして列挙されること、キャンセル後に一覧から消えることを検証する。
  it('lists and cancels a pending loop wakeup over the real daemon', async () => {
    const loopSession = await client.createOrAttachSession({
      workspaceCwd: HOME,
      approvalMode: 'yolo',
    });
    await client.promptNonBlocking(loopSession.sessionId, {
      prompt: [{ type: 'text', text: 'CREATE_LOOP_WAKEUP_1' }],
    });
    await vi.waitFor(async () => {
      const snapshot = await client.sessionTasks(loopSession.sessionId);
      expect(snapshot.scheduledTasks).toEqual([
        expect.objectContaining({ source: 'wakeup', recurring: false }),
      ]);
    });
    const id = (await client.sessionTasks(loopSession.sessionId))
      .scheduledTasks![0]!.id;
    await client.sessionTaskCancel(loopSession.sessionId, id, 'cron');
    await vi.waitFor(async () => {
      expect(
        (await client.sessionTasks(loopSession.sessionId)).scheduledTasks ?? [],
      ).toEqual([]);
    });
  }, 45_000);

  // 【補足】有効な永続タスクを持つアイドルセッションを POST /sessions/archive（requireIdle: true）でアーカイブすると、
  // アーカイブ自体は成功し、紐づくタスクが enabled=false（一時停止）になることを検証する。
  // アーカイブ済みセッションに向けてタスクが発火し続けるのを防ぐ設計。
  it('archives an idle session that owns an enabled bound durable task and pauses the task', async () => {
    const boundSession = await client.createOrAttachSession({
      workspaceCwd: HOME,
      approvalMode: 'yolo',
      sessionScope: 'thread',
    });
    await client.prompt(boundSession.sessionId, {
      prompt: [{ type: 'text', text: 'seed archive transcript' }],
    });

    const created = (await scheduledTaskRequest('/scheduled-tasks', {
      method: 'POST',
      body: {
        cron: '0 0 1 1 *',
        prompt: 'archive bound durable task',
        recurring: true,
        sessionId: boundSession.sessionId,
      },
    })) as DaemonScheduledTask;
    expect(created.enabled).toBe(true);
    expect(created.sessionId).toBe(boundSession.sessionId);

    // Wait past CronScheduler's 300ms fs.watch debounce so the live session
    // scheduler has actually loaded the bound durable task before archiving.
    // CronScheduler の fs.watch デバウンス（300ms）を超えて待ち、アーカイブ前に
    // 稼働中セッションのスケジューラが紐づいた永続タスクを実際に読み込んだ状態にする。
    await new Promise((resolve) => setTimeout(resolve, 600));

    const archiveBody = (await scheduledTaskRequest('/sessions/archive', {
      method: 'POST',
      body: { sessionIds: [boundSession.sessionId], requireIdle: true },
    })) as {
      archived: string[];
      errors?: unknown[];
    };
    expect(archiveBody.archived).toEqual([boundSession.sessionId]);
    expect(archiveBody.errors ?? []).toEqual([]);

    const listed = (await scheduledTaskRequest('/scheduled-tasks')) as {
      tasks: DaemonScheduledTask[];
    };
    const archivedTask = listed.tasks.find((task) => task.id === created.id);
    expect(archivedTask?.enabled).toBe(false);
  }, 45_000);
});
