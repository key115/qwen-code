/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./session-runtime.ts の requireSessionRuntime() の単体テスト。
// requireSessionRuntime はデーモン（qwen serve）の HTTP ルート（routes/session.ts、
// routes/sse-events.ts、routes/permission.ts など）から呼ばれ、セッション ID を
// 「そのセッションを保持しているワークスペースランタイム」に解決する。
// ここでは主に次の 2 点を検証する:
//  - テレメトリ帰属（setDaemonTelemetryWorkspace）: どのワークスペースのリクエストとして
//    計測するかが、所有者が一意に確定したときだけ・1 回だけ設定されること。
//  - 解決失敗時の HTTP 応答（403/404/500/503）と、内部ワークスペース ID を漏らさないこと。
// WorkspaceRegistry は本物（createWorkspaceRegistry）を使い、resolveLiveSessionOwner だけを
// spy で差し替えて所有者解決の結果を固定している。

import type { Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';

// 【補足】vi.hoisted() は vi.mock() より前（モジュール読み込み時）に評価される値を作る。
// vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られるため、通常の const を参照すると
// 未初期化エラーになる。そのためモック関数をここで用意し、テストから呼び出し回数を検証する。
const telemetryMocks = vi.hoisted(() => ({
  setDaemonTelemetryWorkspace: vi.fn(),
}));

vi.mock('../server/telemetry.js', () => telemetryMocks);

import { requireSessionRuntime } from './session-runtime.js';

// 【補足】テスト用の WorkspaceRuntime を最小限のフィールドだけで作るヘルパー。
// workspaceId は cwd の末尾ディレクトリ名（例: '/workspace/primary' → 'primary'）。
// trusted は明示的に false を渡さない限り true（信頼済み）になる。
// `as WorkspaceRuntime` は型アサーション（Java のキャストに近いが実行時チェックは無い）で、
// 本物のランタイムが持つ多数のフィールドを省略するために使っている。
function runtime(
  workspaceCwd: string,
  opts: { primary?: boolean; trusted?: boolean } = {},
): WorkspaceRuntime {
  return {
    workspaceCwd,
    workspaceId: workspaceCwd.split('/').at(-1) ?? workspaceCwd,
    primary: opts.primary === true,
    trusted: opts.trusted !== false,
  } as WorkspaceRuntime;
}

// 【補足】Express の Response を模したスタブ。status()/set()/json() は自身を返して
// メソッドチェーン（res.status(404).json(...)）を可能にし、status() で statusCode を記録する。
// `as unknown as Response` は無関係な型への二段キャスト（TypeScript では直接キャストできない
// 型同士の変換に使う定型句）。
function response(): Response {
  const res = {
    statusCode: 200,
    status: vi.fn((statusCode: number) => {
      res.statusCode = statusCode;
      return res;
    }),
    set: vi.fn(() => res),
    json: vi.fn(() => res),
  };
  return res as unknown as Response;
}

// 【補足】本物の WorkspaceRegistry を作り、resolveLiveSessionOwner() だけを spy で
// 差し替えて、指定した解決結果（found / not_found / ambiguous）を返させるヘルパー。
// resolution の型はユニオン型（判別共用体）で、kind の値によって持つフィールドが変わる。
// 戻り値の resolveLiveSessionOwner は「所有者解決が呼ばれたか」を検証するために返している。
function registry(opts: {
  primary: WorkspaceRuntime;
  runtimes: WorkspaceRuntime[];
  resolution:
    | { kind: 'found'; runtime: WorkspaceRuntime }
    | { kind: 'not_found' }
    | { kind: 'ambiguous'; runtimes: WorkspaceRuntime[] };
}): {
  registry: WorkspaceRegistry;
  resolveLiveSessionOwner: ReturnType<typeof vi.fn>;
} {
  const resolveLiveSessionOwner = vi.fn(() => opts.resolution);
  const workspaceRegistry = createWorkspaceRegistry(opts.runtimes);
  vi.spyOn(workspaceRegistry, 'resolveLiveSessionOwner').mockImplementation(
    resolveLiveSessionOwner,
  );
  return {
    registry: workspaceRegistry,
    resolveLiveSessionOwner,
  };
}

describe('requireSessionRuntime telemetry attribution', () => {
  // 【補足】テストごとにモックの呼び出し履歴をリセットし、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】ワークスペースがプライマリ 1 つだけのとき、所有者解決（resolveLiveSessionOwner）を
  // 呼ばずにプライマリを返し、テレメトリもプライマリに帰属させることを検証する。
  // シングルワークスペース時の高速パスが無駄な探索をしないことの確認。
  it('publishes the primary runtime without scanning in single-workspace mode', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const setup = registry({
      primary,
      runtimes: [primary],
      resolution: { kind: 'not_found' },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'session-1',
        route: 'POST /session/:id/prompt',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBe(primary);
    expect(setup.resolveLiveSessionOwner).not.toHaveBeenCalled();
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      res,
      '/workspace/primary',
    );
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
  // 複数ワークスペースで所有者がセカンダリに一意に解決された場合、どのルートでも
  // 所有者解決は 1 回だけ、テレメトリ設定も 1 回だけ（二重計上しない）であることを検証する。
  it.each([
    'GET /session/:id/rewind/snapshots',
    'POST /session/:id/shell',
    'POST /session/:id/prompt',
  ])('publishes a uniquely resolved secondary runtime once for %s', (route) => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/secondary');
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'found', runtime: secondary },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'session-2',
        route,
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBe(secondary);
    expect(setup.resolveLiveSessionOwner).toHaveBeenCalledTimes(1);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledOnce();
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      res,
      '/workspace/secondary',
    );
  });

  // 【補足】所有者が信頼されていない（trusted: false）セカンダリだった場合、403 で拒否するが、
  // 拒否の前にテレメトリはそのワークスペースに帰属させる（どのワークスペース宛ての拒否か
  // 計測できるようにするため）ことを検証する。
  it('publishes an untrusted unique runtime before rejecting it', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/untrusted', { trusted: false });
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'found', runtime: secondary },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'session-3',
        route: 'GET /session/:id/events',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBeUndefined();
    expect(res.statusCode).toBe(403);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      res,
      '/workspace/untrusted',
    );
  });

  // 【補足】所有者が見つからない（404）・曖昧（500）といった未解決の場合は、
  // どのワークスペースにも帰属させず、テレメトリを設定しないことを検証する。
  // `as const` はリテラル型として固定する指定（'not_found' が string に広がらないようにする）。
  it.each([
    [{ kind: 'not_found' } as const, 404],
    [
      {
        kind: 'ambiguous',
        runtimes: [] as WorkspaceRuntime[],
      } as const,
      500,
    ],
  ])(
    'does not publish unresolved ownership for %o',
    (resolution, statusCode) => {
      const primary = runtime('/workspace/primary', { primary: true });
      const secondary = runtime('/workspace/secondary');
      const setup = registry({
        primary,
        runtimes: [primary, secondary],
        resolution,
      });
      const res = response();

      expect(
        requireSessionRuntime({
          sessionId: 'missing',
          route: 'POST /session/:id/rewind',
          res,
          workspaceRegistry: setup.registry,
        }),
      ).toBeUndefined();
      expect(res.statusCode).toBe(statusCode);
      expect(telemetryMocks.setDaemonTelemetryWorkspace).not.toHaveBeenCalled();
    },
  );

  // 【補足】曖昧（ambiguous）な所有者の候補に内部ランタイム（provenance: 'live-conversation'）が
  // 含まれる場合、500 応答の本文から workspaceIds を除外する（内部 ID をクライアントに
  // 漏らさない）ことを検証する。
  it('redacts internal workspace ids from ambiguous ownership responses', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const internal = {
      ...runtime('/workspace/conversations'),
      provenance: 'live-conversation' as const,
    };
    const setup = registry({
      primary,
      runtimes: [primary, internal],
      resolution: { kind: 'ambiguous', runtimes: [primary, internal] },
    });
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'duplicate-session',
        route: 'GET /session/:id/events',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBeUndefined();
    expect(res.statusCode).toBe(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ambiguous_session_owner',
        sessionId: 'duplicate-session',
      }),
    );
    expect(vi.mocked(res.json).mock.calls[0]?.[0]).not.toHaveProperty(
      'workspaceIds',
    );
  });

  // 【補足】内部ランタイムが登録されている（エントリが 2 つあるので高速パスを通らない）状態で、
  // プライマリが差し替え中（beginReplacement で transitioning 状態）かつセッションが
  // 見つからない場合、404 ではなく 503 + Retry-After: 1 の「ランタイム利用不可」を返すことを検証する。
  // プライマリが復帰すればセッションが見つかる可能性があるため、クライアントに再試行させる意図。
  it('reports an unavailable primary while an internal runtime is registered', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const internal = {
      ...runtime('/workspace/conversations'),
      provenance: 'live-conversation' as const,
    };
    const setup = registry({
      primary,
      runtimes: [primary, internal],
      resolution: { kind: 'not_found' },
    });
    expect(
      setup.registry.beginReplacement(setup.registry.primaryEntry, 'next'),
    ).toBe(true);
    const res = response();

    expect(
      requireSessionRuntime({
        sessionId: 'primary-session',
        route: 'POST /session/:id/prompt',
        res,
        workspaceRegistry: setup.registry,
      }),
    ).toBeUndefined();
    expect(res.statusCode).toBe(503);
    expect(res.set).toHaveBeenCalledWith('Retry-After', '1');
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'workspace_runtime_unavailable' }),
    );
  });

  // 【補足】曖昧な候補がすべて通常（内部でない）ワークスペースなら、500 応答に
  // workspaceIds をそのまま含める（利用者が原因を特定できるようにする）ことを検証する。
  // 上の「内部 ID を除外する」テストと対になる。
  it('keeps ordinary workspace ids in ambiguous ownership responses', () => {
    const primary = runtime('/workspace/primary', { primary: true });
    const secondary = runtime('/workspace/secondary');
    const setup = registry({
      primary,
      runtimes: [primary, secondary],
      resolution: { kind: 'ambiguous', runtimes: [primary, secondary] },
    });
    const res = response();

    requireSessionRuntime({
      sessionId: 'duplicate-session',
      route: 'GET /session/:id/events',
      res,
      workspaceRegistry: setup.registry,
    });

    expect(vi.mocked(res.json).mock.calls[0]?.[0]).toMatchObject({
      workspaceIds: ['primary', 'secondary'],
    });
  });
});
