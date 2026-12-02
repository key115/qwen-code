/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./session-pr-bindings.ts の `GET /sessions/pr-bindings` ルートの単体テスト。
// このルートはプロセス全体を対象とする読み取り専用の逆引きで、各ワークスペースの chats ディレクトリにある
// `<sessionId>.pr.json`（PR サイドカー: セッションに紐づく PR の一覧ファイル）を直接スキャンし、
// 「どのセッションがどの PR に紐づいているか」を返す。チャネルワーカーが GitHub イベントを
// その PR を追跡しているセッションへルーティングするために使う。
// 主な検証観点:
//  - サイドカー + トランスクリプト（`<sessionId>.jsonl`）から行を作り、sourceType / updatedAt を付与すること
//  - 読めないファイル等の I/O 失敗は partial: true（「バインドが無い」ではなく「不明」）とし、
//    stderr への診断ログはワークスペースごとに 1 行だけ出すこと
//  - 機械所有（sourceType: 'agent' 等、カタログ非表示）のセッションやアーカイブ済みセッションを除外すること
//  - ブリッジのメモリ上にしか無いバインディング（サイドカー書き込み前）をマージすること（上限 10 件）
//  - 信頼されていない非プライマリワークスペースを除外すること
//  - PR ごとの watching フラグ（./session-pr-watches.ts の collectActivePrWatches の結果）を付与すること
// ファイルは一時ディレクトリ（QWEN_RUNTIME_DIR）上に本物を書き、ブリッジとレジストリは最小のスタブを使う。

import express from 'express';
import request from 'supertest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PR_BINDING_ROLES } from '@qwen-code/channel-base';
import {
  PR_BINDING_ROLES as CORE_PR_BINDING_ROLES,
  Storage,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  WorkspaceEntry,
  WorkspaceEntryState,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceGenerationGuard } from '../workspace-registry.js';
import { registerSessionPrBindingsRoutes } from './session-pr-bindings.js';

// 【補足】PR 監視の検出（collectActivePrWatches）だけをモックし、既定では空の Map
// （＝どのセッションも監視していないと確定）を返させる。prWatchKey など他の関数は本物を使う部分モック。
const watchMocks = vi.hoisted(() => ({
  collectActivePrWatches: vi.fn(),
}));

vi.mock('./session-pr-watches.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./session-pr-watches.js')>();
  return {
    ...actual,
    collectActivePrWatches: watchMocks.collectActivePrWatches,
  };
});

const SESSION_A = '00000000-0000-4000-8000-00000000000a';
const SESSION_B = '00000000-0000-4000-8000-00000000000b';
const SESSION_C = '00000000-0000-4000-8000-00000000000c';

// 【補足】runtimeDir: テストごとの一時ランタイムディレクトリ（セッション保存先の基点）。
// liveSessions: ブリッジがメモリ上に持つ「生存中のセッション一覧」の代わり（ワークスペース cwd → サマリー配列）。
// stderrSpy: captureStderr() で差し替えた process.stderr.write を afterEach で元に戻すための参照。
let runtimeDir: string;
let liveSessions: Map<string, BridgeSessionSummary[]>;
let stderrSpy: { mockRestore(): void } | undefined;

// 【補足】テストごとに一時ディレクトリを作り、環境変数 QWEN_RUNTIME_DIR で core の Storage の
// 保存先をそこへ向ける（実ユーザーのホームディレクトリを汚さないため）。afterEach で元に戻して削除する。
beforeEach(async () => {
  runtimeDir = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-pr-bindings-runtime-'),
  );
  process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
  liveSessions = new Map();
  watchMocks.collectActivePrWatches.mockReset();
  watchMocks.collectActivePrWatches.mockResolvedValue(new Map());
});

afterEach(async () => {
  stderrSpy?.mockRestore();
  stderrSpy = undefined;
  delete process.env['QWEN_RUNTIME_DIR'];
  await fsp.rm(runtimeDir, { recursive: true, force: true });
});

// 【補足】process.stderr.write を spy で差し替え、書き込まれた文字列を配列に集めて返す。
// ルートの診断ログ（'[serve] PR bindings scan: ...'）の内容と行数を検証するために使う。
function captureStderr(): string[] {
  const lines: string[] = [];
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
    chunk: unknown,
  ) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return lines;
}

// 【補足】一時ワークスペースを作る。realpath でシンボリックリンクを解決した実パスを返すのは、
// macOS の /tmp → /private/tmp のような差異でパス比較が食い違わないようにするため【推測】。
async function makeWorkspace(): Promise<string> {
  const cwd = await fsp.mkdtemp(path.join(runtimeDir, 'work-'));
  return await fsp.realpath(cwd);
}

// 【補足】ワークスペースのセッション保存ディレクトリ（<projectDir>/chats）。
// その下にトランスクリプト（.jsonl）とサイドカー（.pr.json）が並ぶ。
function chatsDirFor(cwd: string): string {
  return path.join(new Storage(cwd).getProjectDir(), 'chats');
}

function transcriptPath(cwd: string, sessionId: string): string {
  return path.join(chatsDirFor(cwd), `${sessionId}.jsonl`);
}

function sidecarPath(cwd: string, sessionId: string): string {
  return path.join(chatsDirFor(cwd), `${sessionId}.pr.json`);
}

// 【補足】トランスクリプトファイルを作るヘルパー。
//  - sourceType: 指定すると session_source システムレコードを追加し、セッションの出自（web-shell, agent 等）を記録する
//  - recordCwd: レコードの cwd を別プロジェクトにする（ハッシュ衝突など他プロジェクトのファイルの模擬）
//  - archived: chats/archive 配下（アーカイブ済み）に置く
//  - mtime: ファイルの更新時刻を設定する（updatedAt の元になる）
async function seedTranscript(
  cwd: string,
  sessionId: string,
  opts: {
    sourceType?: string;
    recordCwd?: string;
    archived?: boolean;
    mtime?: Date;
  } = {},
): Promise<string> {
  const dir = opts.archived
    ? path.join(chatsDirFor(cwd), 'archive')
    : chatsDirFor(cwd);
  await fsp.mkdir(dir, { recursive: true });
  const records: Array<Record<string, unknown>> = [
    {
      uuid: `${sessionId}-user-1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-11-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: opts.recordCwd ?? cwd,
    },
  ];
  if (opts.sourceType !== undefined) {
    records.push({
      uuid: `${sessionId}-source`,
      parentUuid: `${sessionId}-user-1`,
      sessionId,
      timestamp: '2026-11-01T00:00:01.000Z',
      type: 'system',
      subtype: 'session_source',
      systemPayload: { sourceType: opts.sourceType },
      cwd: opts.recordCwd ?? cwd,
    });
  }
  const file = path.join(dir, `${sessionId}.jsonl`);
  await fsp.writeFile(
    file,
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
  if (opts.mtime) await fsp.utimes(file, opts.mtime, opts.mtime);
  return file;
}

// 【補足】PR サイドカーを作るヘルパー。numbers の各 PR を core の upsertSessionPr()（本番と同じ書き込み関数）で
// 追加する。numbers が空なら `{ prs: [] }`（バインド解除済みを示す空のサイドカー = tombstone）を書く。
async function seedBinding(
  cwd: string,
  sessionId: string,
  numbers: number[],
  opts: {
    archived?: boolean;
    state?: 'open' | 'merged' | 'closed';
    role?: 'review' | 'verify' | 'fix';
  } = {},
): Promise<string> {
  const dir = opts.archived
    ? path.join(chatsDirFor(cwd), 'archive')
    : chatsDirFor(cwd);
  await fsp.mkdir(dir, { recursive: true });
  const prPath = path.join(dir, `${sessionId}.pr.json`);
  for (const number of numbers) {
    await upsertSessionPr(prPath, {
      number,
      url: `https://github.com/acme/widgets/pull/${number}`,
      state: opts.state ?? 'open',
      ...(opts.role !== undefined ? { role: opts.role } : {}),
    });
  }
  if (numbers.length === 0) {
    await fsp.writeFile(prPath, JSON.stringify({ prs: [] }), 'utf8');
  }
  return prPath;
}

// 【補足】JSON として壊れたサイドカーを書く（読み込み失敗 → partial の検証用）。
async function corruptSidecar(cwd: string, sessionId: string): Promise<void> {
  await fsp.mkdir(chatsDirFor(cwd), { recursive: true });
  await fsp.writeFile(sidecarPath(cwd, sessionId), '{not json', 'utf8');
}

// 【補足】ブリッジが返す生存セッションのサマリーを作る。`Partial<T>` は T の全プロパティを省略可能にした型。
function liveSummary(
  cwd: string,
  sessionId: string,
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd: cwd,
    createdAt: '2026-11-03T08:00:00.000Z',
    clientCount: 1,
    hasActivePrompt: false,
    ...overrides,
  };
}

// 【補足】テスト用の WorkspaceRuntime。既定は信頼済み（trusted）・非プライマリで、
// ブリッジの listWorkspaceSessions は liveSessions から生存セッションを返す。
function makeRuntime(
  cwd: string,
  overrides: Partial<{ trusted: boolean; primary: boolean }> = {},
): WorkspaceRuntime {
  return {
    workspaceId: cwd,
    workspaceCwd: cwd,
    sessionRuntimeBaseDir: runtimeDir,
    trusted: true,
    primary: false,
    bridge: {
      listWorkspaceSessions: (workspaceCwd: string) =>
        liveSessions.get(workspaceCwd) ?? [],
    },
    ...overrides,
  } as unknown as WorkspaceRuntime;
}

// 【補足】ワークスペースレジストリのエントリ（WorkspaceEntry）を作る。runtime を渡さなければ
// current（現在の世代のランタイム）を持たないエントリになり、「ランタイムが無い」ケースを再現できる。
// state で active 以外（draining / transitioning / blocked）も指定できる。
function makeEntry(
  runtime?: WorkspaceRuntime,
  state: WorkspaceEntryState = 'active',
): WorkspaceEntry {
  return {
    workspaceId: runtime?.workspaceCwd ?? 'ws-absent',
    workspaceCwd: runtime?.workspaceCwd ?? '/ws/absent',
    primary: runtime?.primary ?? false,
    removable: true,
    internal: false,
    registrationIds: [],
    lastGenerationId: 1,
    state,
    ...(runtime
      ? {
          current: {
            generationId: 1,
            policyRevision: 'rev-1',
            runtime,
            guard: createWorkspaceGenerationGuard(),
          },
        }
      : {}),
    configuredRevision: 'rev-1',
    appliedRevision: 'rev-1',
  };
}

// 【補足】Express アプリにルートを登録するハーネス。レジストリは listAllEntries() だけを持つスタブで、
// registryError を渡すとそこで例外を投げる。sendBridgeError はモック関数で、500 応答を返しつつ呼び出しを記録する。
function appHarness(opts: {
  entries: WorkspaceEntry[];
  registryError?: Error;
}) {
  const app = express();
  const sendBridgeError = vi.fn(
    (res: express.Response, err: unknown, meta: { route: string }) => {
      res.status(500).json({ error: String(err), route: meta.route });
    },
  );
  registerSessionPrBindingsRoutes(app, {
    workspaceRegistry: {
      listAllEntries: () => {
        if (opts.registryError) throw opts.registryError;
        return opts.entries;
      },
    } as never,
    sendBridgeError: sendBridgeError as never,
  });
  return { app, sendBridgeError };
}

interface BindingsBody {
  bindings: Array<{
    sessionId: string;
    workspaceCwd: string;
    sourceType?: string;
    updatedAt?: string;
    prs: Array<{ number: number; url: string; state?: string; role?: string }>;
  }>;
  partial: boolean;
}

// 【補足】エントリ群でアプリを作り GET /sessions/pr-bindings を呼んで 200 を確認し、本文を返す共通ヘルパー。
async function fetchBindings(entries: WorkspaceEntry[]): Promise<BindingsBody> {
  const { app } = appHarness({ entries });
  const res = await request(app).get('/sessions/pr-bindings');
  expect(res.status).toBe(200);
  return res.body as BindingsBody;
}

describe('GET /sessions/pr-bindings', () => {
  // 【補足】チャネル側パッケージ（channel-base）と core のバインディング役割（review/verify/fix 等）の
  // 一覧が一致していることを検証する（2 つの複製定義のずれ検知）。
  it('keeps the channel-side role vocabulary identical to core', () => {
    // The channel packages cannot depend on core; the two closed lists are
    // mirrors, and this pin is the drift guard between them. It lives here
    // (not in daemon-worker.test.ts) because this file imports the REAL
    // core — a mocked copy would pin nothing.
    //
    // 日本語
    // チャネル系パッケージは core に依存できないので、2 つの閉じた一覧は互いの複製であり、
    // このテストがその間のずれを防ぐ。daemon-worker.test.ts ではなくここに置くのは、
    // このファイルが本物の core を import しているから——モックされた複製では何も固定できない。
    expect([...PR_BINDING_ROLES]).toEqual([...CORE_PR_BINDING_ROLES]);
  });

  // 【補足】基本ケース: サイドカーのあるセッション A だけが行になり（サイドカーの無い B は含まれない）、
  // トランスクリプトの sourceType とファイル更新時刻（updatedAt）が付与され、PR には watching: false が付くことを検証する。
  it('projects bound sessions from their sidecars with persisted attribution', async () => {
    const cwd = await makeWorkspace();
    const mtime = new Date('2026-11-02T12:00:00.000Z');
    await seedTranscript(cwd, SESSION_A, { sourceType: 'web-shell', mtime });
    await seedBinding(cwd, SESSION_A, [101]);
    await seedTranscript(cwd, SESSION_B);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({
      bindings: [
        {
          sessionId: SESSION_A,
          workspaceCwd: cwd,
          sourceType: 'web-shell',
          updatedAt: mtime.toISOString(),
          prs: [
            {
              number: 101,
              url: 'https://github.com/acme/widgets/pull/101',
              state: 'open',
              watching: false,
            },
          ],
        },
      ],
      partial: false,
    });
  });

  // 【補足】120 セッション（一覧 API の 1 ページを超える数）でも、ページングせずディレクトリを直接スキャンするので
  // 全件返し、partial: false になることを検証する（partial は I/O 失敗のみを意味する）。
  it('answers complete for more sessions than one list page', async () => {
    const cwd = await makeWorkspace();
    const ids = Array.from(
      { length: 120 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    for (const [i, id] of ids.entries()) {
      await seedTranscript(cwd, id);
      await seedBinding(cwd, id, [i + 1]);
    }

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(new Set(body.bindings.map((b) => b.sessionId))).toEqual(
      new Set(ids),
    );
  });

  // 【補足】正しい形式の空サイドカー（バインド解除済み）は、sourceType や updatedAt を付けない
  // 「tombstone 行」（prs: []）として返すことを検証する。消費側が「解除された」と認識できるようにするため。
  it('emits an unattributed tombstone row for a well-formed empty sidecar', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { sourceType: 'web-shell' });
    await seedBinding(cwd, SESSION_A, []);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({
      bindings: [{ sessionId: SESSION_A, workspaceCwd: cwd, prs: [] }],
      partial: false,
    });
  });

  // 【補足】PR の role（review 等）は指定されている PR にだけ付き、無い PR には付かない（追加的なフィールド）ことを検証する。
  it('projects the binding role additively', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101], { role: 'review' });
    await seedBinding(cwd, SESSION_A, [102]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(body.bindings[0]!.prs).toEqual([
      {
        number: 101,
        url: 'https://github.com/acme/widgets/pull/101',
        state: 'open',
        role: 'review',
        watching: false,
      },
      {
        number: 102,
        url: 'https://github.com/acme/widgets/pull/102',
        state: 'open',
        watching: false,
      },
    ]);
  });

  // 【補足】壊れたサイドカーのセッションは「バインド無し」とせず行から外したうえで partial: true にし、
  // stderr に「1 of 2 sessions could not be read」・ワークスペース・セッション ID・原因を含む 1 行だけを出すことを検証する。
  it('flags an unreadable sidecar as partial instead of an unbind and names it once', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101]);
    await seedTranscript(cwd, SESSION_B);
    await corruptSidecar(cwd, SESSION_B);
    const lines = captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(true);
    expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_A]);
    const scanLines = lines.filter((line) => line.includes('PR bindings scan'));
    expect(scanLines).toHaveLength(1);
    expect(scanLines[0]).toContain('1 of 2 sessions could not be read');
    expect(scanLines[0]).toContain(cwd);
    expect(scanLines[0]).toContain(SESSION_B);
    expect(scanLines[0]).toContain('invalid JSON');
  });

  // 【補足】失敗したセッションが複数あっても、診断ログはワークスペースのスキャンごとに 1 行にまとめることを検証する（ログ氾濫防止）。
  it('writes one diagnostic line per workspace scan however many sessions fail', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await corruptSidecar(cwd, SESSION_A);
    await seedTranscript(cwd, SESSION_B);
    await corruptSidecar(cwd, SESSION_B);
    const lines = captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: true });
    const scanLines = lines.filter((line) => line.includes('PR bindings scan'));
    expect(scanLines).toHaveLength(1);
    expect(scanLines[0]).toContain('2 of 2 sessions could not be read');
  });

  // 【補足】サイドカーの読み込み自体が例外（EISDIR）を投げる場合も partial にし、そのセッションをログに出すことを検証する。
  it('flags a thrown per-session read as partial and names the session', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101]);
    // A directory where the sidecar should be makes the read throw (EISDIR).
    // サイドカーがあるべき場所にディレクトリを置くと、読み込みが例外（EISDIR）を投げる。
    await fsp.mkdir(sidecarPath(cwd, SESSION_B), { recursive: true });
    const lines = captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(true);
    expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_A]);
    const scanLines = lines.filter((line) => line.includes('PR bindings scan'));
    expect(scanLines).toHaveLength(1);
    expect(scanLines[0]).toContain(SESSION_B);
  });

  // 【補足】トランスクリプトが存在するのに読めない場合、帰属（別プロジェクトか、機械所有か）を判断できないので
  // 行を出さず partial にすることを検証する。
  it('flags a present but unreadable transcript as partial and omits the row', async () => {
    const cwd = await makeWorkspace();
    await seedBinding(cwd, SESSION_A, [101]);
    // A directory at the transcript path: stat succeeds, nothing can be read.
    // トランスクリプトのパスにディレクトリを置く: stat は成功するが、中身は何も読めない。
    await fsp.mkdir(transcriptPath(cwd, SESSION_A), { recursive: true });
    captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: true });
  });

  // 【補足】機械所有（sourceType: 'agent'）のセッションはそもそも対象外なので、そのサイドカーが壊れていても
  // partial にしないことを検証する（対象外の判定をサイドカー読み込みより先に行う）。
  it('does not let a machine-owned session with a corrupt sidecar make the answer partial', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { sourceType: 'agent' });
    await corruptSidecar(cwd, SESSION_A);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】PR の状態（merged / closed）を加工せずそのまま返すことを検証する。
  it('preserves merged and closed PR states verbatim', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [7], { state: 'merged' });
    await seedBinding(cwd, SESSION_A, [8], { state: 'closed' });

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.prs.map((pr) => [pr.number, pr.state])).toEqual([
      [7, 'merged'],
      [8, 'closed'],
    ]);
  });

  // 【補足】chats/archive 配下（アーカイブ済みセッション）は列挙しないことを検証する。
  it('does not enumerate the archive directory', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { archived: true });
    await seedBinding(cwd, SESSION_A, [101], { archived: true });

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】トランスクリプトはアーカイブ済みなのにサイドカーだけ通常ディレクトリに残っている場合、そのサイドカーは無視する。
  it('skips an active sidecar left behind by an archived session', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { archived: true });
    await seedBinding(cwd, SESSION_A, [101]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】トランスクリプトのレコードの cwd が別プロジェクトを指す場合（同じ保存ディレクトリを共有する別プロジェクトのファイル）は除外する。
  it('skips a sidecar whose transcript belongs to another project', async () => {
    const cwd = await makeWorkspace();
    const other = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { recordCwd: other });
    await seedBinding(cwd, SESSION_A, [101]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】トランスクリプトがまだディスクに書き出されていない新しいセッションでも、サイドカーがあれば行を出し、
  // sourceType と updatedAt は生存セッション（ブリッジ）のサマリーから補うことを検証する。
  it('lists a binding written before the first transcript flush, attributed from the live session', async () => {
    const cwd = await makeWorkspace();
    await seedBinding(cwd, SESSION_A, [101]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, { sourceType: 'web-shell' }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(body.bindings).toEqual([
      expect.objectContaining({
        sessionId: SESSION_A,
        sourceType: 'web-shell',
        updatedAt: '2026-11-03T08:00:00.000Z',
      }),
    ]);
  });

  // 【補足】トランスクリプトも生存セッションも無いサイドカーは、帰属情報（sourceType / updatedAt）なしで行を出すことを検証する。
  it('lists a dormant binding with no transcript and no live entry without attribution', async () => {
    const cwd = await makeWorkspace();
    await seedBinding(cwd, SESSION_A, [101]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(body.bindings).toEqual([
      { sessionId: SESSION_A, workspaceCwd: cwd, prs: [expect.any(Object)] },
    ]);
  });

  // 【補足】ブリッジのメモリ上にはあるがサイドカーにはまだ無いバインディング（サイドカー書き込み前、または書き込み失敗）も、
  // 生存セッションのサマリーから行を作って返すことを検証する。
  it('appends a binding the bridge holds but no sidecar has yet', async () => {
    const cwd = await makeWorkspace();
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        sourceType: 'web-shell',
        prs: [
          {
            number: 55,
            url: 'https://github.com/acme/widgets/pull/55',
            state: 'open',
          },
        ],
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({
      bindings: [
        {
          sessionId: SESSION_A,
          workspaceCwd: cwd,
          sourceType: 'web-shell',
          updatedAt: '2026-11-03T08:00:00.000Z',
          prs: [
            {
              number: 55,
              url: 'https://github.com/acme/widgets/pull/55',
              state: 'open',
              watching: false,
            },
          ],
        },
      ],
      partial: false,
    });
  });

  // 【補足】サイドカーが空（バインド解除を観測済み）なら、ブリッジに古い PR が残っていてもマージせず tombstone のままにする。
  it('keeps a listed tombstone row empty even when the bridge still holds bindings', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, []);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [{ number: 55, url: 'https://github.com/acme/widgets/pull/55' }],
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({
      bindings: [{ sessionId: SESSION_A, workspaceCwd: cwd, prs: [] }],
      partial: false,
    });
  });

  // 【補足】ブリッジにしか無いバインディングでも、機械所有（agent）のセッションのものは追加しない。
  it('does not append live-only bindings of machine-owned sessions', async () => {
    const cwd = await makeWorkspace();
    const prs = [
      { number: 55, url: 'https://github.com/acme/widgets/pull/55' },
    ];
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_B, { prs, sourceType: 'agent' }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】ブリッジのエントリに sourceType が無い場合は、永続化済みトランスクリプトの sourceType で機械所有かを判定する。
  it('decides live-only ownership from the persisted record when the bridge entry carries no source', async () => {
    const cwd = await makeWorkspace();
    // A restored agent task session: persisted sourceType 'agent', no
    // sourceType on its bridge entry, bindings only in bridge memory.
    // 復元されたエージェントタスクのセッション: 永続化された sourceType は 'agent'、
    // ブリッジのエントリには sourceType が無く、バインディングはブリッジのメモリ上にしか無い。
    await seedTranscript(cwd, SESSION_A, { sourceType: 'agent' });
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [{ number: 55, url: 'https://github.com/acme/widgets/pull/55' }],
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】マージの上限規則（セッション一覧と同じ、上限 10 件）: 永続側が 9 件で上限未満なら、ブリッジ側の 2 件を追加し、
  // 合計 11 件のうち新しいもの 10 件（最も古い #1 を落とす）に切り詰めることを検証する。
  it('caps the bridge merge like the session list: below the cap the newest live numbers win', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [
          { number: 101, url: 'https://github.com/acme/widgets/pull/101' },
          { number: 102, url: 'https://github.com/acme/widgets/pull/102' },
        ],
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    const numbers = body.bindings[0]?.prs.map((pr) => pr.number);
    expect(numbers).toHaveLength(10);
    expect(numbers).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 101, 102]);
  });

  // 【補足】永続側がすでに上限の 10 件なら、ブリッジ側の PR は追加しないことを検証する。
  it('caps the bridge merge like the session list: a full persisted list is not extended', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: Array.from({ length: 10 }, (_, i) => ({
          number: 100 + i,
          url: `https://github.com/acme/widgets/pull/${100 + i}`,
        })),
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.prs.map((pr) => pr.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  // 【補足】chats ディレクトリがまだ無い（セッション未作成の）ワークスペースは、エラーではなく「バインド無し」として完全な答えを返す。
  it('answers complete for a registered workspace whose chats directory does not exist yet', async () => {
    const cwd = await makeWorkspace();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】updatedAt はトランスクリプトの更新時刻と生存セッションの更新時刻のうち新しい方を採用することを検証する。
  it('takes the later of the persisted and live activity timestamps', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, {
      mtime: new Date('2026-11-02T12:00:00.000Z'),
    });
    await seedBinding(cwd, SESSION_A, [101]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-03T09:00:00.000Z',
        hasActivePrompt: true,
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.updatedAt).toBe('2026-11-03T09:00:00.000Z');
  });

  // 【補足】永続側の時刻の方が新しければそちらを採用する（上のテストの逆パターン）。
  it('keeps the persisted timestamp when it is newer than the live one', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, {
      mtime: new Date('2026-11-04T12:00:00.000Z'),
    });
    await seedBinding(cwd, SESSION_A, [101]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-03T09:00:00.000Z',
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.updatedAt).toBe('2026-11-04T12:00:00.000Z');
  });

  // 【補足】生存側の時刻が日付として解析できない場合は無視し、永続側の時刻を使う。
  it('ignores an unparseable live timestamp', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, {
      mtime: new Date('2026-11-02T12:00:00.000Z'),
    });
    await seedBinding(cwd, SESSION_A, [101]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        createdAt: 'not-a-date',
        updatedAt: 'zzzz',
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.updatedAt).toBe('2026-11-02T12:00:00.000Z');
  });

  // 【補足】永続側の情報が無く、生存側の updatedAt が解析不能な場合は、解析できる createdAt を使う。
  it('falls back to a parseable live createdAt when updatedAt is unparseable and nothing is persisted', async () => {
    const cwd = await makeWorkspace();
    await seedBinding(cwd, SESSION_A, [101]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        createdAt: '2026-11-03T12:00:00.000Z',
        updatedAt: 'zzzz',
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.updatedAt).toBe('2026-11-03T12:00:00.000Z');
  });

  // 【補足】永続化済みセッションでは、ブリッジの復元時に付く新しい createdAt を「活動」と見なさず、
  // トランスクリプトの時刻を維持することを検証する（復元しただけで最近使ったように見えないようにする）。
  it('does not count a restore as activity for a persisted session', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, {
      mtime: new Date('2026-11-01T12:00:00.000Z'),
    });
    await seedBinding(cwd, SESSION_A, [101]);
    // The bridge stamps a fresh createdAt when it restores a session and
    // leaves updatedAt absent until a turn completes.
    // ブリッジはセッションを復元すると新しい createdAt を付け、ターンが完了するまで updatedAt は付けない。
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, { createdAt: '2026-11-03T12:00:00.000Z' }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.updatedAt).toBe('2026-11-01T12:00:00.000Z');
  });

  // 【補足】カタログ非表示の機械所有セッション（agent）は除外し、channel 由来のセッションは含めることを検証する。
  it('excludes machine-owned hidden-catalog sessions', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { sourceType: 'agent' });
    await seedBinding(cwd, SESSION_A, [101]);
    await seedTranscript(cwd, SESSION_B, { sourceType: 'channel' });
    await seedBinding(cwd, SESSION_B, [102]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(body.bindings.map((b) => [b.sessionId, b.sourceType])).toEqual([
      [SESSION_B, 'channel'],
    ]);
  });

  // 【補足】信頼されていない非プライマリワークスペースは（partial にもせず）黙って対象外にし、
  // プライマリは信頼されていなくてもスキャンすることを検証する（バインディングルートの信頼モデル）。
  it('skips untrusted non-primary workspaces and scans an untrusted primary completely', async () => {
    const untrusted = await makeWorkspace();
    await seedTranscript(untrusted, SESSION_A);
    await seedBinding(untrusted, SESSION_A, [101]);
    const primary = await makeWorkspace();
    await seedTranscript(primary, SESSION_B);
    await seedBinding(primary, SESSION_B, [102]);

    const body = await fetchBindings([
      makeEntry(makeRuntime(untrusted, { trusted: false })),
      makeEntry(makeRuntime(primary, { trusted: false, primary: true })),
    ]);

    expect(body.partial).toBe(false);
    expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_B]);
  });

  // 【補足】エントリの状態が active 以外（ドレイン中・差し替え中・ブロック）でも、ランタイムが残っていればスキャンする。
  it.each(['draining', 'transitioning', 'blocked'] as const)(
    'scans a %s workspace that still has a runtime',
    async (state) => {
      const cwd = await makeWorkspace();
      await seedTranscript(cwd, SESSION_A);
      await seedBinding(cwd, SESSION_A, [101]);

      const body = await fetchBindings([makeEntry(makeRuntime(cwd), state)]);

      expect(body.partial).toBe(false);
      expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_A]);
    },
  );

  // 【補足】ランタイムを持たないエントリがあれば partial にし、他のワークスペースの結果は返したうえで、
  // 「workspace ... has no runtime (state ...)」を stderr に出すことを検証する。
  it('flags partial when an entry has no current runtime', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101]);

    const lines = captureStderr();

    const body = await fetchBindings([
      makeEntry(undefined, 'transitioning'),
      makeEntry(makeRuntime(cwd)),
    ]);

    expect(body.partial).toBe(true);
    expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_A]);
    expect(lines).toContainEqual(
      expect.stringContaining(
        'workspace /ws/absent has no runtime (state transitioning)',
      ),
    );
  });

  // 【補足】複数ワークスペースのバインディングを 1 つの応答に集約することを検証する。
  it('aggregates bindings across workspaces', async () => {
    const a = await makeWorkspace();
    await seedTranscript(a, SESSION_A);
    await seedBinding(a, SESSION_A, [1]);
    const b = await makeWorkspace();
    await seedTranscript(b, SESSION_B);
    await seedBinding(b, SESSION_B, [2]);
    await seedTranscript(b, SESSION_C);
    await seedBinding(b, SESSION_C, [3]);

    const body = await fetchBindings([
      makeEntry(makeRuntime(a)),
      makeEntry(makeRuntime(b)),
    ]);

    expect(body.partial).toBe(false);
    // Directory listing order is filesystem-specific; compare as a set.
    // ディレクトリ一覧の順序はファイルシステム依存なので、集合として比較する。
    expect(
      new Set(
        body.bindings.map(
          (binding) => `${binding.workspaceCwd}|${binding.sessionId}`,
        ),
      ),
    ).toEqual(
      new Set([`${a}|${SESSION_A}`, `${b}|${SESSION_B}`, `${b}|${SESSION_C}`]),
    );
  });

  // 【補足】chats ディレクトリを一覧できない（同名のファイルがある）ワークスペースがあっても、他のワークスペースの結果は返し、
  // partial にして失敗したワークスペースを stderr に出すことを検証する。
  it('keeps other workspaces and names the failing one when a chats dir cannot be listed', async () => {
    const broken = await makeWorkspace();
    await fsp.mkdir(path.dirname(chatsDirFor(broken)), { recursive: true });
    await fsp.writeFile(chatsDirFor(broken), 'not a directory', 'utf8');
    const healthy = await makeWorkspace();
    await seedTranscript(healthy, SESSION_A);
    await seedBinding(healthy, SESSION_A, [101]);
    const lines = captureStderr();

    const body = await fetchBindings([
      makeEntry(makeRuntime(broken)),
      makeEntry(makeRuntime(healthy)),
    ]);

    expect(body.partial).toBe(true);
    expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_A]);
    expect(lines).toContainEqual(
      expect.stringContaining(
        `PR bindings scan failed for workspace ${broken}`,
      ),
    );
  });

  // 【補足】サイドカーが 1 つも無いワークスペースは「確定的にバインド無し」として partial にしない。
  it('treats a workspace without any sidecar as an authoritative absence', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】ブリッジの生存セッション一覧の取得が失敗した場合、サイドカー由来の行は返しつつ、
  // ブリッジにしか無いバインディングが欠けている可能性があるので partial にすることを検証する。
  it('flags partial and keeps sidecar rows when the live session list cannot be read', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101]);
    const runtime = makeRuntime(cwd);
    (
      runtime.bridge as unknown as { listWorkspaceSessions: () => never }
    ).listWorkspaceSessions = () => {
      throw new Error('EACCES: bridge unavailable');
    };
    const lines = captureStderr();

    const body = await fetchBindings([makeEntry(runtime)]);

    expect(body.partial).toBe(true);
    expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_A]);
    expect(lines).toContainEqual(
      expect.stringContaining('live session list unavailable'),
    );
  });

  // 【補足】サイドカーにある行（#101）に、ブリッジにしか無い PR 番号（#56）を追加し、重複（#101）は追加しないことを検証する。
  it('merges bridge-held PR numbers into a listed non-empty row', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [
          { number: 101, url: 'https://github.com/acme/widgets/pull/101' },
          { number: 56, url: 'https://github.com/acme/widgets/pull/56' },
        ],
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(body.bindings).toHaveLength(1);
    expect(body.bindings[0]?.prs.map((pr) => pr.number)).toEqual([101, 56]);
  });

  // 【補足】機械所有やアーカイブ済みセッションの空サイドカーは tombstone 行としても出さない。
  it('does not list an empty sidecar of a machine-owned or archived session as a tombstone', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { sourceType: 'agent' });
    await seedBinding(cwd, SESSION_A, []);
    await seedTranscript(cwd, SESSION_B, { archived: true });
    await seedBinding(cwd, SESSION_B, []);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】時刻は文字列の辞書順ではなく実際の時刻で比較することを検証する。
  // '2026-11-02T09:00:00+08:00' は文字列としては '...05:00:00.000Z' より後ろだが、UTC では 01:00 で早い。
  it('compares timestamps chronologically, not lexicographically', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, {
      mtime: new Date('2026-11-02T05:00:00.000Z'),
    });
    await seedBinding(cwd, SESSION_A, [101]);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        createdAt: '2026-11-01T00:00:00.000Z',
        // 01:00Z, earlier than the persisted mtime despite sorting after it.
        // UTC では 01:00。文字列としては後ろに並ぶが、永続側の mtime より早い。
        updatedAt: '2026-11-02T09:00:00+08:00',
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.updatedAt).toBe('2026-11-02T05:00:00.000Z');
  });

  // 【補足】空でないのに 1 件もレコードを取り出せないトランスクリプト（JSONL でない内容）は読めないものとして扱い partial にする。
  it('treats a non-empty transcript that yields no records as unreadable', async () => {
    const cwd = await makeWorkspace();
    await seedBinding(cwd, SESSION_A, [101]);
    await fsp.writeFile(transcriptPath(cwd, SESSION_A), 'not jsonl\n', 'utf8');
    captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: true });
  });

  // 【補足】セッションの保存先は環境変数の既定値ではなく、渡されたランタイムの sessionRuntimeBaseDir から決めることを検証する。
  // 別の基点ディレクトリにだけファイルを置き、それが見つかることで確認する。
  it('resolves session storage from the runtime it was handed, not the ambient base', async () => {
    const cwd = await makeWorkspace();
    const otherBase = await fsp.mkdtemp(path.join(runtimeDir, 'other-base-'));
    const chats = path.join(
      new Storage(cwd, otherBase).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chats, { recursive: true });
    await fsp.writeFile(
      path.join(chats, `${SESSION_A}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_A}-user-1`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-11-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd,
      })}\n`,
      'utf8',
    );
    await upsertSessionPr(path.join(chats, `${SESSION_A}.pr.json`), {
      number: 101,
      url: 'https://github.com/acme/widgets/pull/101',
      state: 'open',
    });
    const runtime = {
      ...makeRuntime(cwd),
      sessionRuntimeBaseDir: otherBase,
    } as WorkspaceRuntime;

    const body = await fetchBindings([makeEntry(runtime)]);

    expect(body.partial).toBe(false);
    expect(body.bindings.map((b) => b.sessionId)).toEqual([SESSION_A]);
  });

  // 【補足】一覧取得後・読み込み前にサイドカーが消えた場合（ENOENT）は、失敗ではなく「無い」として黙ってスキップすることを検証する。
  it('skips a sidecar that vanishes between the listing and the read', async () => {
    const cwd = await makeWorkspace();
    await fsp.mkdir(chatsDirFor(cwd), { recursive: true });
    // A dangling symlink lists under the sidecar name but reads as ENOENT.
    // リンク切れのシンボリックリンクは、サイドカー名で一覧に出るが読むと ENOENT になる。
    await fsp.symlink(
      path.join(chatsDirFor(cwd), 'missing-target.pr.json'),
      sidecarPath(cwd, SESSION_A),
    );

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】サイドカーが読めないセッションは、ブリッジ側のバインディングがあっても行として出さないことを検証する。
  it('does not re-list a session with an unreadable sidecar from the bridge subset', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await corruptSidecar(cwd, SESSION_A);
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [{ number: 102, url: 'https://github.com/acme/widgets/pull/102' }],
      }),
    ]);
    captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    // The session's persisted bindings are unknown: listing its live subset
    // would make it look enumerated and cost it the bindings the adapter
    // retains across partial answers.
    //
    // 日本語
    // そのセッションの永続化されたバインディングは不明である: 生存側の一部だけを行として出すと、
    // 列挙済みに見えてしまい、アダプターが partial な応答をまたいで保持しているバインディングを失わせてしまう。
    expect(body).toEqual({ bindings: [], partial: true });
  });

  // 【補足】サイドカーが無くブリッジにしか無いセッションでも、トランスクリプトが読めなければ失敗として数え、
  // 診断ログの分母（「1 of 1 sessions」）に含めることを検証する。
  it('counts a live-only session in the diagnostic denominator when its transcript is unreadable', async () => {
    const cwd = await makeWorkspace();
    await fsp.mkdir(transcriptPath(cwd, SESSION_A), { recursive: true });
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [{ number: 55, url: 'https://github.com/acme/widgets/pull/55' }],
      }),
    ]);
    const lines = captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: true });
    expect(lines).toContainEqual(
      expect.stringContaining('1 of 1 sessions could not be read'),
    );
  });

  // 【補足】生存側の sourceType で機械所有と分かるセッションは、トランスクリプトを読む前に除外するので partial にならない。
  it('skips a machine-owned live session before its unreadable transcript can degrade the answer', async () => {
    const cwd = await makeWorkspace();
    await seedBinding(cwd, SESSION_A, [101]);
    await fsp.mkdir(transcriptPath(cwd, SESSION_A), { recursive: true });
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, { sourceType: 'agent' }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】トランスクリプトで機械所有と分かるセッションは、サイドカーを読む前に除外するので partial にならない。
  it('skips a machine-owned session before its unreadable sidecar can degrade the answer', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A, { sourceType: 'agent' });
    await fsp.mkdir(sidecarPath(cwd, SESSION_A), { recursive: true });

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body).toEqual({ bindings: [], partial: false });
  });

  // 【補足】同じ番号の PR が別リポジトリに付け替えられた（サイドカー上で置き換えられた）場合、ブリッジに残る古いエントリを
  // 復活させないことを検証する（マージは PR 番号だけをキーにする）。
  it('does not resurrect a PR replaced by a same-number rebind', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    // The production writer replaces #5 when it is re-bound to another
    // repository; the bridge still holds the replaced entry.
    // 本番の書き込み処理は #5 が別のリポジトリに付け替えられると置き換える。ブリッジは置き換えられた古いエントリをまだ保持している。
    const prPath = await seedBinding(cwd, SESSION_A, [5]);
    await upsertSessionPr(prPath, {
      number: 5,
      url: 'https://github.com/acme/gadgets/pull/5',
      state: 'open',
    });
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [
          { number: 5, url: 'https://github.com/acme/widgets/pull/5' },
          { number: 5, url: 'https://github.com/acme/gadgets/pull/5' },
        ],
      }),
    ]);

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.prs.map((pr) => pr.url)).toEqual([
      'https://github.com/acme/gadgets/pull/5',
    ]);
  });

  // 【補足】レジストリ自体が例外を投げた場合、共通のエラー応答関数 sendBridgeError にルート名付きで委譲することを検証する。
  it('routes registry failures through sendBridgeError', async () => {
    const { app, sendBridgeError } = appHarness({
      entries: [],
      registryError: new Error('registry down'),
    });

    const res = await request(app).get('/sessions/pr-bindings');

    expect(res.status).toBe(500);
    expect(sendBridgeError).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Error),
      { route: 'GET /sessions/pr-bindings' },
    );
  });

  // 【補足】watching はセッション × PR 単位で付与することを検証する。同じ PR #101 でも、監視しているセッション A では true、
  // 監視していないセッション B では false になる。
  it('annotates each entry from the session watch set, per PR', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101, 102], { role: 'verify' });
    await seedTranscript(cwd, SESSION_B);
    await seedBinding(cwd, SESSION_B, [101], { role: 'verify' });
    watchMocks.collectActivePrWatches.mockResolvedValue(
      new Map([[SESSION_A, new Set(['github.com/acme/widgets#101'])]]),
    );

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    const bySession = new Map(
      body.bindings.map((b) => [b.sessionId, b.prs] as const),
    );
    expect(bySession.get(SESSION_A)).toEqual([
      expect.objectContaining({ number: 101, watching: true }),
      expect.objectContaining({ number: 102, watching: false }),
    ]);
    expect(bySession.get(SESSION_B)).toEqual([
      expect.objectContaining({ number: 101, watching: false }),
    ]);
  });

  // 【補足】ブリッジ由来でマージした行にも、同じ監視集合から watching を付与することを検証する。
  it('annotates live-merge rows from the same watch set', async () => {
    const cwd = await makeWorkspace();
    liveSessions.set(cwd, [
      liveSummary(cwd, SESSION_A, {
        prs: [
          {
            number: 55,
            url: 'https://github.com/acme/widgets/pull/55',
            state: 'open',
          },
        ],
      }),
    ]);
    watchMocks.collectActivePrWatches.mockResolvedValue(
      new Map([[SESSION_A, new Set(['github.com/acme/widgets#55'])]]),
    );

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.bindings[0]?.prs).toEqual([
      expect.objectContaining({ number: 55, watching: true }),
    ]);
  });

  // 【補足】監視検出が undefined（不明）を返した場合、watching フィールド自体を付けず（不明を表す）、
  // バインディングの答え自体は partial にしないことを検証する。stderr には 'watch detection unavailable' を出す。
  it('leaves watching absent and the snapshot complete when detection fails', async () => {
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    await seedBinding(cwd, SESSION_A, [101], { role: 'verify' });
    watchMocks.collectActivePrWatches.mockResolvedValue(undefined);
    const lines = captureStderr();

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(body.bindings[0]?.prs[0]).not.toHaveProperty('watching');
    expect(lines).toContainEqual(
      expect.stringContaining('watch detection unavailable'),
    );
  });

  // 【補足】owner/repo を含まない URL では監視キーを作れないので、監視が存在しても watching を付けない（不明扱い）ことを検証する。
  it('leaves watching absent for an unparseable binding URL, even with an active watch', async () => {
    // The key lookup cannot place a URL without owner/repo segments (the
    // sidecar shape check only requires http(s)): stamping watching:false
    // would ban a session that may hold a live watch. Absent = unknown.
    //
    // 日本語
    // owner/repo のセグメントを持たない URL はキー検索で位置付けられない（サイドカーの形式チェックは
    // http(s) であることしか要求しない）: watching:false を付けると、有効な監視を持っているかもしれない
    // セッションを締め出してしまう。フィールドが無い = 不明。
    const cwd = await makeWorkspace();
    await seedTranscript(cwd, SESSION_A);
    const prPath = await seedBinding(cwd, SESSION_A, []);
    await upsertSessionPr(prPath, {
      number: 101,
      url: 'https://github.com',
      state: 'open',
      role: 'verify',
    });
    watchMocks.collectActivePrWatches.mockResolvedValue(
      new Map([[SESSION_A, new Set(['github.com/acme/widgets#101'])]]),
    );

    const body = await fetchBindings([makeEntry(makeRuntime(cwd))]);

    expect(body.partial).toBe(false);
    expect(body.bindings[0]?.prs[0]).not.toHaveProperty('watching');
  });
});
