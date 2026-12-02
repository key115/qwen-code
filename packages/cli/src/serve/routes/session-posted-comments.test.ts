/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/serve/routes/session-posted-comments.ts の
// registerSessionPostedCommentsRoutes() が登録する `GET /sessions/:id/posted-comments` の単体テスト。
// express アプリにルートだけを登録し、supertest で実 HTTP リクエストを投げて応答を検証する。
// 検証の柱は次の 3 点:
//   1. 入力検証（不正なセッション ID は 400）
//   2. フェイルオープン（ワークスペース不明・未信頼・別プロジェクトなら読み込まずに空集合を返す）
//   3. 投稿コメント ID の抽出（本体トランスクリプトとサブエージェントのトランスクリプトの両方）
// ワークスペースのセッションサービスと core の Storage / getSubagentSessionDir はモックし、
// トランスクリプト（JSONL）だけは一時ディレクトリに実ファイルとして書いて読ませる。
// 利用側: packages/cli/src/commands/channel/daemon-worker.ts の PR コメント監視（エコー防止）。
import express from 'express';
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getSubagentSessionDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { SendBridgeError } from '../server/error-response.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { registerSessionPostedCommentsRoutes } from './session-posted-comments.js';

// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ、対象モジュールの import より先に適用される。
// - workspace-runtime-storage: セッションサービス生成をテストごとに差し替え可能にし、
//   runWithWorkspaceRuntimeStorage はストレージ切り替えをせずコールバックをそのまま実行する。
// - Storage: getProjectDir() が一時ディレクトリを返すよう beforeEach で実装を与える。
// - getSubagentSessionDir: サブエージェントのトランスクリプト置き場をテストごとに指定する。
vi.mock('../workspace-runtime-storage.js', () => ({
  createWorkspaceRuntimeSessionService: vi.fn(),
  runWithWorkspaceRuntimeStorage: vi.fn(
    (_runtime: unknown, fn: () => unknown) => fn(),
  ),
}));
vi.mock('@qwen-code/qwen-code-core/config/storage.js', () => ({
  Storage: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/agents/agent-transcript.js', () => ({
  getSubagentSessionDir: vi.fn(),
}));

const mockSessionService = vi.mocked(createWorkspaceRuntimeSessionService);
const mockStorage = vi.mocked(Storage);
const mockSubagentDir = vi.mocked(getSubagentSessionDir);

// 【補足】isValidSessionId() を通る UUID 形式のセッション ID。
const SESSION_ID = '7bddc58f-df4d-4546-a92b-afa88527483e';

// 【補足】トランスクリプト JSONL の 1 行分を作るヘルパー。`gh pr comment` を
// run_shell_command で実行し、標準出力に作成されたコメント URL
// （`...#issuecomment-<id>`）が出た、というツール結果エントリを模している。
// 抽出ロジック（posted-comment-attribution.ts）はこの URL から `ic:<id>` を導出する。
function shellCreationEntry(commentId: number): string {
  return JSON.stringify({
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'run_shell_command',
            response: {
              output: `Command: gh pr comment 1 --body a\nDirectory: (root)\nOutput (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-${commentId}\nExecution Error: (none)\nExit Code: 0\n`,
            },
          },
        },
      ],
    },
  });
}

// 【補足】テスト用 express アプリを組み立てるヘルパー。
// runtime を渡すとワークスペースレジストリがそのランタイムを返し、undefined なら
// 「未知のワークスペース」を表す。sendBridgeError は 500 で例外文字列を返す簡易実装。
// `as unknown as 型` は TypeScript の二段キャストで、構造が合わないモックを強制的に
// 目的の型として扱う（Java のダウンキャストと違い実行時チェックは行われない）。
function appWithRuntime(runtime: unknown): express.Express {
  const app = express();
  const registry = {
    getEntryByWorkspaceCwd: vi.fn(() =>
      runtime ? { current: { runtime } } : undefined,
    ),
  };
  registerSessionPostedCommentsRoutes(app, {
    workspaceRegistry: registry as unknown as WorkspaceRegistry,
    sendBridgeError: ((
      res: { status: (n: number) => { json: (b: unknown) => void } },
      err: unknown,
    ) => {
      res.status(500).json({ error: String(err) });
    }) as unknown as SendBridgeError,
  });
  return app;
}

describe('GET /sessions/:id/posted-comments', () => {
  let dir: string;

  // 【補足】テストごとに一時ディレクトリを作り、モックをリセットしてから
  // Storage.getProjectDir() がその一時ディレクトリを返すよう設定する。
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'posted-comments-route-'));
    mockSessionService.mockReset();
    mockStorage.mockReset();
    mockSubagentDir.mockReset();
    mockStorage.mockImplementation(
      () => ({ getProjectDir: () => dir }) as never,
    );
    // Default: a subagent directory that does not exist (no delegated posts).
    // 既定値: 存在しないサブエージェントディレクトリ（委譲された投稿なし）。
    mockSubagentDir.mockReturnValue(join(dir, 'subagents', SESSION_ID));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】UUID でない ID は 400 invalid_session_id で拒否され、セッションサービスに
  // 到達しないこと（パストラバーサル対策の入力検証）を確認する。
  it('rejects an invalid session id', async () => {
    const app = appWithRuntime({ trusted: true, primary: false });
    const res = await request(app).get('/sessions/not-a-uuid/posted-comments');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_session_id');
    expect(mockSessionService).not.toHaveBeenCalled();
  });

  // 【補足】workspaceCwd クエリが無い場合はランタイムを解決できないので、
  // フェイルオープンで空集合 `{ ids: [] }` を 200 で返すことを確認する。
  it('answers empty when no workspace cwd is given', async () => {
    const app = appWithRuntime({ trusted: true, primary: false });
    const res = await request(app).get(
      `/sessions/${SESSION_ID}/posted-comments`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: [] });
    expect(mockSessionService).not.toHaveBeenCalled();
  });

  // 【補足】未信頼かつ非プライマリのワークスペースでは、トランスクリプトを読まずに空集合を返すこと。
  it('answers empty for an untrusted workspace without reading its transcript', async () => {
    const app = appWithRuntime({ trusted: false, primary: false });
    const res = await request(app)
      .get(`/sessions/${SESSION_ID}/posted-comments`)
      .query({ workspaceCwd: '/ws/untrusted' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: [] });
    // The trust gate must short-circuit before the session service is touched.
    // 信頼チェックは、セッションサービスに触れる前に処理を打ち切らなければならない。
    expect(mockSessionService).not.toHaveBeenCalled();
  });

  // 【補足】レジストリに登録されていないワークスペースでも空集合を返すこと（フェイルオープン）。
  it('answers empty for an unknown workspace', async () => {
    const app = appWithRuntime(undefined);
    const res = await request(app)
      .get(`/sessions/${SESSION_ID}/posted-comments`)
      .query({ workspaceCwd: '/ws/unknown' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: [] });
    expect(mockSessionService).not.toHaveBeenCalled();
  });

  // 【補足】正常系: 信頼済みワークスペースで、同一プロジェクトのセッションのトランスクリプトに
  // コメント作成結果があれば、その ID が `ic:42` の正規形で返ることを確認する。
  it('returns the posted ids for a trusted workspace', async () => {
    const transcript = join(dir, `${SESSION_ID}.jsonl`);
    writeFileSync(transcript, shellCreationEntry(42) + '\n');
    mockSessionService.mockReturnValue({
      sessionPrSidecarBelongsToCurrentProject: async () => true,
      getSessionTranscriptPath: () => transcript,
    } as never);
    const app = appWithRuntime({ trusted: true, primary: false });
    const res = await request(app)
      .get(`/sessions/${SESSION_ID}/posted-comments`)
      .query({ workspaceCwd: '/ws/trusted' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: ['ic:42'] });
  });

  it('attributes a comment posted only in a subagent transcript', async () => {
    // A delegated post is still the session's own comment; reading only the
    // session transcript would echo it back. The subagent transcript carries
    // the creation result.
    //
    // 日本語
    // 委譲された投稿もセッション自身のコメントである。セッション本体のトランスクリプトだけを
    // 読むと、そのコメントがセッションへエコーされてしまう。作成結果はサブエージェントの
    // トランスクリプトに記録されている。
    // 【補足】本体トランスクリプトは空、subagents/<sessionId>/agent-a1.jsonl にだけ作成結果を置き、
    // それでも `ic:777` が返ることでサブエージェント走査が機能していることを示す。
    const transcript = join(dir, `${SESSION_ID}.jsonl`);
    writeFileSync(transcript, '');
    const subagentDir = join(dir, 'subagents', SESSION_ID);
    mkdirSync(subagentDir, { recursive: true });
    writeFileSync(
      join(subagentDir, 'agent-a1.jsonl'),
      shellCreationEntry(777) + '\n',
    );
    mockSubagentDir.mockReturnValue(subagentDir);
    mockSessionService.mockReturnValue({
      sessionPrSidecarBelongsToCurrentProject: async () => true,
      getSessionTranscriptPath: () => transcript,
    } as never);
    const app = appWithRuntime({ trusted: true, primary: false });
    const res = await request(app)
      .get(`/sessions/${SESSION_ID}/posted-comments`)
      .query({ workspaceCwd: '/ws/trusted' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: ['ic:777'] });
  });

  it('answers empty for a session belonging to a different project', async () => {
    // Seed a real creation at the transcript path so the gate is load-bearing:
    // without the gate the route would read these ids and return them. An empty
    // path would answer [] with or without the gate (vacuous fixture).
    //
    // 日本語
    // トランスクリプトのパスに実際の作成結果を置き、ゲートが結果を左右するようにする。
    // ゲートが無ければルートはこの ID を読んで返してしまう。空のファイルだと、ゲートの
    // 有無に関係なく [] になり、テストとして意味をなさない（空虚なフィクスチャ）。
    // 【補足】sessionPrSidecarBelongsToCurrentProject が false ＝ 別プロジェクトのセッション。
    // サニタイズ後の cwd が衝突した他プロジェクトのトランスクリプトを読ませない防御を検証している。
    writeFileSync(
      join(dir, `${SESSION_ID}.jsonl`),
      shellCreationEntry(42) + '\n',
    );
    mockSessionService.mockReturnValue({
      sessionPrSidecarBelongsToCurrentProject: async () => false,
      getSessionTranscriptPath: () => join(dir, `${SESSION_ID}.jsonl`),
    } as never);
    const app = appWithRuntime({ trusted: true, primary: false });
    const res = await request(app)
      .get(`/sessions/${SESSION_ID}/posted-comments`)
      .query({ workspaceCwd: '/ws/trusted' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: [] });
  });
});
