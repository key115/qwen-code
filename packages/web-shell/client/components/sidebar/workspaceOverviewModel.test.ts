/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonChannelsSnapshot,
  DaemonSessionSummary,
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceMcpStatus,
} from '@qwen-code/sdk/daemon';
import {
  dropExpiredFacets,
  formatOverviewValue,
  isOverviewFacetKnown,
  isRuntimeDiscoveredFacet,
  mergeOverviewSnapshots,
  overviewFacetHasIssue,
  summarizeChannels,
  summarizeExtensions,
  summarizeHooks,
  summarizeMcp,
  summarizeSessions,
  summarizeSkills,
  type WorkspaceOverviewSnapshot,
} from './workspaceOverviewModel';

// 【補足】このファイルの役割: workspaceOverviewModel.ts（ワークスペース概要の facet＝MCP・スキル・拡張機能・
// チャネル・コンテキスト・フック・セッションの件数を、デーモン応答から表示用に要約・マージ・整形する純粋関数群）の単体テスト。
// useWorkspaceOverview.ts（取得フック）と WorkspaceSection.tsx 等のチップ表示が、ここで検証する関数を使う。
// 重要な概念:
// - 「不明（unknown）」と「0」を区別する: ワークスペースの ACP 子プロセスがまだ動いていないとき、デーモンは
//   `initialized: false` のプレースホルダーを返す。これを 0 件と表示すると誤解を招くので「不明」として扱う
// - 「問題あり（issue）」フラグ: 接続失敗した MCP サーバーなど、ユーザーの注意が必要な状態
//
// 【補足】MCP サーバー 1 台分の状態を作るヘルパー（既定は正常・stdio・有効）。
function server(
  overrides: Partial<DaemonWorkspaceMcpServerStatus>,
): DaemonWorkspaceMcpServerStatus {
  return {
    kind: 'mcp_server',
    name: 'srv',
    status: 'ok',
    transport: 'stdio',
    disabled: false,
    ...overrides,
  } as DaemonWorkspaceMcpServerStatus;
}

// 【補足】ワークスペースの MCP 状態全体（既定は初期化済み・検出完了・サーバー 0 台）を作るヘルパー。
function mcpStatus(
  overrides: Partial<DaemonWorkspaceMcpStatus>,
): DaemonWorkspaceMcpStatus {
  return {
    v: 1,
    workspaceCwd: '/tmp/ws',
    initialized: true,
    discoveryState: 'completed',
    servers: [],
    ...overrides,
  };
}

// 【補足】セッション一覧から「総数・実行中・要対応」の件数を数える処理のテスト。
describe('summarizeSessions', () => {
  // 【補足】実行中 = hasActivePrompt、要対応 = 権限確認待ち / ユーザーへの質問待ち / 保留中の対話がある、のいずれか。
  // 第 2 引数 true は「一覧が途中で切り詰められている（全件ではない）」ことを示し、結果の truncated に入る。
  it('counts running and attention-needing sessions', () => {
    const sessions = [
      { sessionId: 'a', workspaceCwd: '/w', hasActivePrompt: true },
      { sessionId: 'b', workspaceCwd: '/w', isWaitingForPermission: true },
      {
        sessionId: 'c',
        workspaceCwd: '/w',
        hasActivePrompt: true,
        pendingInteractionCount: 2,
      },
      { sessionId: 'd', workspaceCwd: '/w' },
    ] as DaemonSessionSummary[];
    expect(summarizeSessions(sessions, true)).toEqual({
      total: 4,
      running: 2,
      attention: 2,
      truncated: true,
    });
  });

  // 【補足】ユーザーへの質問待ち（isWaitingForUserQuestion）だけが立っているセッションも要対応に数える。
  it('counts a session waiting on a user question as needing attention', () => {
    // Live state carries isWaitingForUserQuestion without a pending
    // interaction count, so the flag must count on its own.
    // ライブ状態には保留中の対話件数（pendingInteractionCount）が無いまま isWaitingForUserQuestion だけが
    // 載ることがあるので、このフラグ単体でも要対応として数えなければならない。
    const sessions = [
      { sessionId: 'a', workspaceCwd: '/w', isWaitingForUserQuestion: true },
    ] as DaemonSessionSummary[];
    expect(summarizeSessions(sessions)).toEqual({
      total: 1,
      running: 0,
      attention: 1,
      truncated: false,
    });
  });
});

// 【補足】フック（ツール実行前後などに走るユーザー定義処理）の facet の要約テスト。
describe('summarizeHooks', () => {
  // 【補足】フック数を数え、フック機能全体の無効化フラグ（disabled）をそのまま引き継ぐ。
  // `as never` はテストで型チェックを回避して最小限のデータを渡すための型アサーション。
  it('counts hooks and carries the disabled flag', () => {
    expect(
      summarizeHooks({
        v: 1,
        workspaceCwd: '/w',
        initialized: true,
        disabled: true,
        hooks: [{ name: 'a' }, { name: 'b' }] as never,
        events: { BeforeTool: {} } as never,
      }),
    ).toEqual({ initialized: true, count: 2, disabled: true, untrusted: 0 });
  });

  // 【補足】ワークスペースが信頼されていないために無効化されたフック（disabledReason: 'untrusted'）を
  // untrusted として数え、その場合は facet に「問題あり」を立てる。表示する件数は全フック数（4）。
  it('counts trust-withheld hooks and flags the facet', () => {
    const hooks = summarizeHooks({
      v: 1,
      workspaceCwd: '/w',
      initialized: true,
      disabled: false,
      hooks: [
        { enabled: true },
        { enabled: false, disabledReason: 'untrusted' },
        { enabled: false, disabledReason: 'registryDisabled' },
        { enabled: false },
      ] as never,
      events: {} as never,
    });
    expect(hooks.untrusted).toBe(1);
    const snapshot: WorkspaceOverviewSnapshot = { hooks, fetchedAt: 0 };
    expect(formatOverviewValue(snapshot, 'hooks')).toBe('4');
    expect(overviewFacetHasIssue(snapshot, 'hooks')).toBe(true);
  });

  // 【補足】フックのランタイムが未初期化なら「不明」、初期化済みなら 0 件でも「判明済み」。
  it('keeps an uninitialized runtime unknown', () => {
    const snapshot: WorkspaceOverviewSnapshot = {
      hooks: summarizeHooks({
        v: 1,
        workspaceCwd: '/w',
        initialized: false,
        disabled: false,
        hooks: [],
        events: {},
      }),
      fetchedAt: 1,
    };
    expect(isOverviewFacetKnown(snapshot, 'hooks')).toBe(false);
    expect(
      isOverviewFacetKnown(
        {
          hooks: { initialized: true, count: 0, disabled: false },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBe(true);
  });
});

// 【補足】facet が「ACP 子プロセスが検出するもの」か「デーモン自身が答えるもの」かの分類テスト。
describe('isRuntimeDiscoveredFacet', () => {
  // 【補足】mcp / skills / hooks は ACP 子プロセスが検出（子が報告するまで不明）、
  // extensions / channels / context はデーモン側で答える（ルートが応答した時点で判明）。
  it('separates ACP-discovered facets from daemon-side ones', () => {
    expect(
      (['mcp', 'skills', 'hooks'] as const).map(isRuntimeDiscoveredFacet),
    ).toEqual([true, true, true]);
    expect(
      (['extensions', 'channels', 'context'] as const).map(
        isRuntimeDiscoveredFacet,
      ),
    ).toEqual([false, false, false]);
  });
});

// 【補足】コンテキスト（QWEN.md などのメモリファイル）facet の「判明済み」判定のテスト。
describe('context facet', () => {
  // 【補足】コンテキストは initialized: false でも「ファイル 0 件」という確定した答えとして扱う。
  // 一方、context の応答そのものが無いスナップショットは不明。
  it('treats the daemon answer for a workspace without context files as a known zero', () => {
    // The memory route is filesystem-only: `initialized: false` with no files
    // is its definitive "nothing here", not a runtime still starting.
    // メモリのルートはファイルシステムを読むだけなので、ファイル無しの `initialized: false` は
    // 「何も無い」という確定した答えであり、ランタイムが起動中という意味ではない。
    const snapshot: WorkspaceOverviewSnapshot = {
      context: { initialized: false, fileCount: 0, ruleCount: 0 },
      fetchedAt: 1,
    };
    expect(isOverviewFacetKnown(snapshot, 'context')).toBe(true);
    expect(isOverviewFacetKnown({ fetchedAt: 1 }, 'context')).toBe(false);
  });
});

// 【補足】MCP サーバー状態の要約と「問題あり」判定のテスト。
describe('summarizeMcp', () => {
  // 【補足】4 台のうち接続済み 1・失敗（status: 'error'）1・無効 1 に分類する。無効なサーバーは
  // status が error でも失敗に数えない。接続中（connecting）はどれにも数えない。
  it('separates connected, failed and disabled servers', () => {
    const summary = summarizeMcp(
      mcpStatus({
        servers: [
          server({ name: 'a', mcpStatus: 'connected' }),
          server({ name: 'b', mcpStatus: 'disconnected', status: 'error' }),
          server({ name: 'c', disabled: true, status: 'error' }),
          server({ name: 'd', mcpStatus: 'connecting' }),
        ],
      }),
    );
    expect(summary).toEqual({
      initialized: true,
      discoveryState: 'completed',
      configured: 4,
      connected: 1,
      failed: 1,
      disabled: 1,
    });
  });

  // 【補足】ACP 子プロセスが動いていないときのプレースホルダー応答は「不明」扱いで、「問題あり」にもしない。
  it('keeps the idle placeholder unknown rather than reporting zero', () => {
    const snapshot: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({ initialized: false, discoveryState: undefined }),
      ),
      fetchedAt: 1,
    };
    expect(isOverviewFacetKnown(snapshot, 'mcp')).toBe(false);
    expect(overviewFacetHasIssue(snapshot, 'mcp')).toBe(false);
  });

  // 【補足】「問題あり」判定の境界を網羅的に確認する:
  // - 失敗したサーバーがある → 問題あり
  // - 検出完了後も未接続のサーバーがある → 問題あり
  // - 検出中で接続処理中 → 問題なし
  // - 検出中で正常だがまだ未接続 → 問題なし（失敗にも数えない）
  // - 検出中でもエラーになったサーバー → すぐに問題あり
  // - 無効化されたサーバーだけ → 問題なし
  it('flags an issue when a server failed or never came up after discovery', () => {
    const failed: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({
          servers: [server({ mcpStatus: 'disconnected', status: 'error' })],
        }),
      ),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(failed, 'mcp')).toBe(true);

    const notUp: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({
          servers: [
            server({ name: 'a', mcpStatus: 'connected' }),
            server({ name: 'b', mcpStatus: 'disconnected' }),
          ],
        }),
      ),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(notUp, 'mcp')).toBe(true);

    const stillDiscovering: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({
          discoveryState: 'in_progress',
          servers: [server({ mcpStatus: 'connecting' })],
        }),
      ),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(stillDiscovering, 'mcp')).toBe(false);

    // While discovery is still running, a not-yet-connected but healthy
    // server is neither failed nor an issue.
    // 検出がまだ進行中の間は、未接続だが正常なサーバーは失敗でも問題でもない。
    const spinningUp = summarizeMcp(
      mcpStatus({
        discoveryState: 'in_progress',
        servers: [server({ mcpStatus: 'disconnected', status: 'ok' })],
      }),
    );
    expect(spinningUp.failed).toBe(0);
    expect(spinningUp.connected).toBe(0);
    expect(
      overviewFacetHasIssue({ mcp: spinningUp, fetchedAt: 1 }, 'mcp'),
    ).toBe(false);

    // A server that errored while discovery is still running is an issue
    // right away; the completed-discovery undershoot is not the only path.
    // 検出の進行中にエラーになったサーバーは即座に問題として扱う。
    // 「検出完了後に接続数が足りない」ことだけが問題の判定経路ではない。
    const crashedEarly = summarizeMcp(
      mcpStatus({
        discoveryState: 'in_progress',
        servers: [server({ status: 'error', mcpStatus: 'disconnected' })],
      }),
    );
    expect(crashedEarly.failed).toBe(1);
    expect(
      overviewFacetHasIssue({ mcp: crashedEarly, fetchedAt: 1 }, 'mcp'),
    ).toBe(true);

    const disabledOnly: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(mcpStatus({ servers: [server({ disabled: true })] })),
      fetchedAt: 1,
    };
    expect(overviewFacetHasIssue(disabledOnly, 'mcp')).toBe(false);
  });
});

// 【補足】スキル・拡張機能・チャネルの要約テスト。
describe('summarizeSkills / summarizeExtensions / summarizeChannels', () => {
  // 【補足】disabledReason を持つスキルは無効として、有効件数（enabled）から除く。
  it('counts enabled skills', () => {
    expect(
      summarizeSkills({
        v: 1,
        workspaceCwd: '/w',
        initialized: true,
        skills: [{ name: 'a' }, { name: 'b', disabledReason: 'hard' }] as never,
      }),
    ).toEqual({ initialized: true, total: 2, enabled: 1 });
  });

  // 【補足】未初期化のスキル応答は「不明」、初期化済みなら 0 件でも「判明済み」。
  it('keeps an uninitialized skills placeholder unknown', () => {
    const idle = summarizeSkills({
      v: 1,
      workspaceCwd: '/w',
      initialized: false,
      skills: [],
    });
    expect(isOverviewFacetKnown({ skills: idle, fetchedAt: 1 }, 'skills')).toBe(
      false,
    );
    expect(
      isOverviewFacetKnown(
        { skills: { initialized: true, total: 0, enabled: 0 }, fetchedAt: 1 },
        'skills',
      ),
    ).toBe(true);
  });

  // 【補足】拡張機能は実際に有効になっている（effectiveActivation === 'enabled'）ものを active に数える。
  it('counts active extensions from the projection', () => {
    expect(
      summarizeExtensions({
        v: 1,
        workspaceId: 'w',
        workspaceCwd: '/w',
        trusted: true,
        desiredGeneration: 0,
        appliedGeneration: 0,
        extensions: [
          { extensionId: 'a', effectiveActivation: 'enabled' },
          { extensionId: 'b', effectiveActivation: 'disabled' },
        ] as never,
      }),
    ).toEqual({ total: 2, active: 1 });
  });

  // 【補足】チャネルの実行状態 connected と partial（一部接続）を接続済み、error を失敗として数える。
  // 失敗が 1 つでもあれば facet に「問題あり」を立てる。stopped はどちらにも数えない。
  it('counts connected and failed channel instances', () => {
    const snapshot: DaemonChannelsSnapshot = {
      revision: '1',
      instances: {
        gh: { runtime: { state: 'connected' } },
        gl: { runtime: { state: 'partial' } },
        qq: { runtime: { state: 'error', lastError: 'boom' } },
        off: { runtime: { state: 'stopped' } },
      } as never,
    };
    expect(summarizeChannels(snapshot)).toEqual({
      configured: 4,
      connected: 2,
      failed: 1,
    });
    expect(
      overviewFacetHasIssue(
        { channels: summarizeChannels(snapshot), fetchedAt: 1 },
        'channels',
      ),
    ).toBe(true);
  });
});

// 【補足】前回のスナップショットと今回のラウンドの結果をマージする処理のテスト。
// 引数は (前回, 今回, 要求中の facet 集合, 失効させる facet 集合?)。
describe('mergeOverviewSnapshots', () => {
  // 【補足】今回 MCP が応答しなかった（一時的な失敗）場合は前回の MCP を引き継ぎ、応答したスキルは新しい値にする。
  it('keeps a facet from the previous round when the new round did not answer', () => {
    const previous: WorkspaceOverviewSnapshot = {
      mcp: {
        initialized: true,
        configured: 1,
        connected: 1,
        failed: 0,
        disabled: 0,
      },
      skills: { initialized: true, total: 3, enabled: 3 },
      fetchedAt: 1,
    };
    const next: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 4, enabled: 4 },
      fetchedAt: 2,
    };
    expect(
      mergeOverviewSnapshots(previous, next, new Set(['mcp', 'skills'])),
    ).toEqual({
      mcp: previous.mcp,
      skills: next.skills,
      fetchedAt: 2,
    });
  });

  // 【補足】今回プレースホルダー（未初期化）が返ってきたら、前回の既知の値を引き継がずに上書きして「不明」に戻す。
  it('lets a fresh idle placeholder overwrite a previously known facet', () => {
    // The ACP child died: the daemon now answers the placeholder, and the
    // chip must go back to unknown rather than freeze on the old count.
    // ACP 子プロセスが終了した: デーモンは今プレースホルダーを返しているので、
    // チップは古い件数のまま固まらず「不明」に戻らなければならない。
    const previous: WorkspaceOverviewSnapshot = {
      mcp: {
        initialized: true,
        configured: 2,
        connected: 2,
        failed: 0,
        disabled: 0,
      },
      fetchedAt: 1,
    };
    const next: WorkspaceOverviewSnapshot = {
      mcp: summarizeMcp(
        mcpStatus({ initialized: false, discoveryState: undefined }),
      ),
      fetchedAt: 2,
    };
    const merged = mergeOverviewSnapshots(previous, next, new Set(['mcp']));
    expect(merged.mcp?.initialized).toBe(false);
    expect(isOverviewFacetKnown(merged, 'mcp')).toBe(false);
  });

  // 【補足】失効対象（連続で応答が無かった）の facet は前回値を引き継がずに落とす。
  it('drops an expired facet instead of carrying it over', () => {
    const previous: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 3, enabled: 3 },
      context: { initialized: true, fileCount: 1, ruleCount: 2 },
      fetchedAt: 1,
    };
    const merged = mergeOverviewSnapshots(
      previous,
      { fetchedAt: 2 },
      new Set(['skills', 'context']),
      new Set(['context']),
    );
    expect(merged).toEqual({ skills: previous.skills, fetchedAt: 2 });
  });

  // 【補足】dropExpiredFacets は失効分だけを除く。失効が無ければ同じオブジェクトをそのまま返す（不要な再描画を防ぐ）。
  it('trims expired facets from a snapshot without touching the rest', () => {
    const snapshot: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 3, enabled: 3 },
      context: { initialized: true, fileCount: 1, ruleCount: 2 },
      fetchedAt: 5,
    };
    expect(dropExpiredFacets(snapshot, new Set(['context']))).toEqual({
      skills: snapshot.skills,
      fetchedAt: 5,
    });
    expect(dropExpiredFacets(snapshot, new Set())).toBe(snapshot);
  });

  // 【補足】要求されなくなった facet（context）は前回値があっても落とす。
  it('drops facets that are no longer requested', () => {
    const previous: WorkspaceOverviewSnapshot = {
      skills: { initialized: true, total: 3, enabled: 3 },
      context: { initialized: true, fileCount: 1, ruleCount: 2 },
      fetchedAt: 1,
    };
    expect(
      mergeOverviewSnapshots(
        previous,
        { skills: previous.skills, fetchedAt: 2 },
        new Set(['skills']),
      ),
    ).toEqual({ skills: previous.skills, fetchedAt: 2 });
  });
});

// 【補足】チップに表示する文字列への整形テスト。undefined は「不明」（チップに数値を出さない）を意味する。
describe('formatOverviewValue', () => {
  const snapshot: WorkspaceOverviewSnapshot = {
    mcp: {
      initialized: true,
      discoveryState: 'completed',
      configured: 4,
      connected: 3,
      failed: 1,
      disabled: 0,
    },
    skills: { initialized: true, total: 12, enabled: 11 },
    extensions: { total: 4, active: 4 },
    channels: { configured: 2, connected: 2, failed: 0 },
    context: { initialized: true, fileCount: 2, ruleCount: 5 },
    fetchedAt: 1,
  };

  // 【補足】MCP は「接続済み/有効台数」、チャネルは「接続済み/設定数」、スキル・拡張機能・コンテキストは件数。
  // ランタイム由来の facet が未報告なら決して "0" と表示しない。
  it('formats known facets and leaves unknown ones undefined', () => {
    expect(formatOverviewValue(snapshot, 'mcp')).toBe('3/4');
    expect(formatOverviewValue(snapshot, 'skills')).toBe('11');
    expect(formatOverviewValue(snapshot, 'extensions')).toBe('4');
    expect(formatOverviewValue(snapshot, 'channels')).toBe('2/2');
    // Context shows the file count, never the rule count or their sum.
    // コンテキストはファイル数を表示し、ルール数やその合計は表示しない。
    expect(formatOverviewValue(snapshot, 'context')).toBe('2');
    // The daemon reads context files itself: no files is a known zero.
    // コンテキストファイルはデーモン自身が読むので、ファイル無しは確定した 0。
    expect(
      formatOverviewValue(
        {
          context: { initialized: false, fileCount: 0, ruleCount: 0 },
          fetchedAt: 1,
        },
        'context',
      ),
    ).toBe('0');
    // A runtime facet that has not reported is unknown, never "0".
    // まだ報告していないランタイム由来の facet は不明であり、決して "0" ではない。
    expect(
      formatOverviewValue(
        {
          mcp: {
            initialized: false,
            configured: 0,
            connected: 0,
            failed: 0,
            disabled: 0,
          },
          fetchedAt: 1,
        },
        'mcp',
      ),
    ).toBeUndefined();
    expect(formatOverviewValue(undefined, 'mcp')).toBeUndefined();
  });

  // 【補足】MCP の分母は無効化されたサーバーを除いた台数。全台無効なら '0'、4 台中 1 台無効・2 台接続なら '2/3'。
  it('counts MCP against enabled servers only', () => {
    expect(
      formatOverviewValue(
        {
          mcp: {
            initialized: true,
            configured: 2,
            connected: 0,
            failed: 0,
            disabled: 2,
          },
          fetchedAt: 1,
        },
        'mcp',
      ),
    ).toBe('0');
    expect(
      formatOverviewValue(
        {
          mcp: {
            initialized: true,
            configured: 4,
            connected: 2,
            failed: 1,
            disabled: 1,
          },
          fetchedAt: 1,
        },
        'mcp',
      ),
    ).toBe('2/3');
  });

  // 【補足】チャネルが 1 つも無いときは '0/0' ではなく '0' と表示する。
  it('renders a workspace without channel instances as 0, not 0/0', () => {
    expect(
      formatOverviewValue(
        { channels: { configured: 0, connected: 0, failed: 0 }, fetchedAt: 1 },
        'channels',
      ),
    ).toBe('0');
  });

  // 【補足】未初期化のスキルは表示文字列も undefined（不明）。
  it('keeps an uninitialized skills placeholder unknown', () => {
    expect(
      formatOverviewValue(
        {
          skills: { initialized: false, total: 0, enabled: 0 },
          fetchedAt: 1,
        },
        'skills',
      ),
    ).toBeUndefined();
  });

  // 【補足】拡張機能は有効数と総数が違うときだけ '2/4' のように分けて表示する（同じなら件数だけ）。
  it('shows the active/total split only when they differ', () => {
    expect(
      formatOverviewValue(
        { extensions: { total: 4, active: 2 }, fetchedAt: 1 },
        'extensions',
      ),
    ).toBe('2/4');
  });

  // 【補足】フック facet（明示的に要求したときだけ表示する opt-in 項目）は件数を表示し、無効化中でも件数は出す。
  it('formats the opt-in hooks facet, including its disabled state', () => {
    expect(
      formatOverviewValue(
        {
          hooks: { initialized: true, count: 3, disabled: true },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBe('3');
    expect(
      formatOverviewValue(
        {
          hooks: { initialized: true, count: 1, disabled: false },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBe('1');
    // Hooks are opt-in: uninitialized is unknown, never zero.
    // フックは opt-in の項目: 未初期化は不明であり、決して 0 ではない。
    expect(
      formatOverviewValue(
        {
          hooks: { initialized: false, count: 0, disabled: false },
          fetchedAt: 1,
        },
        'hooks',
      ),
    ).toBeUndefined();
  });
});
