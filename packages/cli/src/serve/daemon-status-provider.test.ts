/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-host integration tests for the `DaemonStatusProvider` seam
 * introduced in #4175 PR 22b/2. Rewritten to exercise the
 * `DaemonWorkspaceService` facade (which now owns env + preflight
 * status) rather than the removed bridge methods. The tests verify
 * that `createDaemonStatusProvider()` cells flow correctly through
 * the workspace service layer — the daemon-host-specific cells that
 * scan `$PATH` for git/npm/rg and read `process.env`.
 *
 * 日本語
 * #4175 PR 22b/2 で導入された `DaemonStatusProvider` という差し替え口（seam）を、
 * デーモンホスト側で結合テストする。削除済みのブリッジのメソッドではなく、
 * `DaemonWorkspaceService` ファサード（現在は env と preflight のステータスを担当）
 * を通して動かすように書き直してある。`createDaemonStatusProvider()` が作るセル
 * （デーモンホスト固有のセル: `$PATH` から git/npm/rg を探し、`process.env` を読むもの）が
 * ワークスペースサービス層を正しく通って返ることを検証する。
 */

// 【補足】このファイルの役割:
// - 「セル（cell）」とは、ステータス画面の 1 行分の診断結果（例: kind='git', status='ok'）のこと。
//   locality='daemon' のセルはデーモンプロセス自身が調べ、locality='acp' のセルは
//   ACP（Agent Client Protocol）チャネルの先にいるエージェント子プロセスに問い合わせて得る。
// - 本番では routes/ 配下の GET /workspace/env・/workspace/preflight ルートが
//   DaemonWorkspaceService の getWorkspaceEnvStatus()/getWorkspacePreflightStatus() を呼ぶ。
// - ここでは本物の createDaemonStatusProvider() を使い、ACP 側は queryWorkspaceStatus を
//   差し替えて「チャネル未起動（idle）」「起動中（live）」「問い合わせ失敗」を再現する。

import { describe, it, expect } from 'vitest';
import { createDaemonStatusProvider } from './daemon-status-provider.js';
import { createDaemonWorkspaceService } from './workspace-service/index.js';
import type {
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
} from './workspace-service/types.js';
import { WS_A } from '@qwen-code/acp-bridge/internal/testUtils';

/**
 * Minimal request context for status queries.
 *
 * 日本語
 * ステータス問い合わせ用の最小限のリクエストコンテキスト。
 * 【補足】どのルートから、どのワークスペース（WS_A）に対する問い合わせかを表す。
 */
const CTX: WorkspaceRequestContext = {
  route: 'GET /workspace/status',
  workspaceCwd: WS_A,
};

/**
 * Build a workspace service wired to the real `createDaemonStatusProvider()`
 * with a configurable `queryWorkspaceStatus` and `isChannelLive` for
 * controlling the ACP simulation layer.
 *
 * 日本語
 * 本物の `createDaemonStatusProvider()` を組み込んだワークスペースサービスを作る。
 * `queryWorkspaceStatus` と `isChannelLive` を差し替え可能にして、ACP 側の挙動を
 * シミュレーションで制御できるようにしている。
 * 【補足】
 * - isChannelLive: ACP チャネル（エージェント子プロセスとの接続）が生きているかを返す。
 * - queryWorkspaceStatus(method, idle): ACP 側へステータスを問い合わせる関数。チャネルが
 *   無いときに使う既定値を返すコールバック `idle` を受け取る。既定は常に idle() を返す no-op。
 * - それ以外の依存（設定の永続化・コマンド実行・イベント発行）は今回のテストに無関係なので、
 *   何もしないスタブ（呼ばれたら例外）にしている。
 */
function makeWorkspaceServiceWithProvider(
  opts: {
    isChannelLive?: () => boolean;
    queryWorkspaceStatus?: DaemonWorkspaceServiceDeps['queryWorkspaceStatus'];
  } = {},
) {
  const statusProvider = createDaemonStatusProvider();
  const noopQueryWorkspaceStatus: DaemonWorkspaceServiceDeps['queryWorkspaceStatus'] =
    async (_method, idle) => idle();

  return createDaemonWorkspaceService({
    boundWorkspace: WS_A,
    isWorkspaceTrusted: () => true,
    contextFilename: 'QWEN.md',
    statusProvider,
    isChannelLive: opts.isChannelLive ?? (() => false),
    persistDisabledTools: async () => {},
    persistDisabledSkills: async () => ({ changed: false, disabled: [] }),
    persistDisabledSkillsBatch: async () => ({
      outcomes: [],
      settingsChanges: [],
    }),
    queryWorkspaceStatus: opts.queryWorkspaceStatus ?? noopQueryWorkspaceStatus,
    invokeWorkspaceCommand: async () => {
      throw new Error('not wired');
    },
    publishWorkspaceEvent: () => {},
  });
}

describe('DaemonWorkspaceService — daemon-host status provider integration', () => {
  // 【補足】env ステータスはデーモンプロセス内の情報だけで答えられるので、ACP チャネルが
  // idle でも live でも ACP 側への問い合わせ（queryWorkspaceStatus）を一切しないことを検証する。
  // 問い合わせ回数 queryCount を数えて 0 であることで確認している。
  it('answers /workspace/env from process state without consulting ACP, idle or live', async () => {
    let queryCount = 0;
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => false,
      queryWorkspaceStatus: async (_method, idle) => {
        queryCount++;
        return idle();
      },
    });

    // Idle path — daemon answers env from `process.*`; no ACP query.
    // idle 経路 — デーモンは `process.*` から env を答える。ACP への問い合わせはしない。
    const idle = await service.getWorkspaceEnvStatus(CTX);
    expect(idle).toMatchObject({
      v: 1,
      workspaceCwd: WS_A,
      initialized: true,
      acpChannelLive: false,
    });
    expect(idle.cells.length).toBeGreaterThan(0);
    // Env status is purely daemon-local — queryWorkspaceStatus must NOT be called.
    // env ステータスは完全にデーモン内で完結する — queryWorkspaceStatus は呼ばれてはならない。
    expect(queryCount).toBe(0);

    // Live path — workspace service still answers locally; no ACP round-trip.
    // live 経路 — チャネルが生きていてもワークスペースサービスはローカルで答え、ACP との往復はしない。
    const liveService = makeWorkspaceServiceWithProvider({
      isChannelLive: () => true,
      queryWorkspaceStatus: async (_method, idle) => {
        queryCount++;
        return idle();
      },
    });
    queryCount = 0;
    const live = await liveService.getWorkspaceEnvStatus(CTX);
    expect(live.acpChannelLive).toBe(true);
    expect(live.cells.length).toBeGreaterThan(0);
    // Still no ACP query — env is always daemon-local.
    // やはり ACP への問い合わせはない — env は常にデーモンローカル。
    expect(queryCount).toBe(0);
  });

  // 【補足】preflight（起動前チェック）ステータスを ACP チャネル未起動時に取得した場合、
  // デーモン側のセル（node/CLI/ワークスペース/ripgrep/git/npm）は実際に調べて埋め、
  // ACP 側のセル（認証・MCP 検出・スキル・プロバイダー・ツール登録・外向き通信）は
  // エージェントを起動せずに `not_started` のプレースホルダーで返すことを検証する。
  // ステータス画面を開いただけで重いエージェント子プロセスが起動されないようにするため。
  it('returns daemon preflight cells with not_started ACP cells when idle', async () => {
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => false,
    });

    const status = await service.getWorkspacePreflightStatus(CTX);
    expect(status).toMatchObject({
      v: 1,
      workspaceCwd: WS_A,
      initialized: true,
      acpChannelLive: false,
    });

    // Daemon-level cells are always populated.
    // デーモンレベルのセルは常に埋まっている。
    // 【補足】expect.arrayContaining は「少なくともこれらを含む」ことを確認する（順序・余分は不問）。
    const daemonKinds = status.cells
      .filter((c) => c.locality === 'daemon')
      .map((c) => c.kind);
    expect(daemonKinds).toEqual(
      expect.arrayContaining([
        'node_version',
        'cli_entry',
        'workspace_dir',
        'ripgrep',
        'git',
        'npm',
      ]),
    );

    // ACP cells fall back to `not_started` placeholders without spawning.
    // ACP セルは（エージェントを）起動せず、`not_started` のプレースホルダーにフォールバックする。
    const acpCells = status.cells.filter((c) => c.locality === 'acp');
    expect(acpCells.map((c) => c.kind)).toEqual([
      'auth',
      'mcp_discovery',
      'skills',
      'providers',
      'tool_registry',
      'egress',
    ]);
    for (const cell of acpCells) {
      expect(cell.status).toBe('not_started');
    }
  });

  // 【補足】ACP チャネルが起動中なら、ACP 側に 'qwen/status/workspace/preflight' メソッドで
  // 問い合わせて得た実際のセルを、デーモン側のセルとマージして返すことを検証する。
  // モックの queryWorkspaceStatus はこのメソッドにだけ固定のセル配列を返す。
  // `as DaemonWorkspaceServiceDeps['queryWorkspaceStatus']` は、ジェネリックな本来の型に
  // テスト用の簡易関数を合わせるための型アサーション（Java のキャストに近いが実行時チェックはない）。
  it('merges daemon cells with live ACP-side preflight cells when a channel is up', async () => {
    const acpCells = [
      { kind: 'auth', status: 'ok', locality: 'acp' },
      { kind: 'mcp_discovery', status: 'ok', locality: 'acp' },
      { kind: 'skills', status: 'ok', locality: 'acp' },
      { kind: 'providers', status: 'ok', locality: 'acp' },
      { kind: 'tool_registry', status: 'ok', locality: 'acp' },
      { kind: 'egress', status: 'not_started', locality: 'acp' },
    ];
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => true,
      queryWorkspaceStatus: (async (method: string, idle: () => unknown) => {
        if (method === 'qwen/status/workspace/preflight') {
          return { cells: acpCells };
        }
        return idle();
      }) as DaemonWorkspaceServiceDeps['queryWorkspaceStatus'],
    });

    const status = await service.getWorkspacePreflightStatus(CTX);
    expect(status.acpChannelLive).toBe(true);
    // Daemon cells precede ACP cells in the merged response.
    // マージされたレスポンスでは、デーモンのセルが ACP のセルより前に並ぶ。
    const daemonKinds = status.cells
      .filter((c) => c.locality === 'daemon')
      .map((c) => c.kind);
    expect(daemonKinds).toEqual(
      expect.arrayContaining([
        'node_version',
        'cli_entry',
        'workspace_dir',
        'ripgrep',
        'git',
        'npm',
      ]),
    );
    const liveAcpCells = status.cells.filter((c) => c.locality === 'acp');
    expect(liveAcpCells.map((c) => [c.kind, c.status])).toEqual([
      ['auth', 'ok'],
      ['mcp_discovery', 'ok'],
      ['skills', 'ok'],
      ['providers', 'ok'],
      ['tool_registry', 'ok'],
      ['egress', 'not_started'],
    ]);
    expect(status.errors).toBeUndefined();
  });

  // 【補足】ACP への問い合わせが途中で失敗（例外）しても、ルート全体を 500 エラーにせず、
  // デーモン側のセルは返しつつ ACP セルを not_started にフォールバックし、
  // エンベロープ（レスポンス全体を包むオブジェクト）の `errors` 配列に失敗内容を載せることを検証する。
  it('falls back to idle ACP cells + envelope error when queryWorkspaceStatus throws mid-preflight', async () => {
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => true,
      queryWorkspaceStatus: async () => {
        throw new Error('agent channel closed mid-request');
      },
    });

    const status = await service.getWorkspacePreflightStatus(CTX);
    // Daemon cells must still render — that's the route's resilience contract.
    // デーモンのセルは必ず表示されなければならない — それがこのルートの耐障害性の約束。
    const daemonKinds = status.cells
      .filter((c) => c.locality === 'daemon')
      .map((c) => c.kind);
    expect(daemonKinds.length).toBeGreaterThan(0);
    // ACP cells fall back to `not_started` placeholders since the query rejected.
    // 問い合わせが reject されたので、ACP セルは `not_started` のプレースホルダーにフォールバックする。
    const acpCells = status.cells.filter((c) => c.locality === 'acp');
    expect(acpCells.length).toBe(6);
    for (const cell of acpCells) {
      expect(cell.status).toBe('not_started');
    }
    // The envelope's `errors` array carries the failure description.
    // エンベロープの `errors` 配列に失敗内容が入る。
    // 【補足】`status.errors!` の `!` は非 null アサーション（null/undefined でないとコンパイラに伝える）。
    expect(status.errors).toBeDefined();
    expect(status.errors![0]).toMatchObject({
      kind: 'preflight',
      status: 'error',
    });
    expect(status.errors![0]!.error).toBeTruthy();
  });
});
