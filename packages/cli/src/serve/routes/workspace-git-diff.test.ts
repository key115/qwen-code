/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitDiff,
  fetchGitDiffHunksForFile,
} from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceGitDiffRoutes,
  registerWorkspaceQualifiedGitDiffRoutes,
} from './workspace-git-diff.js';

// 【補足】このファイルの役割: ./workspace-git-diff.ts の Git 差分ルートのテスト。
// - `GET /workspace/git/diff`（変更ファイル一覧）と `GET .../git/diff/file?path=`（単一ファイルのハンク）
// - プライマリ用（registerWorkspaceGitDiffRoutes）とワークスペース指定版
//   （registerWorkspaceQualifiedGitDiffRoutes）の両方
// 実際の git は実行せず、core の fetchGitDiff / fetchGitDiffHunksForFile をモックして、
// 「ルート層が結果を正しい JSON に整形するか」「trust guard / generation guard が git 呼び出しの
// 前後で正しく効くか」「クエリを正しく転送するか」を検証する。
// 本番での登録元は packages/cli/src/serve/server.ts。

// 【補足】vi.mock でパッケージ全体を差し替えるが、importOriginal で本物の実装を展開してから
// 2 関数だけを vi.fn() に上書きする（部分モック）。vi.mock はファイル先頭に巻き上げられ（hoist）、
// import より前に評価されるので、テスト対象モジュールもこのモックを受け取る。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  fetchGitDiff: vi.fn(),
  fetchGitDiffHunksForFile: vi.fn(),
}));

const fetchGitDiffMock = vi.mocked(fetchGitDiff);
const fetchGitDiffHunksForFileMock = vi.mocked(fetchGitDiffHunksForFile);

// 【補足】テスト用の最小限の WorkspaceRuntime を作る（ワークスペース ID・cwd・信頼状態のみ）。
// 'primary' という ID のものをプライマリとして扱う。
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

describe('workspace Git diff routes', () => {
  // 【補足】各テストの前にモックの呼び出し履歴と設定をリセットし、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】一覧の正常系: perFileStats（Map）が files 配列に変換され、省略可能なフラグ
  // （isUntracked / isDeleted / truncated）が false で埋められること、キャッシュされないよう
  // Cache-Control: no-store が付くこと、バインド済みワークスペースで fetchGitDiff が呼ばれることを検証する。
  it('returns the diff file list for the bound workspace', async () => {
    fetchGitDiffMock.mockResolvedValue({
      stats: { filesCount: 2, linesAdded: 5, linesRemoved: 1 },
      perFileStats: new Map([
        ['src/a.ts', { added: 4, removed: 1, isBinary: false }],
        [
          'new.txt',
          { added: 1, removed: 0, isBinary: false, isUntracked: true },
        ],
      ]),
    });
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/diff');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      filesCount: 2,
      linesAdded: 5,
      linesRemoved: 1,
      files: [
        {
          path: 'src/a.ts',
          added: 4,
          removed: 1,
          isBinary: false,
          isUntracked: false,
          isDeleted: false,
          truncated: false,
        },
        {
          path: 'new.txt',
          added: 1,
          removed: 0,
          isBinary: false,
          isUntracked: true,
          isDeleted: false,
          truncated: false,
        },
      ],
      hiddenCount: 0,
    });
    expect(fetchGitDiffMock).toHaveBeenCalledWith('/work/main');
  });

  it('carries the pre-rename oldPath through the file list', async () => {
    fetchGitDiffMock.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 2, linesRemoved: 1 },
      perFileStats: new Map([
        [
          'src/new.ts',
          { added: 2, removed: 1, isBinary: false, oldPath: 'src/old.ts' },
        ],
      ]),
    });
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/diff');

    expect(response.status).toBe(200);
    // The rename must survive serialization keyed by the new path with the old
    // path carried alongside, so both the Web Shell dialog and CLI can render
    // `old → new`.
    // リネームは、新しいパスをキーにし、旧パスを併せて持った形でシリアライズ後も残らなければならない。
    // そうすれば Web Shell のダイアログと CLI の両方が `old → new` と表示できる。
    expect(response.body.files).toEqual([
      {
        path: 'src/new.ts',
        oldPath: 'src/old.ts',
        added: 2,
        removed: 1,
        isBinary: false,
        isUntracked: false,
        isDeleted: false,
        truncated: false,
      },
    ]);
  });

  // 【補足】fetchGitDiff が null（Git リポジトリでない）を返した場合、エラーではなく
  // 200 + available: false で返すこと（UI は「Git 管理外」と表示するだけ）を検証する。
  it('reports available=false when the bound workspace is not a repo', async () => {
    fetchGitDiffMock.mockResolvedValue(null);
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/diff');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ available: false, files: [] });
  });

  // 【補足】プライマリ用ルートでも、ワークスペースが未信頼なら 403 を返し、git（fetchGitDiff）を
  // 一切呼ばないこと。読み取りでも git はリポジトリ設定由来のコマンドを実行しうるため。
  it('rejects legacy reads when the live primary workspace is untrusted', async () => {
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
      isWorkspaceTrusted: () => false,
    });

    const response = await request(app).get('/workspace/git/diff');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(fetchGitDiffMock).not.toHaveBeenCalled();
  });

  // 【補足】captureGenerationAssertion はリクエスト開始時点の世代を捕捉し、「その世代がまだ有効か」を
  // 確認する関数を返す（本番では server.ts の capturePrimaryGenerationAssertion）。
  // 世代が閉じていれば（ランタイム入れ替え中など）503 workspace_runtime_unavailable で拒否し、
  // git を呼ばないことを検証する。
  it('rejects legacy reads captured from a closed generation', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
      captureGenerationAssertion: () => () => generationGuard.assertOpen(),
    });

    const response = await request(app).get('/workspace/git/diff');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(fetchGitDiffMock).not.toHaveBeenCalled();
  });

  // 【補足】単一ファイルの正常系: ハンク（差分の塊。oldStart/newStart は開始行、lines は
  // '-' 削除・'+' 追加・' ' 文脈の各行）がそのまま返り、oldPath 未指定なら undefined で転送されること。
  it('returns single-file hunks for the bound workspace', async () => {
    fetchGitDiffHunksForFileMock.mockResolvedValue({
      hunks: [
        {
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          lines: ['-one', '+ONE', ' two'],
        },
      ],
      truncated: false,
    });
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/diff/file?path=src/a.ts',
    );

    expect(response.status).toBe(200);
    // `truncated` is intentionally ABSENT (not false) on an untruncated diff.
    // 切り詰められていない diff では `truncated` は意図的に「存在しない」（false ではない）。
    // 【補足】toEqual は余分なキーがあると失敗するので、truncated が付いていないことも確認できる。
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      path: 'src/a.ts',
      available: true,
      hunks: [
        {
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          lines: ['-one', '+ONE', ' two'],
        },
      ],
    });
    expect(fetchGitDiffHunksForFileMock).toHaveBeenCalledWith(
      '/work/main',
      'src/a.ts',
      undefined,
    );
  });

  it('forwards the oldPath query to fetchGitDiffHunksForFile', async () => {
    fetchGitDiffHunksForFileMock.mockResolvedValue({
      hunks: [],
      truncated: false,
    });
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/diff/file?path=src/new.ts&oldPath=src/old.ts',
    );

    expect(response.status).toBe(200);
    // The route must parse ?oldPath= and forward it so the core diff is
    // computed old→new (rename detection) instead of new-path-as-added.
    // ルートは ?oldPath= を解析して転送しなければならない。そうすれば core の diff は
    // 「新パスを丸ごと追加」としてではなく、旧→新（リネーム検出）として計算される。
    expect(fetchGitDiffHunksForFileMock).toHaveBeenCalledWith(
      '/work/main',
      'src/new.ts',
      'src/old.ts',
    );
  });

  it('surfaces a traversal oldPath as unavailable via core normalization', async () => {
    // The route forwards oldPath verbatim; fetchGitDiffHunksForFile rejects `..`
    // traversal (returns null) and the route surfaces that as available:false
    // rather than erroring or escaping the workspace.
    // ルートは oldPath をそのまま転送する。fetchGitDiffHunksForFile が `..` によるトラバーサルを
    // 拒否し（null を返す）、ルートはそれをエラーやワークスペース外への脱出ではなく
    // available:false として返す。
    // 【補足】ここでは core の拒否を null を返すモックで模擬している（ルート層の責務は転送と整形のみ）。
    fetchGitDiffHunksForFileMock.mockResolvedValue(null);
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/diff/file?path=ok.ts&oldPath=../../etc/passwd',
    );

    expect(response.status).toBe(200);
    expect(fetchGitDiffHunksForFileMock).toHaveBeenCalledWith(
      '/work/main',
      'ok.ts',
      '../../etc/passwd',
    );
    expect(response.body.available).toBe(false);
    expect(response.body.hunks).toEqual([]);
  });

  // 【補足】巨大な diff が上限で切り詰められた場合は truncated: true を返し、
  // UI が「一部のみ表示」と示せるようにすることを検証する。
  it('surfaces the truncated flag when the diff was capped', async () => {
    fetchGitDiffHunksForFileMock.mockResolvedValue({
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          lines: ['+head'],
        },
      ],
      truncated: true,
    });
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/diff/file?path=big.txt',
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ available: true, truncated: true });
  });

  it('reports available=false when the file has no diff', async () => {
    fetchGitDiffHunksForFileMock.mockResolvedValue(null);
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspace/git/diff/file?path=src/a.ts',
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ available: false, hunks: [] });
  });

  // 【補足】必須の ?path が無ければ 400（errorKind: parse_error）で、core を呼ばないこと。
  it('rejects a missing path query with 400', async () => {
    const app = express();
    registerWorkspaceGitDiffRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git/diff/file');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ errorKind: 'parse_error' });
    expect(fetchGitDiffHunksForFileMock).not.toHaveBeenCalled();
  });

  // 【補足】ここからワークスペース指定版。URL の :workspace で選んだランタイム（secondary）の
  // cwd で core が呼ばれ、プライマリ（/work/main）にフォールバックしないことを検証する。
  it('uses the selected trusted workspace runtime for the file route', async () => {
    fetchGitDiffHunksForFileMock.mockResolvedValue({
      hunks: [],
      truncated: false,
    });
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = runtime('secondary', '/work/secondary', true);
    registerWorkspaceQualifiedGitDiffRoutes(app, {
      workspaceRegistry: registry([primary, secondary]),
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspaces/secondary/git/diff/file?path=b.ts',
    );

    expect(response.status).toBe(200);
    expect(fetchGitDiffHunksForFileMock).toHaveBeenCalledWith(
      '/work/secondary',
      'b.ts',
      undefined,
    );
  });

  // 【補足】未信頼ワークスペースは diff 計算の「前」に 403 で拒否される。
  it('rejects an untrusted workspace before diffing', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const untrusted = runtime('untrusted', '/work/untrusted', false);
    registerWorkspaceQualifiedGitDiffRoutes(app, {
      workspaceRegistry: registry([primary, untrusted]),
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/untrusted/git/diff');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(fetchGitDiffMock).not.toHaveBeenCalled();
  });

  // 【補足】競合状態（race condition）のテスト。手順:
  //   1. fetchGitDiff を「外から resolve できる未完了の Promise」を返すモックにする
  //   2. リクエストを送り、fetchGitDiff が呼ばれるまで vi.waitFor で待つ（git 実行中を模擬）
  //   3. その間に世代を close() する（ワークスペースのランタイムが停止・入れ替えされた状態）
  //   4. 差分取得を完了させる
  // 期待値: 結果が届いても、世代が閉じているので古いランタイムの diff を返さず 503 になる。
  // `let releaseDiff!:` の `!` は「代入前に使わない」ことをコンパイラに約束する明確な代入アサーション。
  // `.then((result) => result)` は supertest のリクエストを即座に送信開始させるため（await せずに保持する）。
  it('does not return a diff after the selected generation closes', async () => {
    let releaseDiff!: (value: Awaited<ReturnType<typeof fetchGitDiff>>) => void;
    const pendingDiff = new Promise<Awaited<ReturnType<typeof fetchGitDiff>>>(
      (resolve) => {
        releaseDiff = resolve;
      },
    );
    fetchGitDiffMock.mockReturnValue(pendingDiff);
    const generationGuard = createWorkspaceGenerationGuard();
    const primary = runtime('primary', '/work/main', true);
    const secondary = {
      ...runtime('secondary', '/work/secondary', true),
      generationGuard,
    };
    const app = express();
    registerWorkspaceQualifiedGitDiffRoutes(app, {
      workspaceRegistry: registry([primary, secondary]),
      sendBridgeError,
    });

    const response = request(app)
      .get('/workspaces/secondary/git/diff')
      .then((result) => result);
    await vi.waitFor(() => expect(fetchGitDiffMock).toHaveBeenCalledOnce());
    generationGuard.close();
    releaseDiff(null);
    const result = await response;

    expect(result.status).toBe(503);
    expect(result.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】単一ファイル版エンドポイントにも同じ trust guard が掛かっていること。
  it('rejects an untrusted workspace on the single-file endpoint too', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const untrusted = runtime('untrusted', '/work/untrusted', false);
    registerWorkspaceQualifiedGitDiffRoutes(app, {
      workspaceRegistry: registry([primary, untrusted]),
      sendBridgeError,
    });

    const response = await request(app).get(
      '/workspaces/untrusted/git/diff/file?path=a.ts',
    );

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(fetchGitDiffHunksForFileMock).not.toHaveBeenCalled();
  });

  // 【補足】レジストリに無いワークスペース ID は 400 workspace_mismatch。プライマリに
  // フォールバックして別のワークスペースの diff を返してしまわないことを確認する。
  it('rejects an unknown workspace', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    registerWorkspaceQualifiedGitDiffRoutes(app, {
      workspaceRegistry: registry([primary]),
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/missing/git/diff');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'workspace_mismatch' });
  });
});
