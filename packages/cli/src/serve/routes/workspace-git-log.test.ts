/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchGitLog, fetchGitCommitDetail } from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceGitLogRoutes,
  registerWorkspaceQualifiedGitLogRoutes,
} from './workspace-git-log.js';

// 【補足】このファイルの役割: ./workspace-git-log.ts のコミット履歴ルートのテスト。
// - `GET /workspace/git/log`（一覧。クエリ limit / skip / range / exclude）
// - `GET /workspace/git/log/commit?sha=`（コミット詳細）
// - ワークスペース指定版 `/workspaces/:workspace/git/log...` の trust guard とランタイム選択
// 実際の git は実行せず、core の fetchGitLog / fetchGitCommitDetail をモックし、
// 「クエリ文字列が正しく解析・クランプされて core に渡るか」「不正入力を 400 で弾くか」
// 「結果が JSON に正しく整形されるか」を検証する。

// 【補足】@qwen-code/qwen-code-core を部分モック: 本物を展開した上で 2 関数だけ vi.fn() にする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  fetchGitLog: vi.fn(),
  fetchGitCommitDetail: vi.fn(),
}));

const fetchGitLogMock = vi.mocked(fetchGitLog);
const fetchGitCommitDetailMock = vi.mocked(fetchGitCommitDetail);

// 【補足】テスト用の最小限の WorkspaceRuntime（'primary' という ID をプライマリとみなす）。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as WorkspaceRuntime;
}

function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

// 【補足】モックが返すコミット 1 件分のサンプル。authorDate / commitDate は UNIX 秒、
// refs は `git log --decorate` 形式の参照名、parents は親コミットの SHA 配列。
// `1_700_000_000` の `_` は数値リテラルの桁区切り（Java と同じ）。
const ENTRY = {
  sha: 'abcdef1234567890abcdef1234567890abcdef12',
  shortSha: 'abcdef1',
  authorName: 'Test',
  authorEmail: 't@example.com',
  authorDate: 1_700_000_000,
  subject: 'do a thing',
  refs: 'HEAD -> main',
  parents: ['0000000000000000000000000000000000000000'],
  commitDate: 1_700_000_000,
};

describe('workspace Git log routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】一覧の正常系: core の結果が v: 1 付きの JSON で返り、hasMore（続きがあるか）も伝わる。
  it('returns the commit list for the bound workspace', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [ENTRY], hasMore: true });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/log');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      hasMore: true,
      entries: [
        {
          sha: ENTRY.sha,
          shortSha: 'abcdef1',
          subject: 'do a thing',
          refs: 'HEAD -> main',
          parents: ENTRY.parents,
        },
      ],
    });
  });

  // 【補足】Git リポジトリでない（core が null を返す）場合はエラーにせず 200 + available: false。
  it('reports available=false when the workspace is not a git repo', async () => {
    fetchGitLogMock.mockResolvedValue(null);
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/log');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      available: false,
      entries: [],
      hasMore: false,
    });
  });

  // 【補足】core が例外を投げた場合は sendBridgeError 経由で 500 の構造化エラー（{ error: ... }）になる。
  it('returns a structured error when fetching the log throws', async () => {
    fetchGitLogMock.mockRejectedValue(new Error('boom'));
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/log');

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ error: 'boom' });
  });

  // 【補足】ここから limit のクランプ（範囲内への丸め込み）の検証。過大な limit はエラーに
  // せず上限 MAX_LOG_LIMIT（200）に丸め、skip はそのまま渡す。
  it('clamps limit to MAX_LOG_LIMIT and passes skip through', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    await request(app).get('/workspace/git/log?limit=9999&skip=30');

    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 200,
      skip: 30,
      all: false,
    });
  });

  // 【補足】数値でない limit は既定値 DEFAULT_LOG_LIMIT（50）にフォールバックする。
  it('falls back to the default limit for a non-numeric limit', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    await request(app).get('/workspace/git/log?limit=abc');

    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 50,
      skip: 0,
      all: false,
    });
  });

  // 【補足】limit=0 は下限の 1 に丸める（0 件取得という無意味な git 実行を避ける）。
  it('clamps a zero limit to one', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    await request(app).get('/workspace/git/log?limit=0');

    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 1,
      skip: 0,
      all: false,
    });
  });

  // 【補足】range（`main..HEAD` = main に無く HEAD にあるコミット）はそのまま core に渡す。
  // 不正な range の検証は core 側の責務。
  it('passes the range query parameter through to fetchGitLog', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    await request(app).get('/workspace/git/log?range=main..HEAD');

    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 50,
      skip: 0,
      range: 'main..HEAD',
      all: false,
    });
  });

  // 【補足】exclude はカンマ区切りの ref 一覧で、配列 excludeRefs に変換して渡す
  // （core 側で `git log ... --not <refs>` として、これらから到達できるコミットを除外する）。
  it('passes the exclude query parameter through as excludeRefs', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    await request(app).get(
      '/workspace/git/log?range=main..HEAD&exclude=abc123,def456',
    );

    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 50,
      skip: 0,
      range: 'main..HEAD',
      all: false,
      excludeRefs: ['abc123', 'def456'],
    });
  });

  // 【補足】各要素の前後空白（%20 は URL エンコードされた空白）を除去し、空要素を捨てる。
  it('trims and drops blank entries in the exclude parameter', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    await request(app).get('/workspace/git/log?exclude=%20abc123%20,,def456,');

    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 50,
      skip: 0,
      all: false,
      excludeRefs: ['abc123', 'def456'],
    });
  });

  // 【補足】ここから exclude の不正入力。exclude が複数回指定されると Express は配列として解析する。
  // 黙って無視すると除外なしの（意図より多い）結果を返してしまうため、400 で明示的に拒否する。
  it('rejects a repeated exclude key with 400 instead of dropping the exclusion', async () => {
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/log?exclude=abc123&exclude=def456',
    );

    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitLogMock).not.toHaveBeenCalled();
  });

  // 【補足】`exclude=`（空値）も、除外なしで実行せず 400 にする。
  it('rejects an empty exclude value with 400 instead of running unfiltered', async () => {
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/log?exclude=');

    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitLogMock).not.toHaveBeenCalled();
  });

  // 【補足】区切り文字だけ（空要素を除くと 0 件）の場合も 400。
  it('rejects a separator-only exclude value with 400', async () => {
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/log?exclude=,,,');

    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitLogMock).not.toHaveBeenCalled();
  });

  // 【補足】ref が上限 MAX_EXCLUDE_REFS（256）を超える 257 件なら 400。git の引数（argv）が
  // 無制限に増えるのを防ぐための上限。
  it('rejects an over-long exclude ref list with 400', async () => {
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const refs = Array.from({ length: 257 }, (_, i) => `ref${i}`).join(',');
    const response = await request(app).get(
      `/workspace/git/log?exclude=${refs}`,
    );

    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitLogMock).not.toHaveBeenCalled();
  });

  // 【補足】range が未指定でも空文字でも、オプションに range キー自体を含めない
  // （toHaveBeenCalledWith はキーの有無も比較するので、空文字が渡されていないことを確認できる）。
  it('omits range when the query parameter is absent or blank', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    await request(app).get('/workspace/git/log');
    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 50,
      skip: 0,
      all: false,
    });

    fetchGitLogMock.mockClear();
    await request(app).get('/workspace/git/log?range=');
    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/main', {
      limit: 50,
      skip: 0,
      all: false,
    });
  });

  // 【補足】ここからコミット詳細。短縮 SHA でも受け付け、本文（body）と変更ファイル一覧が返る。
  it('returns commit detail for a valid sha', async () => {
    fetchGitCommitDetailMock.mockResolvedValue({
      ...ENTRY,
      body: 'the body',
      files: [{ path: 'a.ts', added: 3, removed: 1, isBinary: false }],
      filesCount: 1,
      linesAdded: 3,
      linesRemoved: 1,
      hiddenCount: 0,
    });
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      `/workspace/git/log/commit?sha=${ENTRY.shortSha}`,
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      available: true,
      sha: ENTRY.sha,
      body: 'the body',
      files: [{ path: 'a.ts', added: 3, removed: 1, isBinary: false }],
      filesCount: 1,
    });
    expect(fetchGitCommitDetailMock).toHaveBeenCalledWith(
      '/work/main',
      ENTRY.shortSha,
    );
  });

  // 【補足】sha クエリが無ければ 400（core を呼ばない）。
  it('rejects a missing sha with 400', async () => {
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/log/commit');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ errorKind: 'parse_error' });
    expect(fetchGitCommitDetailMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed (non-hex) sha with 400, distinct from a valid miss', async () => {
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/log/commit?sha=not-hex',
    );

    // A 400 (not a 200 available:false) is what lets the client distinguish a
    // bad request from a valid lookup that found no commit.
    // （200 の available:false ではなく）400 を返すことで、クライアントは「不正なリクエスト」と
    // 「正しい問い合わせだがコミットが見つからなかった」を区別できる。
    // 【補足】16 進以外の sha を git に渡さないことは、`-` 始まりの値によるオプション注入の防止にもなる。
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ errorKind: 'parse_error' });
    expect(fetchGitCommitDetailMock).not.toHaveBeenCalled();
  });

  // 【補足】形式は正しいが該当コミットが無い（core が null）場合は 200 + available: false。
  it('reports available=false for a valid sha with no matching commit', async () => {
    fetchGitCommitDetailMock.mockResolvedValue(null);
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/log/commit?sha=deadbee',
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ available: false });
  });

  // 【補足】詳細取得で core が例外を投げた場合も 500 の構造化エラーになる。
  it('returns a structured error when fetching commit detail throws', async () => {
    fetchGitCommitDetailMock.mockRejectedValue(new Error('boom'));
    const app = express();
    registerWorkspaceGitLogRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/log/commit?sha=abcdef1',
    );

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ error: 'boom' });
  });

  // 【補足】ここからワークスペース指定版。未信頼ワークスペースでは一覧・詳細とも 403 で、
  // core（git）は呼ばれない。
  it('rejects an untrusted workspace on the qualified routes', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const untrusted = runtime('untrusted', '/work/untrusted', false);
    registerWorkspaceQualifiedGitLogRoutes(app, {
      workspaceRegistry: registry([primary, untrusted]),
      sendBridgeError,
    });

    const list = await request(app).get('/workspaces/untrusted/git/log');
    const detail = await request(app).get(
      '/workspaces/untrusted/git/log/commit?sha=abcdef1',
    );

    expect(list.status).toBe(403);
    expect(detail.status).toBe(403);
    expect(fetchGitLogMock).not.toHaveBeenCalled();
    expect(fetchGitCommitDetailMock).not.toHaveBeenCalled();
  });

  // 【補足】URL で選んだランタイム（secondary）の cwd で core が呼ばれ、プライマリに流れないこと。
  it('uses the selected trusted workspace runtime for the qualified log route', async () => {
    fetchGitLogMock.mockResolvedValue({ entries: [], hasMore: false });
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = runtime('secondary', '/work/secondary', true);
    registerWorkspaceQualifiedGitLogRoutes(app, {
      workspaceRegistry: registry([primary, secondary]),
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/secondary/git/log');

    expect(response.status).toBe(200);
    expect(fetchGitLogMock).toHaveBeenCalledWith('/work/secondary', {
      limit: 50,
      skip: 0,
      all: false,
    });
  });

  // 【補足】コミット詳細でも同様に、選択されたランタイムの cwd が使われること。
  it('uses the selected trusted workspace for qualified commit detail', async () => {
    fetchGitCommitDetailMock.mockResolvedValue(null);
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = runtime('secondary', '/work/secondary', true);
    registerWorkspaceQualifiedGitLogRoutes(app, {
      workspaceRegistry: registry([primary, secondary]),
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspaces/secondary/git/log/commit?sha=abcdef1',
    );

    expect(response.status).toBe(200);
    expect(fetchGitCommitDetailMock).toHaveBeenCalledWith(
      '/work/secondary',
      'abcdef1',
    );
  });
});
