/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hooks-listing.ts の buildHooksListing()（/hooks ダイアログや
// ACP のフック一覧応答が使う「設定済みフックの表示用一覧」を作る関数）のユニットテスト。
// 検証の柱は次のとおり:
//   1. フック種別（command/http/function/prompt）ごとの表示テキスト・属性の平坦化
//   2. レジストリ行とセッション行（SessionHooksManager）の並びと origin の区別
//   3. enabled / disabledReason の判定順（bareMode > safeMode > disableAllHooks > 信頼 > 承認 > 個別スイッチ）
//   4. フックシステムが無い場合（disableAllHooks 時）に settings から直接一覧を作る経路
// Config は makeConfig() で必要メソッドだけを vi.fn() でモックし、レジストリが関わるケースは
// 本物の HookRegistry を使って「レジストリと一覧の挙動が一致すること」を確かめている。
import { describe, it, expect, vi } from 'vitest';
import { buildHooksListing, type HooksListingConfig } from './hooks-listing.js';
import { HookRegistry, type HookRegistryEntry } from './hookRegistry.js';
import { SessionHooksManager } from './sessionHooksManager.js';
import type { HookSystem } from './hookSystem.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  type HookConfig,
  type HookDefinition,
} from './types.js';

const SESSION_ID = 'session-1';

// 【補足】レジストリエントリ（HookRegistryEntry）を簡潔に作るヘルパー。既定はユーザー設定由来・
// PreToolUse・有効。overrides のスプレッド（...）で必要な項目だけ上書きする。
function entry(
  config: HookConfig,
  overrides: Partial<HookRegistryEntry> = {},
): HookRegistryEntry {
  return {
    config,
    source: HooksConfigSource.User,
    eventName: HookEventName.PreToolUse,
    enabled: true,
    ...overrides,
  };
}

// 【補足】HooksListingConfig のモックを作るヘルパー。各ゲッターを vi.fn().mockReturnValue() で
// 固定値を返すようにする。hookSystem: false を渡すと getHookSystem() が undefined を返し、
// 「フックシステム未生成（disableAllHooks 時など）」の経路をテストできる。
// `as unknown as X` は型を強制的に変換する二段キャスト（テスト用に部分的なオブジェクトを渡すため）。
function makeConfig(options: {
  entries?: () => HookRegistryEntry[];
  session?: SessionHooksManager;
  sessionId?: string;
  hookSystem?: false;
  disableAll?: boolean;
  safeMode?: boolean;
  bareMode?: boolean;
  trusted?: boolean;
  explicitlyTrusted?: boolean;
  systemHooks?: Record<string, unknown>;
  userHooks?: Record<string, unknown>;
  projectHooks?: Record<string, unknown>;
  withheldProjectHooks?: Record<string, unknown>;
  trustWithheldProjectHooks?: Record<string, unknown>;
  rejected?: boolean;
  extensions?: Array<{ isActive: boolean; hooks?: Record<string, unknown> }>;
}): HooksListingConfig {
  const session = options.session ?? new SessionHooksManager();
  const hookSystem = {
    getAllHooks: () => options.entries?.() ?? [],
    getSessionHooksManager: () => session,
  } as unknown as HookSystem;
  return {
    getHookSystem: vi
      .fn()
      .mockReturnValue(options.hookSystem === false ? undefined : hookSystem),
    getDisableAllHooks: vi.fn().mockReturnValue(options.disableAll ?? false),
    isSafeMode: vi.fn().mockReturnValue(options.safeMode ?? false),
    getBareMode: vi.fn().mockReturnValue(options.bareMode ?? false),
    getSessionId: vi.fn().mockReturnValue(options.sessionId ?? SESSION_ID),
    isTrustedFolder: vi.fn().mockReturnValue(options.trusted ?? true),
    isExplicitlyTrustedFolder: vi
      .fn()
      .mockReturnValue(options.explicitlyTrusted ?? options.trusted ?? true),
    getSystemHooks: vi.fn().mockReturnValue(options.systemHooks),
    getUserHooks: vi.fn().mockReturnValue(options.userHooks),
    getProjectHooks: vi.fn().mockReturnValue(options.projectHooks),
    getWithheldProjectHooks: vi
      .fn()
      .mockReturnValue(options.withheldProjectHooks),
    getTrustWithheldProjectHooks: vi
      .fn()
      .mockReturnValue(options.trustWithheldProjectHooks),
    isProjectHooksRejected: vi.fn().mockReturnValue(options.rejected ?? false),
    getExtensions: vi.fn().mockReturnValue(options.extensions ?? []),
  } as unknown as HooksListingConfig;
}

/** Registry entries produced by the real registry from user settings. （ユーザー設定から本物のレジストリが生成したエントリ） */
// 【補足】モックではなく本物の HookRegistry を initialize() して返す。一覧側の重複除去などが
// レジストリと同じ結果になることを比較するために使う。
async function registryEntries(
  userHooks: Record<string, unknown>,
): Promise<HookRegistry> {
  const registry = new HookRegistry({
    getProjectRoot: () => '/project',
    isTrustedFolder: () => true,
    getSystemHooks: () => undefined,
    getUserHooks: () => userHooks,
    getProjectHooks: () => undefined,
    getExtensions: () => [],
  });
  await registry.initialize();
  return registry;
}

const LINT_SETTINGS: { [K in HookEventName]?: HookDefinition[] } = {
  [HookEventName.PreToolUse]: [
    {
      hooks: [{ type: HookType.Command, command: './lint.sh', name: 'lint' }],
    },
  ],
};

// 【補足】Parameters<typeof makeConfig>[0] は makeConfig の第 1 引数の型を取り出すユーティリティ型。
// rows() はモック Config から一覧を作り、行配列だけを返す短縮ヘルパー。
type ConfigOptions = Parameters<typeof makeConfig>[0];
const rows = (options: ConfigOptions) =>
  buildHooksListing(makeConfig(options)).rows;

/** Rows from the real registry built from LINT_SETTINGS; `lint` maybe off. （LINT_SETTINGS から作った本物のレジストリの行。`lint` は無効化される場合がある） */
async function lintRows(options: ConfigOptions = {}, disableLint = false) {
  const registry = await registryEntries(LINT_SETTINGS);
  if (disableLint) {
    registry.setHookEnabled('lint', false);
  }
  return rows({ ...options, entries: () => registry.getAllHooks() });
}

describe('buildHooksListing', () => {
  // 【補足】4 種類のフックそれぞれについて displayText（1 行表示）と commandText（本体文字列）を検証。
  // function フックは本体が無いので commandText は undefined、prompt は 50 文字で切り詰め + "..."。
  it('flattens each hook type into its identity and literal text', () => {
    const longPrompt = 'x'.repeat(60);
    const listed = rows({
      entries: () => [
        entry({ type: HookType.Command, command: './lint.sh' }),
        entry({
          type: HookType.Http,
          url: 'https://hooks.example.com/audit',
        }),
        entry({
          type: HookType.Function,
          id: 'fn-1',
          callback: async () => undefined,
          errorMessage: 'failed',
        }),
        entry({ type: HookType.Prompt, prompt: longPrompt }),
      ],
    });

    expect(
      listed.map((row) => [row.hookType, row.displayText, row.commandText]),
    ).toEqual([
      ['command', './lint.sh', './lint.sh'],
      [
        'http',
        'https://hooks.example.com/audit',
        'https://hooks.example.com/audit',
      ],
      ['function', 'fn-1', undefined],
      ['prompt', `${'x'.repeat(50)}...`, longPrompt],
    ]);
  });

  // 【補足】command フックの async: true は runsInBackground に写され、HTTP 専用の runsOnce は付かないこと。
  it('marks an async command hook as running in the background, not once', () => {
    const [row] = rows({
      entries: () => [
        entry({ type: HookType.Command, command: 'sleep 1', async: true }),
      ],
    });

    expect(row?.runsInBackground).toBe(true);
    expect(row).not.toHaveProperty('runsOnce');
  });

  // 【補足】HTTP フックの once → runsOnce、if → condition に写されること（逆に runsInBackground は付かない）。
  it('carries an HTTP hook once flag and its if condition', () => {
    const [row] = rows({
      entries: () => [
        entry({
          type: HookType.Http,
          url: 'https://hooks.example.com/once',
          once: true,
          if: 'Bash(git *)',
        }),
      ],
    });

    expect(row?.runsOnce).toBe(true);
    expect(row?.condition).toBe('Bash(git *)');
    expect(row).not.toHaveProperty('runsInBackground');
  });

  // 【補足】timeout と statusMessage は全フック種別に共通のフィールドとして読み出されること。
  it('reads timeout and statusMessage from every hook type', () => {
    const listed = rows({
      entries: () => [
        entry({
          type: HookType.Command,
          command: 'a',
          timeout: 5,
          statusMessage: 'Linting…',
        }),
        entry({
          type: HookType.Http,
          url: 'https://hooks.example.com/b',
          timeout: 6,
          statusMessage: 'Auditing…',
        }),
        entry({
          type: HookType.Function,
          id: 'c',
          callback: async () => undefined,
          errorMessage: 'failed',
          timeout: 7,
          statusMessage: 'Checking goal…',
        }),
        entry({
          type: HookType.Prompt,
          prompt: 'd',
          timeout: 8,
          statusMessage: 'Judging…',
        }),
      ],
    });

    expect(listed.map((row) => [row.timeout, row.statusMessage])).toEqual([
      [5, 'Linting…'],
      [6, 'Auditing…'],
      [7, 'Checking goal…'],
      [8, 'Judging…'],
    ]);
  });

  // 【補足】レジストリで無効化（setHookEnabled false）されたエントリは enabled=false として表示されること。
  // 一覧が「載っている＝有効」と決め打ちしていないかを確認する。
  it('reports the registry enabled state instead of assuming enabled', async () => {
    const [row] = await lintRows({}, true);

    expect(row?.enabled).toBe(false);
    expect(row?.origin).toBe('registry');
  });

  // 【補足】SessionHooksManager に登録されたセッションフックが、レジストリ行の後ろに並ぶこと。
  // 別セッション（another-session）のフックは含まれず、セッション行には origin='session'・hookId が付き、
  // 空マッチャーは matcher プロパティごと省略されることを検証する。
  it('lists hooks registered for the current session after the registry', () => {
    const session = new SessionHooksManager();
    const hookId = session.addFunctionHook(
      SESSION_ID,
      HookEventName.Stop,
      '',
      async () => undefined,
      'goal check failed',
      { name: 'goal-stop-hook', statusMessage: 'Checking goal…' },
    );
    session.addFunctionHook(
      'another-session',
      HookEventName.Stop,
      '',
      async () => undefined,
      'other',
      { name: 'other-session-hook' },
    );

    const listed = rows({
      session,
      entries: () => [entry({ type: HookType.Command, command: './lint.sh' })],
    });

    expect(listed.map((row) => row.displayText)).toEqual([
      './lint.sh',
      'goal-stop-hook',
    ]);
    const sessionRow = listed[1];
    expect(sessionRow).toMatchObject({
      eventName: HookEventName.Stop,
      source: HooksConfigSource.Session,
      origin: 'session',
      enabled: true,
      hookType: HookType.Function,
      hookId,
      statusMessage: 'Checking goal…',
    });
    expect(sessionRow).not.toHaveProperty('matcher');
  });

  // 【補足】サブエージェントのフックは source=Session でレジストリに入るが、origin は 'registry' のままであること
  // （source だけでは区別できないため origin が別に必要、という設計の確認）。
  it('keeps a registry row in the registry origin even when its source is session', () => {
    const [row] = rows({
      entries: () => [
        entry(
          { type: HookType.Command, command: './agent-hook.sh' },
          { source: HooksConfigSource.Session, agentScope: 'agent-1' },
        ),
      ],
    });

    expect(row?.source).toBe(HooksConfigSource.Session);
    expect(row?.origin).toBe('registry');
  });

  // 【補足】全無効・セーフモード・ベアモードでも、フックシステムがあれば行自体は残し、モードフラグを返すこと。
  it('keeps configured rows when hooks are disabled and reports the mode flags', () => {
    const listing = buildHooksListing(
      makeConfig({
        disableAll: true,
        safeMode: true,
        bareMode: true,
        entries: () => [
          entry({ type: HookType.Command, command: './lint.sh' }),
        ],
      }),
    );

    expect(listing).toMatchObject({
      allDisabled: true,
      safeMode: true,
      bareMode: true,
    });
    expect(listing.rows).toHaveLength(1);
  });

  // 【補足】フックシステムが無く、設定も空なら空の一覧（行 0 件）を例外なく返すこと。
  it('returns no rows without a hook system when nothing is configured', () => {
    const listing = buildHooksListing(
      makeConfig({ hookSystem: false, disableAll: true }),
    );

    expect(listing).toEqual({
      rows: [],
      allDisabled: true,
      safeMode: false,
      bareMode: false,
    });
  });

  // 【補足】空文字のマッチャーは省略、設定されたマッチャーと sequential はそのまま行に載ること。
  it('omits an empty matcher and keeps a configured one', () => {
    const listed = rows({
      entries: () => [
        entry({ type: HookType.Command, command: 'a' }, { matcher: '' }),
        entry(
          { type: HookType.Command, command: 'b' },
          { matcher: 'Write|Edit', sequential: true },
        ),
      ],
    });

    expect(listed[0]).not.toHaveProperty('matcher');
    expect(listed[1]).toMatchObject({
      matcher: 'Write|Edit',
      sequential: true,
    });
  });

  // 【補足】無効理由（disabledReason）の判定と優先順位を検証するグループ。外側のゲートが閉じていれば
  // 内側の理由は報告しない（ユーザーが最初に開けるべきゲートを示す）という仕様の確認。
  describe('enabled and disabledReason', () => {
    it('reports registryDisabled for an entry switched off in the registry', async () => {
      const [row] = await lintRows({}, true);

      expect(row).toMatchObject({
        enabled: false,
        disabledReason: 'registryDisabled',
      });
    });

    it('has no disabledReason when every gate is open', async () => {
      const [row] = await lintRows();

      expect(row?.enabled).toBe(true);
      expect(row).not.toHaveProperty('disabledReason');
    });

    it('reports allHooksDisabled for every row under disableAllHooks', async () => {
      const listed = await lintRows({ disableAll: true }, true);

      expect(listed.map((row) => [row.enabled, row.disabledReason])).toEqual([
        [false, 'allHooksDisabled'],
      ]);
    });

    it('reports safeMode ahead of allHooksDisabled', async () => {
      const [row] = await lintRows({ safeMode: true, disableAll: true });

      expect(row).toMatchObject({ enabled: false, disabledReason: 'safeMode' });
    });

    it('reports bareMode ahead of safeMode and allHooksDisabled', async () => {
      const [row] = await lintRows({
        bareMode: true,
        safeMode: true,
        disableAll: true,
      });

      expect(row).toMatchObject({ enabled: false, disabledReason: 'bareMode' });
    });

    /** The row for one session hook (`trustGated` or not) in a folder. （あるフォルダーにおける、セッションフック 1 件（`trustGated` か否か）の行） */
    // 【補足】プロジェクトスキル由来のフック（skillRoot 付き）を登録し、フォルダーの信頼状態
    // （trusted＝暗黙の信頼を含む、explicitlyTrusted＝明示的な信頼）を変えて行を取得するヘルパー。
    function trustGatedRow(
      trustGated: boolean,
      trusted: boolean,
      explicitlyTrusted = trusted,
    ) {
      const session = new SessionHooksManager();
      session.addSessionHook(
        SESSION_ID,
        HookEventName.PreToolUse,
        'Bash',
        { type: HookType.Command, command: './skill-check.sh' },
        { skillRoot: '/project/.qwen/skills/check', trustGated },
      );
      return rows({ session, trusted, explicitlyTrusted })[0];
    }

    it('disables a trust-gated session hook in an untrusted folder', () => {
      const row = trustGatedRow(true, false);

      expect(row).toMatchObject({
        origin: 'session',
        enabled: false,
        disabledReason: 'untrusted',
        trustGated: true,
      });
    });

    it('enables a trust-gated session hook in a trusted folder', () => {
      const row = trustGatedRow(true, true);

      expect(row).toMatchObject({ enabled: true, trustGated: true });
      expect(row).not.toHaveProperty('disabledReason');
    });

    // 【補足】フォルダーが暗黙的にしか信頼されていない（明示的な信頼が無い）場合、信頼ゲート付きの
    // プロジェクトスキルフックは無効、信頼ゲートなしのフックは有効のままであること。
    it('lists a project skill hook as disabled when legacy trust is only implicit', () => {
      expect(trustGatedRow(true, true, false)).toMatchObject({
        enabled: false,
        disabledReason: 'untrusted',
      });
      expect(trustGatedRow(false, true, false)?.enabled).toBe(true);
    });

    it('does not trust-gate a session hook that is not trust-gated', () => {
      const row = trustGatedRow(false, false);

      expect(row?.enabled).toBe(true);
      expect(row).not.toHaveProperty('trustGated');
    });
  });

  // 【補足】サブエージェントが addAgentHooks() で一時的に付与したエントリの扱いを検証するグループ。
  describe('agentScope', () => {
    it('carries the agent scope of an entry a subagent attached', async () => {
      const registry = await registryEntries({});
      registry.addAgentHooks(LINT_SETTINGS, 'agent-reviewer', {
        owner: { sessionId: 'session-1', agentId: 'agent-1' },
      });

      const [row] = rows({ entries: () => registry.getAllHooks() });

      expect(row).toMatchObject({
        origin: 'registry',
        source: HooksConfigSource.Session,
        agentScope: 'agent-reviewer',
      });
    });

    // 【補足】エージェントフックの有効性は、表示しているワークスペースの信頼（trusted: false）ではなく、
    // フックの出所の信頼（isSourceTrusted コールバック）をその都度評価して決まること。
    // trusted 変数を書き換えて再計算するたびに結果が変わる（キャッシュされない）ことも確認している。
    it('uses live source trust instead of the viewing workspace trust', async () => {
      const registry = await registryEntries({});
      let trusted = true;
      registry.addAgentHooks(LINT_SETTINGS, 'source-agent', {
        owner: { sessionId: SESSION_ID, agentId: 'A' },
        isSourceTrusted: () => trusted,
      });
      const config = makeConfig({
        entries: () => registry.getAllHooks(),
        trusted: false,
      });
      expect(buildHooksListing(config).rows[0]).toMatchObject({
        enabled: true,
        trustGated: true,
      });
      trusted = false;
      expect(buildHooksListing(config).rows[0]).toMatchObject({
        enabled: false,
        disabledReason: 'untrusted',
      });
      trusted = true;
      expect(buildHooksListing(config).rows[0].enabled).toBe(true);
    });

    it('omits agentScope on an entry from settings', async () => {
      const [row] = await lintRows();

      expect(row?.source).toBe(HooksConfigSource.User);
      expect(row).not.toHaveProperty('agentScope');
    });
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。承認待ちで保留された
  // プロジェクトフックが、ユーザーフックの後ろに無効行として並び、理由が pendingApproval / rejected になること。
  it.each([
    [false, 'pendingApproval'],
    [true, 'rejected'],
  ] as const)(
    'lists withheld project hooks (rejected: %s) with the reason %s',
    async (rejected, reason) => {
      const listed = await lintRows({
        withheldProjectHooks: LINT_SETTINGS,
        rejected,
      });

      expect(
        listed.map((row) => [row.source, row.enabled, row.disabledReason]),
      ).toEqual([
        [HooksConfigSource.User, true, undefined],
        [HooksConfigSource.Project, false, reason],
      ]);
    },
  );

  // 【補足】フォルダー未信頼のため保留されたプロジェクトフックは、理由 'untrusted'・trustGated 付きで表示されること。
  it('lists trust-withheld project hooks as disabled with the trust reason', async () => {
    const listed = await lintRows({
      trustWithheldProjectHooks: LINT_SETTINGS,
    });

    expect(
      listed.map((row) => [row.source, row.enabled, row.disabledReason]),
    ).toEqual([
      [HooksConfigSource.User, true, undefined],
      [HooksConfigSource.Project, false, 'untrusted'],
    ]);
    expect(listed[1]).toMatchObject({ trustGated: true });
  });

  it.each([
    [false, 'pendingApproval'],
    [true, 'rejected'],
  ] as const)(
    'names the approval decision (rejected: %s) even when trust also withholds',
    async (rejected, reason) => {
      // Pending/rejected plus an untrusted folder: both accessors serve the
      // block, but the listing names the decision once, not the trust gate.
      //
      // 日本語
      // 承認待ち/拒否済み かつ フォルダー未信頼: 両方のアクセサーが同じブロックを返すが、一覧は
      // 信頼ゲートではなく承認の判断のほうを 1 回だけ（重複行なしで）示す。
      const listed = await lintRows({
        withheldProjectHooks: LINT_SETTINGS,
        trustWithheldProjectHooks: LINT_SETTINGS,
        rejected,
      });

      expect(
        listed.map((row) => [row.source, row.enabled, row.disabledReason]),
      ).toEqual([
        [HooksConfigSource.User, true, undefined],
        [HooksConfigSource.Project, false, reason],
      ]);
    },
  );

  // 【補足】フックシステムが生成されていない（disableAllHooks 時）場合に、settings を直接読んで一覧を
  // 作る経路のテスト群。hook() は PreToolUse/Bash マッチャーのコマンドフック設定を作るヘルパー。
  describe('without a hook system', () => {
    const hook = (command: string) => ({
      [HookEventName.PreToolUse]: [
        { matcher: 'Bash', hooks: [{ type: HookType.Command, command }] },
      ],
    });

    // 【補足】system/user/project/有効な拡張機能の各スコープが全て allHooksDisabled で並び、
    // 無効な拡張機能（isActive: false）は含まれないこと。
    it('lists every configured scope as disabled under disableAllHooks', () => {
      const listed = rows({
        hookSystem: false,
        disableAll: true,
        systemHooks: hook('./system.sh'),
        userHooks: hook('./user.sh'),
        projectHooks: hook('./project.sh'),
        extensions: [
          { isActive: true, hooks: hook('./extension.sh') },
          { isActive: false, hooks: hook('./inactive.sh') },
        ],
      });

      expect(
        listed.map((row) => [
          row.source,
          row.displayText,
          row.matcher,
          row.enabled,
          row.disabledReason,
        ]),
      ).toEqual([
        ['system', './system.sh', 'Bash', false, 'allHooksDisabled'],
        ['user', './user.sh', 'Bash', false, 'allHooksDisabled'],
        ['project', './project.sh', 'Bash', false, 'allHooksDisabled'],
        ['extensions', './extension.sh', 'Bash', false, 'allHooksDisabled'],
      ]);
    });

    it('still lists trust-withheld project hooks under disableAllHooks', () => {
      const listed = rows({
        hookSystem: false,
        disableAll: true,
        trustWithheldProjectHooks: hook('./project.sh'),
      });

      expect(listed).toMatchObject([
        {
          source: 'project',
          displayText: './project.sh',
          enabled: false,
          disabledReason: 'allHooksDisabled',
        },
      ]);
    });

    it.each([
      ['safe', { safeMode: true }],
      ['bare', { bareMode: true }],
    ])('lists nothing in %s mode, which loads no hook settings', (_, mode) => {
      // 【補足】セーフ/ベアモードではフック設定を読み込まない仕様なので、getUserHooks() が
      // 呼ばれてすらいないこと（not.toHaveBeenCalled）まで確認している。
      const config = makeConfig({
        hookSystem: false,
        disableAll: true,
        userHooks: hook('./user.sh'),
        ...mode,
      });

      const listing = buildHooksListing(config);

      expect(listing.rows).toEqual([]);
      expect(listing.safeMode || listing.bareMode).toBe(true);
      expect(config.getUserHooks).not.toHaveBeenCalled();
    });

    // 【補足】フックが無効でないのにフックシステムが無い（初期化前など）場合は、settings から推測せず空を返すこと。
    it('lists nothing when hooks are not disabled, e.g. before initialization', () => {
      const config = makeConfig({
        hookSystem: false,
        disableAll: false,
        userHooks: hook('./user.sh'),
      });

      expect(buildHooksListing(config).rows).toEqual([]);
      expect(config.getUserHooks).not.toHaveBeenCalled();
    });

    // 【補足】settings.json は手書きされ得るので、不正な形（未知のイベント名、配列でない値、null、
    // hooks なし、command がオブジェクト、args 付き（未対応）、未知の type、callback の無い function、
    // 文字列要素など）を例外なく読み飛ばすこと。null マッチャー・配列マッチャーは matcher 無しとして扱い、
    // 数値の name は文字列化されることも確認する。
    it('skips malformed settings for display without throwing', () => {
      const listed = rows({
        hookSystem: false,
        disableAll: true,
        userHooks: {
          enabled: true,
          NotAnEvent: [{ hooks: [{ type: 'command', command: './x.sh' }] }],
          [HookEventName.Stop]: 'not-an-array',
          [HookEventName.PreToolUse]: [
            null,
            { matcher: 'Bash' },
            {
              matcher: null,
              hooks: [
                { type: 'command', command: './null-matcher.sh', name: 42 },
              ],
            },
            {
              matcher: ['Read'],
              hooks: [{ type: 'command', command: './array-matcher.sh' }],
            },
            {
              hooks: [
                { type: 'command', command: {} },
                { type: 'command', command: 'node', args: ['audit.js'] },
                { type: 'unknown', command: './x.sh' },
                { type: 'function', id: 'no-callback' },
                'not-an-object',
              ],
            },
          ],
        },
      });

      expect(
        listed.map((row) => [row.displayText, row.matcher, row.name]),
      ).toEqual([
        ['./null-matcher.sh', undefined, '42'],
        ['./array-matcher.sh', undefined, undefined],
      ]);
    });

    // 【補足】settings 直読み経路の重複除去が、本物の HookRegistry と同じ結果になることを比較する。
    it('collapses the duplicates the registry collapses', async () => {
      const userHooks = {
        [HookEventName.PreToolUse]: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: './a.sh' }] },
          // Same command, event, matcher and sequential: one entry.
          // コマンド・イベント・マッチャー・sequential がすべて同じ: 1 エントリにまとめられる。
          { matcher: 'Bash', hooks: [{ type: 'command', command: './a.sh' }] },
          // Same name as an earlier hook: the name is the identity.
          // 先行フックと同じ name: name が識別子になる（後の ./c.sh は重複として捨てられる）。
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: './b.sh', name: 'guard' },
              { type: 'command', command: './c.sh', name: 'guard' },
            ],
          },
        ],
      };
      const registry = await registryEntries(userHooks);

      const listed = rows({ hookSystem: false, disableAll: true, userHooks });

      const kept = registry
        .getAllHooks()
        .map((e) => (e.config as { command: string }).command);
      expect(kept).toEqual(['./a.sh', './b.sh']);
      expect(listed.map((row) => row.commandText)).toEqual(kept);
    });

    // 【補足】マッチャー違い・sequential 違い・null マッチャーとマッチャー無し・イベント違いは別エントリとして
    // 残ること（レジストリでは 6 件）。さらに同じ設定が拡張機能にもあれば、ソースが違うので重複扱いしない。
    it('keeps the entries the registry keeps apart', async () => {
      const userHooks = {
        [HookEventName.PreToolUse]: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: './a.sh' }] },
          { matcher: 'Read', hooks: [{ type: 'command', command: './a.sh' }] },
          {
            matcher: 'Bash',
            sequential: true,
            hooks: [{ type: 'command', command: './a.sh' }],
          },
          { matcher: null, hooks: [{ type: 'command', command: './a.sh' }] },
          { hooks: [{ type: 'command', command: './a.sh' }] },
        ],
        [HookEventName.Stop]: [
          { hooks: [{ type: 'command', command: './a.sh' }] },
        ],
      };
      const registry = await registryEntries(userHooks);

      const listed = rows({
        hookSystem: false,
        disableAll: true,
        userHooks,
        extensions: [{ isActive: true, hooks: userHooks }],
      });

      expect(registry.getAllHooks()).toHaveLength(6);
      // Every user entry, then every extension entry: a different source is
      // never a duplicate.
      //
      // 日本語
      // ユーザーの全エントリ、続いて拡張機能の全エントリ: ソースが異なれば決して重複とはみなさない。
      expect(listed).toHaveLength(12);
    });

    // 【補足】フックシステムがあればレジストリだけが情報源で、settings（getUserHooks）は読まないこと。
    it('does not read settings when a hook system exists', () => {
      const config = makeConfig({
        disableAll: true,
        entries: () => [
          entry({ type: HookType.Command, command: './registry.sh' }),
        ],
        userHooks: hook('./user.sh'),
      });

      const listing = buildHooksListing(config);

      expect(listing.rows.map((row) => row.displayText)).toEqual([
        './registry.sh',
      ]);
      expect(config.getUserHooks).not.toHaveBeenCalled();
    });
  });
});
