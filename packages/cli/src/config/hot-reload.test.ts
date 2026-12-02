/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  ApprovalMode,
  AuthType,
  ModelRegistry,
  type Config,
  type MCPServerConfig,
  type ModelProvidersConfig,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings, Settings } from './settings.js';
import type {
  SettingsWatcher,
  SettingsChangeListener,
} from './settingsWatcher.js';
import {
  registerMcpHotReload,
  registerModelProvidersHotReload,
  mcpServersEqual,
  mcpGatingEqual,
} from './hot-reload.js';
import {
  loadMcpApprovals,
  resetMcpApprovalsForTesting,
} from './mcpApprovals.js';
import { appEvents, AppEvent } from '../utils/events.js';

// ── Pure helpers ──────────────────────────────────────────────────────
//
// 日本語
// ── 副作用のないヘルパー ──────────────────────────────────────────────

describe('mcpServersEqual', () => {
  it('treats key-order differences as equal', () => {
    const a = { x: { command: 'a' }, y: { command: 'b' } };
    const b = { y: { command: 'b' }, x: { command: 'a' } };
    expect(mcpServersEqual(a, b)).toBe(true);
  });

  it('treats undefined and {} as equal', () => {
    expect(mcpServersEqual(undefined, {})).toBe(true);
  });

  it('detects a nested config field change', () => {
    expect(
      mcpServersEqual({ x: { command: 'a' } }, { x: { command: 'b' } }),
    ).toBe(false);
  });

  it('detects adding / removing a server', () => {
    expect(mcpServersEqual({ x: { command: 'a' } }, {})).toBe(false);
  });

  it('treats args array reorder as NOT equal (arg order is semantic)', () => {
    expect(
      mcpServersEqual(
        { x: { command: 'c', args: ['--a', '--b'] } },
        { x: { command: 'c', args: ['--b', '--a'] } },
      ),
    ).toBe(false);
  });
});

describe('mcpGatingEqual', () => {
  it('is order-insensitive across the three lists', () => {
    expect(
      mcpGatingEqual({ allowed: ['a', 'b'] }, { allowed: ['b', 'a'] }),
    ).toBe(true);
  });

  it('treats undefined and [] as equal', () => {
    expect(mcpGatingEqual({ excluded: undefined }, { excluded: [] })).toBe(
      true,
    );
  });

  it('detects a member added to any list', () => {
    expect(mcpGatingEqual({ pending: ['a'] }, { pending: ['a', 'b'] })).toBe(
      false,
    );
    expect(mcpGatingEqual({ excluded: [] }, { excluded: ['a'] })).toBe(false);
  });

  it('treats allowed absent (allow-all) and [] (deny-all) as DIFFERENT', () => {
    // For `allowed`, undefined ≠ [] — otherwise editing mcp.allowed to [] would
    // look like a no-op and the deny-all would never reconcile.
    //
    // 日本語
    // `allowed` では undefined と [] を区別する。区別しなければ mcp.allowed を [] に変えても
    // 変更なしとみなされ、すべて拒否する設定が反映されない。
    expect(mcpGatingEqual({ allowed: undefined }, { allowed: [] })).toBe(false);
    expect(mcpGatingEqual({ allowed: [] }, { allowed: [] })).toBe(true);
    expect(mcpGatingEqual({ allowed: ['a'] }, { allowed: ['a'] })).toBe(true);
    // excluded keeps undefined ≡ [] (both mean "exclude nothing").
    //
    // 日本語
    // excluded では undefined と [] は同じ。どちらも除外対象なしを示す。
    expect(mcpGatingEqual({ excluded: undefined }, { excluded: [] })).toBe(
      true,
    );
  });
});

// ── Subscriber gate branches ──────────────────────────────────────────
//
// 日本語
// ── 購読側の接続判定の分岐 ────────────────────────────────────────────

interface FakeConfigState {
  settingsMcp: Record<string, MCPServerConfig> | undefined;
  gating: { excluded?: string[]; allowed?: string[]; pending?: string[] };
  /** Startup `--allowed-mcp-server-names` upper bound (K); default undefined. （起動時の `--allowed-mcp-server-names` が定める範囲の上限（K）。既定は undefined。） */
  bootAllowed?: string[];
  approvalMode?: ApprovalMode;
  bareMode?: boolean;
  safeMode?: boolean;
}

function makeFakeConfig(cwd: string, state: FakeConfigState) {
  const reinitializeMcpServers = vi.fn(async () => {});
  const setExcludedMcpServers = vi.fn((v: string[]) => {
    state.gating.excluded = v;
  });
  const setAllowedMcpServers = vi.fn((v: string[] | undefined) => {
    state.gating.allowed = v;
  });
  const setPendingMcpServers = vi.fn((v: string[] | undefined) => {
    state.gating.pending = v;
  });
  const config = {
    getApprovalMode: () => state.approvalMode ?? ApprovalMode.DEFAULT,
    getBareMode: () => state.bareMode ?? false,
    isSafeMode: () => state.safeMode ?? false,
    getTargetDir: () => cwd,
    getSettingsMcpServers: () => state.settingsMcp,
    // Stand-in for the effective (settings + extensions + runtime) map; the
    // hot-reload listener snapshots its keys before narrowing the admission
    // lists and passes them to reinitializeMcpServers.
    //
    // 日本語
    // 有効なサーバーマップ（設定、拡張機能、ランタイムをまとめたもの）の代役。
    // 再読み込みのリスナーは接続許可リストを絞る前にキーのスナップショットを取り、
    // reinitializeMcpServers に渡す。
    getMcpServers: () => state.settingsMcp,
    getMcpGating: () => state.gating,
    // Default: no startup --allowed-mcp-server-names flag (settings fully win).
    // Individual tests override via state.bootAllowed.
    //
    // 日本語
    // 既定では起動時に --allowed-mcp-server-names を指定せず、設定がそのまま適用される。
    // 個別のテストは state.bootAllowed で上書きする。
    getCliAllowedMcpServerNames: () => state.bootAllowed,
    setExcludedMcpServers,
    setAllowedMcpServers,
    setPendingMcpServers,
    reinitializeMcpServers,
  } as unknown as Config;
  return {
    config,
    reinitializeMcpServers,
    setExcludedMcpServers,
    setAllowedMcpServers,
    setPendingMcpServers,
  };
}

describe('registerMcpHotReload', () => {
  let cwd: string;
  let listener: SettingsChangeListener;
  let watcher: SettingsWatcher;
  let unsubscribe: Mock;
  let settings: LoadedSettings;
  let merged: Settings;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hotreload-'));
    // No .mcp.json in cwd → assembleMcpServers yields only settings + topTier.
    //
    // 日本語
    // cwd に .mcp.json がないため、assembleMcpServers の結果は設定と topTier だけ。
    process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = path.join(
      cwd,
      'mcpApprovals.json',
    );
    resetMcpApprovalsForTesting();

    unsubscribe = vi.fn();
    watcher = {
      addChangeListener: vi.fn((l: SettingsChangeListener) => {
        listener = l;
        return unsubscribe;
      }),
    } as unknown as SettingsWatcher;

    merged = { mcpServers: {}, mcp: {} } as Settings;
    settings = { merged } as LoadedSettings;
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
    resetMcpApprovalsForTesting();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('returns the watcher unsubscribe fn', () => {
    const fc = makeFakeConfig(cwd, { settingsMcp: {}, gating: {} });
    const dispose = registerMcpHotReload(
      watcher,
      settings,
      fc.config,
      undefined,
    );
    expect(watcher.addChangeListener).toHaveBeenCalledOnce();
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('reconciles with the assembled map (incl. top-tier) on an mcpServers change', async () => {
    const fc = makeFakeConfig(cwd, { settingsMcp: {}, gating: {} });
    const topTier = { cliSrv: { command: 'cli' } };
    registerMcpHotReload(watcher, settings, fc.config, topTier);

    merged.mcpServers = { a: { command: 'a' } };
    await listener([]);

    expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(fc.reinitializeMcpServers).toHaveBeenCalledWith({
      a: { command: 'a' },
      cliSrv: { command: 'cli' },
    });
  });

  it('safe mode: a settings.mcpServers change does NOT smuggle local servers into the live session, only top-tier survives', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: {},
      gating: {},
      safeMode: true,
    });
    const topTier = { cliSrv: { command: 'cli' } };
    registerMcpHotReload(watcher, settings, fc.config, topTier);

    // A local settings.json edit fires while the safe-mode session is live.
    //
    // 日本語
    // 安全モードのセッションが動いている間に、ローカルの settings.json が編集される。
    merged.mcpServers = { local: { command: 'should-not-leak-in' } };
    await listener([]);

    expect(fc.reinitializeMcpServers).toHaveBeenCalledWith({
      cliSrv: { command: 'cli' },
    });
  });

  it('bare mode: a settings.mcpServers change does NOT smuggle local servers into the live session', async () => {
    // Non-empty initial state so the bare-mode-forced `{}` below is a real,
    // detectable diff (a `{} -> {}` no-op wouldn't exercise the reconcile
    // path at all).
    //
    // 日本語
    // 初期状態を空にしない。これで、下でベアモードにより `{}` に固定される値が
    // 検出可能な変更になる。`{} -> {}` では変更がないため、
    // 接続状態を反映する経路を実行できない。
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { stale: { command: 'stale' } },
      gating: {},
      bareMode: true,
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    merged.mcpServers = { local: { command: 'should-not-leak-in' } };
    await listener([]);

    expect(fc.reinitializeMcpServers).toHaveBeenCalledWith({});
  });

  it('safe mode: a settings.json mcp.allowed edit does NOT leak in and filter the caller-supplied top-tier server mid-session', async () => {
    // recomputeMcpGating reads settings.merged.mcp.allowed/excluded
    // unconditionally, with no bare/safe guard of its own — before the fix,
    // registerMcpHotReload's own bare/safe guard only covered `next` (the
    // servers map), not the gating lists computed right after it. A live
    // settings.json edit narrowing mcp.allowed during an already-running
    // safe-mode session would flow straight into setAllowedMcpServers and
    // silently filter the caller's top-tier server out of getMcpServers()
    // mid-session — the same stranded-server class of bug this PR already
    // fixes at boot, reached through the gating list's SOURCE instead of the
    // mcpServers map. Initial gating.allowed is non-empty so the edit below
    // is a real, detectable change regardless of which branch runs (bug or
    // fix) — otherwise a same-value no-op would short-circuit before either
    // branch's result is ever applied.
    //
    // 日本語
    // recomputeMcpGating は自分ではベアモードや安全モードを確認せず、
    // settings.merged.mcp.allowed と excluded を無条件に読む。
    // 修正前、registerMcpHotReload のモード判定は `next`（サーバーマップ）だけに適用し、
    // その直後に計算する接続許可リストには適用しなかった。
    // 稼働中の安全モードセッションで settings.json の mcp.allowed を狭めると、
    // そのまま setAllowedMcpServers に渡り、セッション途中に
    // 呼び出し元の最優先サーバーが通知なしに getMcpServers() から消えた。
    // サーバーを利用できなくする点は、この PR ですでに起動時に修正した不具合と同じ。
    // ここでは mcpServers マップではなく、
    // 接続判定リストの取得元を通じて起きる。初期の gating.allowed は空にせず、
    // 修正前後どちらの分岐でも下の編集が検出できるようにする。
    // そうしないと同じ値で変更なしと判定され、
    // どちらの結果も適用される前に処理が終わる。
    const fc = makeFakeConfig(cwd, {
      settingsMcp: {},
      gating: { allowed: ['probe'] },
      safeMode: true,
    });
    const topTier = { probe: { command: 'probe' } };
    registerMcpHotReload(watcher, settings, fc.config, topTier);

    merged.mcp = { allowed: ['some-other-server'] };
    await listener([]);

    // No --allowed-mcp-server-names flag at startup (bootAllowed undefined)
    // ⇒ the fixed path applies `undefined` (allow-all, i.e. only the
    // never-gated top-tier map matters); the buggy path would instead pass
    // through the settings-sourced ['some-other-server'], excluding `probe`.
    //
    // 日本語
    // 起動時の --allowed-mcp-server-names がないため bootAllowed は undefined。
    // 修正済みの経路は `undefined`（全許可）を適用する。関係するのは
    // 承認不要の最優先サーバーマップだけ。修正前の経路では設定由来の
    // ['some-other-server'] を渡し、`probe` が除外される。
    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith(undefined);
  });

  it('bare mode: a settings.json mcp.allowed edit does NOT leak in and filter the caller-supplied top-tier server mid-session', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: {},
      gating: { allowed: ['probe'] },
      bareMode: true,
    });
    const topTier = { probe: { command: 'probe' } };
    registerMcpHotReload(watcher, settings, fc.config, topTier);

    merged.mcp = { allowed: ['some-other-server'] };
    await listener([]);

    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith(undefined);
  });

  it('reconciles on an admission-list-only change (mcp.excluded), servers unchanged', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: {},
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    // Same servers, but a newly-excluded one.
    //
    // 日本語
    // サーバーは同じだが、新たに除外するサーバーがある。
    merged.mcpServers = { a: { command: 'a' } };
    merged.mcp = { excluded: ['a'] };
    await listener([]);

    expect(fc.setExcludedMcpServers).toHaveBeenCalledWith(['a']);
    expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
    // Admission lists are pushed BEFORE reconcile.
    //
    // 日本語
    // 接続許可リストを、接続状態の反映処理より先に渡す。
    expect(fc.setExcludedMcpServers.mock.invocationCallOrder[0]).toBeLessThan(
      fc.reinitializeMcpServers.mock.invocationCallOrder[0],
    );
  });

  // ── H: mcp.allowed [] semantics ──────────────────────────────────────
  //
  // 日本語
  // ── H: mcp.allowed [] の意味 ─────────────────────────────────────────
  it('H: an explicit mcp.allowed [] is preserved as deny-all (not collapsed to undefined)', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: {}, // allow-all before（変更前はすべて許可。）
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    merged.mcpServers = { a: { command: 'a' } };
    merged.mcp = { allowed: [] }; // deny all（すべて拒否。）
    await listener([]);

    // Reconcile fires (absent → [] is a real change) and [] is pushed through.
    //
    // 日本語
    // 未指定から [] への変更を検出して接続状態を反映し、[] をそのまま渡す。
    expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith([]);
  });

  // ── K: startup --allowed-mcp-server-names as an upper bound ───────────
  //
  // 日本語
  // ── K: 起動時の --allowed-mcp-server-names で指定した範囲の上限 ────────
  it('K: with the startup flag and no settings allow-list, applies the flag in full', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: {},
      bootAllowed: ['a', 'b'],
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    merged.mcpServers = { a: { command: 'a' } };
    merged.mcp = {}; // no settings allow-list（設定の許可リストなし。）
    await listener([]);

    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith(['a', 'b']);
  });

  it('K: a settings allow-list is capped to the startup flag (cannot widen beyond it)', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: {},
      bootAllowed: ['a', 'b'],
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    merged.mcpServers = {
      a: { command: 'a' },
      b: { command: 'b' },
      c: { command: 'c' },
    };
    merged.mcp = { allowed: ['a', 'b', 'c'] }; // tries to widen to c（c を含めるよう許可範囲を広げようとする。）
    await listener([]);

    // `c` is outside the launch bound → dropped.
    //
    // 日本語
    // `c` は起動時に定めた範囲の外なので除外する。
    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith(['a', 'b']);
  });

  it('K: a settings allow-list may narrow within the startup flag', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: {},
      bootAllowed: ['a', 'b'],
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    merged.mcpServers = { a: { command: 'a' }, b: { command: 'b' } };
    merged.mcp = { allowed: ['a'] };
    await listener([]);

    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith(['a']);
  });

  it('K: without the startup flag, the settings allow-list wins unbounded', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: {},
      // no bootAllowed
      //
      // 日本語
      // bootAllowed なし。
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    merged.mcpServers = { a: { command: 'a' }, x: { command: 'x' } };
    merged.mcp = { allowed: ['x'] };
    await listener([]);

    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith(['x']);
  });

  it('does NOT reconcile when neither servers nor admission lists changed', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: {},
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    merged.mcpServers = { a: { command: 'a' } };
    merged.mcp = {};
    await listener([]);

    expect(fc.reinitializeMcpServers).not.toHaveBeenCalled();
    expect(fc.setExcludedMcpServers).not.toHaveBeenCalled();
  });

  it('recomputes admission lists from current settings, not the startup CLI allowlist', async () => {
    // Pre-image gating mimics a session started with --allowed-mcp-server-names=a.
    //
    // 日本語
    // 変更前の接続判定は、--allowed-mcp-server-names=a で起動したセッションを再現する。
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: { allowed: ['a'] },
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    // Runtime settings widen the allow-list to include b.
    //
    // 日本語
    // 実行時の設定が許可リストを広げ、b を含める。
    merged.mcpServers = { a: { command: 'a' }, b: { command: 'b' } };
    merged.mcp = { allowed: ['a', 'b'] };
    await listener([]);

    // Settings win: b is now allowed (not pinned to the boot allowlist).
    //
    // 日本語
    // 設定が優先され、b が許可される。起動時の許可リストには固定されない。
    expect(fc.setAllowedMcpServers).toHaveBeenCalledWith(['a', 'b']);
    expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
  });

  // CHARACTERIZATION, not a contract: `--disable-mcp-server` populates the
  // exclude set at boot only, and `recomputeMcpGating` has no launch-flag
  // input for it — unlike `cliAllowedMcpServerNames` on the allow side above.
  // Pinned so the gap stays visible; the durable fix is #14009.
  //
  // 日本語
  // 現在の動作を確認する。`--disable-mcp-server` が除外集合に追加するのは起動時だけ。
  // 許可側の `cliAllowedMcpServerNames` と異なり、`recomputeMcpGating` には
  // このフラグの入力がない。
  // 対応漏れを検出できるように現状を検証している。恒久対応は #14009。
  it('CHARACTERIZATION: a settings edit drops a boot --disable-mcp-server exclusion', async () => {
    // Pre-image gating mimics `qwen --disable-mcp-server a`: boot populated the
    // exclude set while settings carry no `mcp.excluded` at all.
    //
    // 日本語
    // 変更前の接続判定は `qwen --disable-mcp-server a` を再現する。
    // 起動処理が除外集合を設定する一方、設定に `mcp.excluded` はない。
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { a: { command: 'a' } },
      gating: { excluded: ['a'] },
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    // Nothing MCP-relevant changed, yet the edit still reconciles — purely
    // because the boot exclusion is not preserved.
    //
    // 日本語
    // MCP に関する設定は変わっていないが、接続状態の更新は実行される。
    // 起動時の除外設定が保持されないことだけが理由。
    merged.mcpServers = { a: { command: 'a' } };
    await listener([]);

    expect(fc.setExcludedMcpServers).toHaveBeenCalledWith([]);
    expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
  });

  it('emits McpPendingApprovalChanged when a gated server becomes newly pending', async () => {
    const fc = makeFakeConfig(cwd, { settingsMcp: {}, gating: {} });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    const spy = vi.fn();
    appEvents.on(AppEvent.McpPendingApprovalChanged, spy);
    try {
      // A workspace-scoped (gated) server with no stored approval → pending.
      //
      // 日本語
      // 承認対象のワークスペーススコープのサーバーで、承認が保存されていなければ保留になる。
      merged.mcpServers = { ws: { command: 'ws', scope: 'workspace' } };
      await listener([]);

      expect(fc.setPendingMcpServers).toHaveBeenCalledWith(['ws']);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      appEvents.off(AppEvent.McpPendingApprovalChanged, spy);
    }
  });

  it('does NOT emit McpPendingApprovalChanged for a non-gated server change', async () => {
    const fc = makeFakeConfig(cwd, { settingsMcp: {}, gating: {} });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    const spy = vi.fn();
    appEvents.on(AppEvent.McpPendingApprovalChanged, spy);
    try {
      // User-scoped (scope unset) server is never gated → never pending.
      //
      // 日本語
      // scope がないユーザースコープのサーバーは承認不要のため保留にならない。
      merged.mcpServers = { a: { command: 'a' } };
      await listener([]);

      expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      appEvents.off(AppEvent.McpPendingApprovalChanged, spy);
    }
  });

  it('surfaces a user-visible LogError when reconcile throws', async () => {
    const fc = makeFakeConfig(cwd, { settingsMcp: {}, gating: {} });
    fc.reinitializeMcpServers.mockRejectedValueOnce(
      new Error('reconcile boom'),
    );
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    const spy = vi.fn();
    appEvents.on(AppEvent.LogError, spy);
    try {
      merged.mcpServers = { a: { command: 'a' } };
      // The listener swallows the reconcile error (one bad reload must not crash
      // the watcher) but must NOT do so silently.
      //
      // 日本語
      // リスナーは、1 回の再読み込み失敗で監視を停止させないよう、更新処理のエラーを捕捉する。
      // ただしエラーを隠してはいけない。
      await listener([]);

      expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
      expect(spy).toHaveBeenCalledOnce();
      // Concise, user-facing message — not a raw stack.
      //
      // 日本語
      // 生のスタックではなく、ユーザー向けに簡潔なメッセージを出す。
      expect(String(spy.mock.calls[0][0])).toMatch(
        /Failed to reload MCP server settings/,
      );
    } finally {
      appEvents.off(AppEvent.LogError, spy);
    }
  });

  // Regression for review issue #6: a previously *rejected* gated server is
  // still listed in `pending` (rejected ⇒ `!== 'approved'`), so a name-diff of
  // the pending set would treat a subsequent config edit as "not newly pending"
  // and fail to re-prompt. The strict-`pending` promptable check must re-emit.
  //
  // 日本語
  // レビュー指摘 #6 の回帰テスト。以前拒否した承認対象のサーバーも
  // `pending` に含まれる（拒否は `!== 'approved'`）。
  // 保留集合を名前だけで比較すると、その後に設定が変わっても新たな保留と判定されず、
  // 確認を求めない。改めて確認できるよう、厳密に `pending` の状態を通知する必要がある。
  it('re-emits when an edit invalidates a previously rejected gated server', async () => {
    // Prior reconcile listed ws in pending (because it was rejected).
    //
    // 日本語
    // 以前の更新では、拒否されていた ws が pending の一覧に載った。
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { ws: { command: 'ws', scope: 'workspace' } },
      gating: { pending: ['ws'] },
    });
    // The rejection is bound to ws's OLD config hash.
    //
    // 日本語
    // 拒否の判断は ws の変更前の設定ハッシュに結び付く。
    await loadMcpApprovals().setState(
      cwd,
      'ws',
      { command: 'ws', scope: 'workspace' },
      'rejected',
    );
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    const spy = vi.fn();
    appEvents.on(AppEvent.McpPendingApprovalChanged, spy);
    try {
      // Edit changes the config → hash no longer matches the rejection →
      // strictly `pending` again → must re-prompt.
      //
      // 日本語
      // 編集で設定が変わり、ハッシュが以前の拒否と一致しなくなる。
      // 状態が再び厳密に `pending` になるので、改めて確認を求める必要がある。
      merged.mcpServers = { ws: { command: 'ws-v2', scope: 'workspace' } };
      await listener([]);

      expect(spy).toHaveBeenCalledOnce();
    } finally {
      appEvents.off(AppEvent.McpPendingApprovalChanged, spy);
    }
  });

  it('does NOT re-emit for an unrelated edit while a server stays rejected', async () => {
    const ws: MCPServerConfig = { command: 'ws', scope: 'workspace' };
    const fc = makeFakeConfig(cwd, {
      settingsMcp: { ws },
      gating: { pending: ['ws'] },
    });
    // ws rejected at its CURRENT config hash → stays rejected, not promptable.
    //
    // 日本語
    // ws は現在の設定ハッシュに対して拒否されているので、拒否のままで確認対象にはならない。
    await loadMcpApprovals().setState(cwd, 'ws', ws, 'rejected');
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    const spy = vi.fn();
    appEvents.on(AppEvent.McpPendingApprovalChanged, spy);
    try {
      // Unrelated admission-list change; ws config itself is unchanged.
      //
      // 日本語
      // 接続許可リストの無関係な変更。ws の設定自体は変わっていない。
      merged.mcpServers = { ws };
      merged.mcp = { excluded: ['other'] };
      await listener([]);

      expect(fc.reinitializeMcpServers).toHaveBeenCalledOnce();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      appEvents.off(AppEvent.McpPendingApprovalChanged, spy);
    }
  });

  it('YOLO: does not compute pending or emit McpPendingApprovalChanged for gated servers', async () => {
    const fc = makeFakeConfig(cwd, {
      settingsMcp: {},
      gating: {},
      approvalMode: ApprovalMode.YOLO,
    });
    registerMcpHotReload(watcher, settings, fc.config, undefined);

    const spy = vi.fn();
    appEvents.on(AppEvent.McpPendingApprovalChanged, spy);
    try {
      // A workspace-scoped (gated) server with no stored approval would
      // normally be pending — but YOLO skips gating entirely.
      //
      // 日本語
      // 承認が保存されていないワークスペーススコープのサーバーは通常は承認待ちだが、
      // YOLO では承認の判定をすべて省く。
      merged.mcpServers = { ws: { command: 'ws', scope: 'workspace' } };
      await listener([]);

      expect(fc.setPendingMcpServers).toHaveBeenCalledWith(undefined);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      appEvents.off(AppEvent.McpPendingApprovalChanged, spy);
    }
  });
});

// ── modelProviders hot-reload (#10568) ────────────────────────────────
//
// 日本語
// ── modelProviders のホットリロード（#10568）─────────────────────────

describe('registerModelProvidersHotReload', () => {
  let listener: SettingsChangeListener;
  let watcher: SettingsWatcher;
  let unsubscribe: Mock;
  let settings: LoadedSettings;
  let merged: Settings;
  let reloadModelProvidersConfig: Mock;
  let refreshAuth: Mock;
  let config: Config;
  /** The registry's APPLIED providers config (what the gate diffs against). （レジストリに適用済みのプロバイダー設定。更新の判定ではこれと比較する。） */
  let applied: ModelProvidersConfig | undefined;
  function makeModelConfig(initialApplied?: ModelProvidersConfig): void {
    applied = initialApplied;
    reloadModelProvidersConfig = vi.fn((next?: ModelProvidersConfig) => {
      applied = next;
    });
    refreshAuth = vi.fn(async () => {});
    config = {
      reloadModelProvidersConfig,
      refreshAuth,
      getAuthType: () => AuthType.USE_OPENAI,
      getModelProvidersConfig: () => applied,
    } as unknown as Config;
  }

  beforeEach(() => {
    unsubscribe = vi.fn();
    watcher = {
      addChangeListener: vi.fn((l: SettingsChangeListener) => {
        listener = l;
        return unsubscribe;
      }),
    } as unknown as SettingsWatcher;

    merged = {} as Settings;
    settings = { merged } as LoadedSettings;
    makeModelConfig(undefined);
  });

  it('returns the watcher unsubscribe fn', () => {
    const dispose = registerModelProvidersHotReload(watcher, settings, config);
    expect(watcher.addChangeListener).toHaveBeenCalledOnce();
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('reloads the registry with the merged modelProviders on change', async () => {
    registerModelProvidersHotReload(watcher, settings, config);

    merged.modelProviders = {
      openai: [{ id: 'gpt-new', baseUrl: 'https://example.com' }],
    } as ModelProvidersConfig;
    await listener([]);

    // providerProtocol is boot-frozen (requiresRestart), so it must NOT be
    // passed — reloadModels preserves the existing protocol map.
    //
    // 日本語
    // providerProtocol は起動時に固定される（requiresRestart）ため、
    // 渡してはいけない。reloadModels は既存のプロトコルマップを保持する。
    expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
    expect(reloadModelProvidersConfig).toHaveBeenCalledWith(
      merged.modelProviders,
    );
    expect(refreshAuth).toHaveBeenCalledOnce();
    // Watcher-triggered refresh must never start an interactive auth flow:
    // the second argument makes QWEN_OAUTH require cached credentials, so
    // unavailable credentials reject into the listener's catch (debug-logged,
    // retried on later events) instead of prompting a device-auth mid-session.
    //
    // 日本語
    // 監視処理が認証情報を更新するときは、対話的な認証を開始してはいけない。
    // 第 2 引数により、QWEN_OAUTH ではキャッシュ済みの認証情報を必須にする。
    // 認証情報が使えなければリスナーの catch に届く。デバッグログに出し、後のイベントで再試行する。
    // これにより、セッション中にデバイス認証を求めない。
    expect(refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI, true);
  });

  it('skips the reload when an unrelated settings key changed', async () => {
    merged.modelProviders = {
      openai: [{ id: 'gpt-x', baseUrl: 'https://x' }],
    } as ModelProvidersConfig;
    // Boot already applied the boot-time providers.
    //
    // 日本語
    // 起動時にその時点のプロバイダー設定を適用済み。
    makeModelConfig(merged.modelProviders);
    registerModelProvidersHotReload(watcher, settings, config);

    (merged as Settings & { theme?: string }).theme = 'dark';
    await listener([]);

    expect(reloadModelProvidersConfig).not.toHaveBeenCalled();
    expect(refreshAuth).not.toHaveBeenCalled();
  });

  it('treats absent and {} modelProviders as unchanged', async () => {
    registerModelProvidersHotReload(watcher, settings, config);

    merged.modelProviders = {} as ModelProvidersConfig;
    await listener([]);

    expect(reloadModelProvidersConfig).not.toHaveBeenCalled();
    expect(refreshAuth).not.toHaveBeenCalled();
  });

  it('does not re-reload the same snapshot on repeat events', async () => {
    registerModelProvidersHotReload(watcher, settings, config);

    merged.modelProviders = {
      openai: [{ id: 'gpt-x', baseUrl: 'https://x' }],
    } as ModelProvidersConfig;
    await listener([]);
    await listener([]);

    expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
    expect(refreshAuth).toHaveBeenCalledOnce();
  });

  it('retries a throwing reload on the next event', async () => {
    registerModelProvidersHotReload(watcher, settings, config);
    reloadModelProvidersConfig.mockImplementationOnce(() => {
      throw new Error('rebuild failed');
    });

    merged.modelProviders = {
      openai: [{ id: 'gpt-x', baseUrl: 'https://x' }],
    } as ModelProvidersConfig;
    await listener([]);

    await listener([]);
    expect(reloadModelProvidersConfig).toHaveBeenCalledTimes(2);
    expect(reloadModelProvidersConfig).toHaveBeenLastCalledWith(
      merged.modelProviders,
    );
    expect(refreshAuth).toHaveBeenCalledOnce();
  });

  it('keeps the registry usable after an invalid API edit and applies its correction', async () => {
    const original: ModelProvidersConfig = {
      openai: [
        { id: 'gpt-model', wireApi: 'responses', envKey: 'RESPONSES_KEY' },
      ],
    };
    const registry = new ModelRegistry(original);
    merged.modelProviders = original;
    config = {
      reloadModelProvidersConfig: (next?: ModelProvidersConfig) =>
        registry.reloadModels(next),
      getModelProvidersConfig: () => registry.getModelProvidersConfig(),
      getAuthType: () => AuthType.USE_OPENAI_RESPONSES,
      refreshAuth,
    } as unknown as Config;
    registerModelProvidersHotReload(watcher, settings, config);

    merged.modelProviders = {
      openai: [{ id: 'gpt-model', wireApi: 'invalid' }],
    } as unknown as ModelProvidersConfig;
    await listener([]);

    expect(
      registry.getModel(AuthType.USE_OPENAI_RESPONSES, 'gpt-model')?.envKey,
    ).toBe('RESPONSES_KEY');
    expect(registry.getModelProvidersConfig()).toEqual(original);
    expect(refreshAuth).not.toHaveBeenCalled();

    merged.modelProviders = {
      openai: [
        { id: 'gpt-model', wireApi: 'responses', envKey: 'UPDATED_KEY' },
      ],
    };
    await listener([]);

    expect(
      registry.getModel(AuthType.USE_OPENAI_RESPONSES, 'gpt-model')?.envKey,
    ).toBe('UPDATED_KEY');
    expect(refreshAuth).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
      true,
    );
  });

  it('refreshes the current API without selecting a changed API route', async () => {
    const original: ModelProvidersConfig = {
      openai: [{ id: 'gpt-model', wireApi: 'responses' }],
    };
    const registry = new ModelRegistry(original);
    merged.modelProviders = original;
    config = {
      reloadModelProvidersConfig: (next?: ModelProvidersConfig) =>
        registry.reloadModels(next),
      getModelProvidersConfig: () => registry.getModelProvidersConfig(),
      getAuthType: () => AuthType.USE_OPENAI_RESPONSES,
      refreshAuth,
    } as unknown as Config;
    registerModelProvidersHotReload(watcher, settings, config);

    merged.modelProviders = {
      openai: [{ id: 'gpt-model', wireApi: 'chat-completions' }],
    };
    await listener([]);

    expect(
      registry.getModel(AuthType.USE_OPENAI_RESPONSES, 'gpt-model'),
    ).toBeUndefined();
    expect(registry.getModel(AuthType.USE_OPENAI, 'gpt-model')).toBeDefined();
    expect(refreshAuth).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
      true,
    );
  });

  // R14-7: against the real `Config.refreshAuth`, refreshing the OLD route
  // after a `wireApi` flip rejects (the registry moved the model to the other
  // route). The listener deliberately does not switch routes for a running
  // session, so the only thing it can do is tell the user — and until now it
  // only did so on the `--debug` channel.
  //
  // 日本語
  // R14-7。実際の `Config.refreshAuth` では、`wireApi` の切り替え後に
  // 旧経路での更新が拒否される。レジストリがモデルを別の経路へ移したため。
  // リスナーは意図的に実行中のセッションの経路を変更しないので、
  // できるのはユーザーへの通知だけ。従来の通知先は
  // `--debug` の経路に限られていた。
  it('surfaces a user-visible LogError when refreshAuth rejects after a wireApi route flip', async () => {
    const original: ModelProvidersConfig = {
      openai: [{ id: 'gpt-model', wireApi: 'responses' }],
    };
    const registry = new ModelRegistry(original);
    merged.modelProviders = original;
    const routeGone = new Error(
      "Model 'gpt-model' is no longer configured for authType 'openai-responses'. Select an available model.",
    );
    refreshAuth.mockRejectedValueOnce(routeGone);
    config = {
      reloadModelProvidersConfig: (next?: ModelProvidersConfig) =>
        registry.reloadModels(next),
      getModelProvidersConfig: () => registry.getModelProvidersConfig(),
      getAuthType: () => AuthType.USE_OPENAI_RESPONSES,
      refreshAuth,
    } as unknown as Config;
    registerModelProvidersHotReload(watcher, settings, config);

    const spy = vi.fn();
    appEvents.on(AppEvent.LogError, spy);
    try {
      merged.modelProviders = {
        openai: [{ id: 'gpt-model', wireApi: 'chat-completions' }],
      };
      await listener([]);

      // Still the old route — no auto-resolution / silent API switch.
      //
      // 日本語
      // 旧経路のまま。自動解決も、通知なしの API の切り替えも行わない。
      expect(refreshAuth).toHaveBeenCalledWith(
        AuthType.USE_OPENAI_RESPONSES,
        true,
      );
      expect(spy).toHaveBeenCalledOnce();
      const message = String(spy.mock.calls[0][0]);
      // Carries the real cause and tells the user how to recover.
      //
      // 日本語
      // 実際の原因を伝え、ユーザーが復旧する方法を示す。
      expect(message).toContain(routeGone.message);
      expect(message).toContain('/model');
    } finally {
      appEvents.off(AppEvent.LogError, spy);
    }
  });

  it('does not repeat the LogError while the refreshAuth retry stays latched', async () => {
    const original: ModelProvidersConfig = {
      openai: [{ id: 'gpt-model', wireApi: 'responses' }],
    };
    const registry = new ModelRegistry(original);
    merged.modelProviders = original;
    const routeGone = new Error(
      "Model 'gpt-model' is no longer configured for authType 'openai-responses'. Select an available model.",
    );
    // The throw condition is stable: every retry rejects the same way.
    //
    // 日本語
    // 例外の条件は変化せず、何度再試行しても同じように拒否する。
    refreshAuth.mockRejectedValue(routeGone);
    config = {
      reloadModelProvidersConfig: (next?: ModelProvidersConfig) =>
        registry.reloadModels(next),
      getModelProvidersConfig: () => registry.getModelProvidersConfig(),
      getAuthType: () => AuthType.USE_OPENAI_RESPONSES,
      refreshAuth,
    } as unknown as Config;
    registerModelProvidersHotReload(watcher, settings, config);

    const spy = vi.fn();
    appEvents.on(AppEvent.LogError, spy);
    try {
      merged.modelProviders = {
        openai: [{ id: 'gpt-model', wireApi: 'chat-completions' }],
      };
      await listener([]);
      expect(spy).toHaveBeenCalledOnce();

      // An unrelated edit (same modelProviders snapshot) re-enters reconcile
      // via the retry latch and rejects again — must not spam the user.
      //
      // 日本語
      // modelProviders のスナップショットを変えない無関係な編集でも、再試行用のフラグにより
      // 再度反映を試みて拒否される。そのたびにユーザーへ通知してはいけない。
      (merged as Settings & { theme?: string }).theme = 'dark';
      await listener([]);
      await listener([]);

      expect(refreshAuth).toHaveBeenCalledTimes(3);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      appEvents.off(AppEvent.LogError, spy);
    }
  });

  it('emits the LogError again for a fresh failure after a successful retry cleared the latch', async () => {
    registerModelProvidersHotReload(watcher, settings, config);
    refreshAuth
      .mockRejectedValueOnce(new Error('first failure'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('second failure'));

    const spy = vi.fn();
    appEvents.on(AppEvent.LogError, spy);
    try {
      merged.modelProviders = {
        openai: [{ id: 'gpt-x', baseUrl: 'https://x' }],
      } as ModelProvidersConfig;
      await listener([]);
      expect(spy).toHaveBeenCalledOnce();
      expect(String(spy.mock.calls[0][0])).toContain('first failure');

      // Retry succeeds on the same snapshot → latch clears, nothing emitted.
      //
      // 日本語
      // 同じスナップショットでの再試行が成功すれば、フラグを消し、通知は出さない。
      await listener([]);
      expect(refreshAuth).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledOnce();

      // A new modelProviders edit fails afresh → a new episode, emit again.
      //
      // 日本語
      // 新しい modelProviders の変更で再び失敗したら、新規の失敗として改めて通知する。
      merged.modelProviders = {
        openai: [{ id: 'gpt-y', baseUrl: 'https://y' }],
      } as ModelProvidersConfig;
      await listener([]);
      expect(refreshAuth).toHaveBeenCalledTimes(3);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(String(spy.mock.calls[1][0])).toContain('second failure');
    } finally {
      appEvents.off(AppEvent.LogError, spy);
    }
  });

  it('retries only refreshAuth on later unchanged events after it failed once', async () => {
    registerModelProvidersHotReload(watcher, settings, config);
    refreshAuth
      .mockRejectedValueOnce(new Error('transient token blip'))
      .mockRejectedValueOnce(new Error('still flaky'));

    merged.modelProviders = {
      openai: [{ id: 'gpt-x', baseUrl: 'https://x' }],
    } as ModelProvidersConfig;
    await listener([]);

    expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
    expect(refreshAuth).toHaveBeenCalledOnce();

    // Same snapshot again: retry only refreshAuth, never the registry reload.
    //
    // 日本語
    // もう一度同じスナップショットなので、refreshAuth だけを再試行する。レジストリは再読み込みしない。
    await listener([]);
    expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
    expect(refreshAuth).toHaveBeenCalledTimes(2);

    // A successful retry clears the flag.
    //
    // 日本語
    // 再試行に成功するとフラグが消える。
    await listener([]);
    await listener([]);
    expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
    expect(refreshAuth).toHaveBeenCalledTimes(3);
  });

  it('reloads after an out-of-band registry rewrite desynced applied state', async () => {
    const bootProviders = {
      openai: [{ id: 'gpt-a', baseUrl: 'https://a' }],
    } as ModelProvidersConfig;
    merged.modelProviders = bootProviders;
    makeModelConfig(bootProviders);
    registerModelProvidersHotReload(watcher, settings, config);

    // Provider-template / ACP flow: settings.setValue updates merged without
    // a watcher event (self-write), then reloads the registry out-of-band.
    //
    // 日本語
    // プロバイダーのテンプレートや ACP の経路では、settings.setValue がマージ済み設定を更新し、
    // 自分で書いた変更なので監視イベントを出さず、監視処理とは別にレジストリを読み直す。
    const outOfBand = {
      openai: [{ id: 'gpt-b', baseUrl: 'https://b' }],
    } as ModelProvidersConfig;
    merged.modelProviders = outOfBand;
    applied = outOfBand;

    // User hand-edits settings.json back to the boot value.
    //
    // 日本語
    // ユーザーが settings.json を手で編集して、起動時の値に戻す。
    merged.modelProviders = bootProviders;
    await listener([]);

    // The gate diffs against APPLIED state, so the edit is not skipped even
    // though it equals an earlier value.
    //
    // 日本語
    // 判定は適用済みの状態と比較する。以前の値と同じでも、
    // この編集はスキップしない。
    expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
    expect(reloadModelProvidersConfig).toHaveBeenCalledWith(bootProviders);
    expect(refreshAuth).toHaveBeenCalledOnce();
  });

  it('reconciles once at registration for edits that landed before the listener attached', async () => {
    const bootProviders = {
      openai: [{ id: 'gpt-a', baseUrl: 'https://a' }],
    } as ModelProvidersConfig;
    makeModelConfig(bootProviders);
    // An edit refreshed settings.merged during the loadCliConfig window,
    // before any listener existed.
    //
    // 日本語
    // まだリスナーのない loadCliConfig の処理中に編集が届き、
    // settings.merged が更新された。
    merged.modelProviders = {
      openai: [{ id: 'gpt-b', baseUrl: 'https://b' }],
    } as ModelProvidersConfig;

    registerModelProvidersHotReload(watcher, settings, config);
    await Promise.resolve();

    expect(reloadModelProvidersConfig).toHaveBeenCalledOnce();
    expect(reloadModelProvidersConfig).toHaveBeenCalledWith(
      merged.modelProviders,
    );
    expect(refreshAuth).toHaveBeenCalledOnce();
  });
});
