/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-trust.ts が登録するワークスペース信頼（フォルダー信頼、folder trust）
// ルートの単体テスト。
//   - registerWorkspaceTrustRoutes(): primary 向け POST /workspace/trust/grant など
//   - registerWorkspaceQualifiedTrustRoutes(): ワークスペース指定の POST /workspaces/:workspace/trust/{request,grant}
// 実際の信頼判定・書き込みは workspaceService（vi.fn() のモック）に委ね、ルート層が担う
// 「出自（provenance）による拒否」「フォルダー信頼無効時の 409」「例外 → HTTP ステータス変換」
// 「ランタイム非アクティブ時の 503」を supertest で検証する。
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { FatalConfigError } from '@qwen-code/qwen-code-core';
import { WorkspaceTrustGrantIneffectiveError } from '../workspace-service/types.js';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceQualifiedTrustRoutes,
  registerWorkspaceTrustRoutes,
} from './workspace-trust.js';

// 【補足】テスト用の偽ワークスペースランタイムを作るヘルパー。
// provenance（出自）: 'existing'（既存フォルダー）/ 'managed-scratch'（デーモン管理の一時作業領域）/
// 'live-conversation'（ライブ会話用）を指定でき、workspaceService の信頼系メソッドは vi.fn() で差し替える。
// 必要なプロパティだけを持つオブジェクトを `as unknown as WorkspaceRuntime` で型変換している。
function runtime(
  provenance: WorkspaceRuntimeProvenance,
  primary = false,
): WorkspaceRuntime {
  return {
    workspaceId: `id-${provenance}-${primary ? 'primary' : 'secondary'}`,
    workspaceCwd: `/workspace/${provenance}-${primary ? 'primary' : 'secondary'}`,
    primary,
    trusted: true,
    provenance,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {},
    workspaceService: {
      getWorkspaceTrustStatus: vi.fn(),
      requestWorkspaceTrustChange: vi.fn(),
      grantWorkspaceTrust: vi.fn(),
    },
    routeFileSystemFactory: {},
    clientMcpSenderRegistry: {},
  } as unknown as WorkspaceRuntime;
}

/** Passes the mutation gate; authority itself is covered by auth.test.ts. （変更系ルートの認可ゲート（mutate）を素通しにする。認可そのものは auth.test.ts で検証済み） */
const allowMutation = () => ((_req, _res, next) => next()) as RequestHandler;

describe('workspace trust routes', () => {
  // 【補足】信頼状態が固定されている出自のワークスペースでは、手動の信頼変更（request / grant の両方）を
  // 拒否し、workspaceService のメソッドを一切呼ばないことを検証する。
  //   - managed-scratch: デーモンが管理する一時領域なので信頼は変更不可 → 409 managed_scratch_trust_fixed
  //   - live-conversation: 内部用ランタイムで公開の解決（resolveWorkspaceRuntimeFromParam）から除外されるため、
  //     ルート本体の provenance 判定に届く前に 400 workspace_mismatch になる
  it.each([
    [
      'managed-scratch',
      409,
      'managed_scratch_trust_fixed',
      'Managed scratch workspace trust cannot be changed',
    ],
    [
      'live-conversation',
      400,
      'workspace_mismatch',
      '`:workspace` must decode to a workspace id or absolute path',
    ],
  ] as const)(
    'rejects manual trust changes for %s provenance',
    async (provenance, status, code, error) => {
      const selected = runtime(provenance);
      const primary = runtime('existing', true);
      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedTrustRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([primary, selected]),
        mutate: allowMutation,
        safeBody: (req) => req.body as Record<string, unknown>,
      });

      const response = await request(app)
        .post(
          `/workspaces/${encodeURIComponent(selected.workspaceId)}/trust/request`,
        )
        .send({ desiredState: 'untrusted' });

      expect(response.status).toBe(status);
      expect(response.body).toEqual({ code, error });
      expect(
        selected.workspaceService.requestWorkspaceTrustChange,
      ).not.toHaveBeenCalled();
      expect(
        selected.workspaceService.grantWorkspaceTrust,
      ).not.toHaveBeenCalled();

      const grantResponse = await request(app).post(
        `/workspaces/${encodeURIComponent(selected.workspaceId)}/trust/grant`,
      );

      expect(grantResponse.status).toBe(status);
      expect(grantResponse.body).toEqual({ code, error });
      expect(
        selected.workspaceService.grantWorkspaceTrust,
      ).not.toHaveBeenCalled();
    },
  );
});

// 【補足】信頼の「記録」（grant）ルートのテスト群。grant は Web Shell / Desktop など
// ターミナルの信頼プロンプトを使えないクライアント向けの回復経路。
describe('workspace trust grant', () => {
  // 【補足】grantWorkspaceTrust が成功時に返す想定の信頼状態（v1 形式）。レスポンスがこれと一致するかを見る。
  const grantedStatus = {
    v: 1 as const,
    workspaceCwd: '/workspace/existing-primary',
    folderTrustEnabled: true,
    effective: { state: 'trusted' as const, source: 'file' as const },
    explicitTrustLevel: 'TRUST_FOLDER',
    requiresDaemonRestartForChanges: false,
  };

  // 【補足】primary だけを登録したレジストリで、primary 向けルート（/workspace/trust/...）を持つアプリを作る。
  function primaryApp(primary: WorkspaceRuntime) {
    const app = express();
    app.use(express.json());
    registerWorkspaceTrustRoutes(app, {
      boundWorkspace: primary.workspaceCwd,
      workspace: primary.workspaceService,
      mutate: allowMutation,
      safeBody: (req) => req.body as Record<string, unknown>,
      parseAndValidateClientId: () => undefined,
      workspaceRegistry: createWorkspaceRegistry([primary]),
    });
    return app;
  }

  // 【補足】フォルダー信頼が有効なとき、POST /workspace/trust/grant がバインド済み（primary）ワークスペースの
  // パスで grantWorkspaceTrust を呼び、その結果を 200 で返すこと、依頼用の requestWorkspaceTrustChange は
  // 呼ばないこと（grant は「依頼」ではなく「記録」）を検証する。
  it('records the folder decision for the bound workspace', async () => {
    const primary = runtime('existing', true);
    vi.mocked(
      primary.workspaceService.getWorkspaceTrustStatus,
    ).mockResolvedValue({ folderTrustEnabled: true } as never);
    vi.mocked(primary.workspaceService.grantWorkspaceTrust).mockResolvedValue(
      grantedStatus as never,
    );

    const response = await request(primaryApp(primary)).post(
      '/workspace/trust/grant',
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(grantedStatus);
    expect(primary.workspaceService.grantWorkspaceTrust).toHaveBeenCalledWith({
      route: 'POST /workspace/trust/grant',
      workspaceCwd: primary.workspaceCwd,
    });
    expect(
      primary.workspaceService.requestWorkspaceTrustChange,
    ).not.toHaveBeenCalled();
  });

  // 【補足】フォルダー信頼機能自体が無効な場合は記録しても意味が無いため、409 folder_trust_disabled で
  // 拒否し grantWorkspaceTrust を呼ばないことを検証する。
  it('refuses to record trust while folder trust is disabled', async () => {
    const primary = runtime('existing', true);
    vi.mocked(
      primary.workspaceService.getWorkspaceTrustStatus,
    ).mockResolvedValue({ folderTrustEnabled: false } as never);

    const response = await request(primaryApp(primary)).post(
      '/workspace/trust/grant',
    );

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: 'folder_trust_disabled',
      error: 'Folder trust is disabled for this workspace',
    });
    expect(primary.workspaceService.grantWorkspaceTrust).not.toHaveBeenCalled();
  });

  // 【補足】信頼を書き込んでも実効状態が trusted にならなかった（上位の設定やポリシーが優先される等）場合、
  // WorkspaceTrustGrantIneffectiveError が 409 trust_grant_ineffective に変換されることを検証する。
  it('answers 409 trust_grant_ineffective when the grant does not take', async () => {
    const primary = runtime('existing', true);
    vi.mocked(
      primary.workspaceService.getWorkspaceTrustStatus,
    ).mockResolvedValue({ folderTrustEnabled: true } as never);
    vi.mocked(primary.workspaceService.grantWorkspaceTrust).mockRejectedValue(
      new WorkspaceTrustGrantIneffectiveError('untrusted', 'file'),
    );

    const response = await request(primaryApp(primary)).post(
      '/workspace/trust/grant',
    );

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'trust_grant_ineffective',
    });
  });

  // 【補足】信頼フォルダー定義ファイル（trustedFolders）が壊れていて FatalConfigError が出た場合、
  // 500 trusted_folders_invalid として報告し、例外メッセージそのものは返さないことを検証する。
  it('reports an unreadable trust file instead of granting', async () => {
    const primary = runtime('existing', true);
    vi.mocked(
      primary.workspaceService.getWorkspaceTrustStatus,
    ).mockResolvedValue({ folderTrustEnabled: true } as never);
    vi.mocked(primary.workspaceService.grantWorkspaceTrust).mockRejectedValue(
      new FatalConfigError('Invalid trusted folders file'),
    );

    const response = await request(primaryApp(primary)).post(
      '/workspace/trust/grant',
    );

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      code: 'trusted_folders_invalid',
      error: 'Failed to load trusted folders',
    });
  });

  // 【補足】ワークスペース指定ルート POST /workspaces/:workspace/trust/grant でも、URL で指定した
  // secondary ランタイム自身の workspaceService とパスで記録されること（primary に流れないこと）を検証する。
  it('records the decision through the workspace-qualified route', async () => {
    const selected = runtime('existing');
    const primary = runtime('existing', true);
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedTrustRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([primary, selected]),
      mutate: allowMutation,
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    vi.mocked(
      selected.workspaceService.getWorkspaceTrustStatus,
    ).mockResolvedValue({ folderTrustEnabled: true } as never);
    vi.mocked(selected.workspaceService.grantWorkspaceTrust).mockResolvedValue(
      grantedStatus as never,
    );

    const response = await request(app).post(
      `/workspaces/${encodeURIComponent(selected.workspaceId)}/trust/grant`,
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(grantedStatus);
    expect(selected.workspaceService.grantWorkspaceTrust).toHaveBeenCalledWith({
      route: 'POST /workspaces/:workspace/trust/grant',
      workspaceCwd: selected.workspaceCwd,
    });
  });

  // 【補足】ランタイムが active でない間（primary は置き換え中、secondary は排出（drain）中）は、
  // 両方の grant ルートが 503 workspace_runtime_unavailable と Retry-After: 1 を返し、記録しないことを検証する。
  // 再構築中の古いランタイムや終了しかけのランタイムへ書き込まないための確認。
  it('refuses both grant routes with 503 while the runtime is not active', async () => {
    const selected = runtime('existing');
    const primary = runtime('existing', true);
    const registry = createWorkspaceRegistry([primary, selected]);
    const app = express();
    app.use(express.json());
    registerWorkspaceTrustRoutes(app, {
      boundWorkspace: primary.workspaceCwd,
      workspace: primary.workspaceService,
      mutate: allowMutation,
      safeBody: (req) => req.body as Record<string, unknown>,
      parseAndValidateClientId: () => undefined,
      workspaceRegistry: registry,
    });
    registerWorkspaceQualifiedTrustRoutes(app, {
      workspaceRegistry: registry,
      mutate: allowMutation,
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    // Primary mid-rebuild (transitioning) and secondary draining.
    // primary は再構築の途中（移行中）、secondary は排出（drain）中の状態にする。
    registry.beginReplacement(registry.primaryEntry, 'rev-2');
    registry.beginDrain(selected);

    const primaryResponse = await request(app).post('/workspace/trust/grant');
    expect(primaryResponse.status).toBe(503);
    expect(primaryResponse.body).toEqual({
      code: 'workspace_runtime_unavailable',
      error: 'Workspace runtime is not active',
    });
    expect(primaryResponse.headers['retry-after']).toBe('1');
    expect(primary.workspaceService.grantWorkspaceTrust).not.toHaveBeenCalled();

    const qualifiedResponse = await request(app).post(
      `/workspaces/${encodeURIComponent(selected.workspaceId)}/trust/grant`,
    );
    expect(qualifiedResponse.status).toBe(503);
    expect(qualifiedResponse.body).toEqual({
      code: 'workspace_runtime_unavailable',
      error: 'Workspace runtime is not active',
    });
    expect(qualifiedResponse.headers['retry-after']).toBe('1');
    expect(
      selected.workspaceService.grantWorkspaceTrust,
    ).not.toHaveBeenCalled();
  });
});
