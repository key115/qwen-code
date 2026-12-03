/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-utils.ts の補助関数群の単体テスト。
// スキル（skill: SKILL.md に書かれた手順書。モデルが skill ツールで読み込む）を実行するとき、
// 本文以外にも「副作用（side effects）」が発生する:
//   - allowedTools: スキルが宣言したツール許可ルールをセッション中だけ追加（applySkillAllowedTools）
//   - hooks: スキルが宣言したフック（例: ツール実行前に ./gate.sh を走らせる）をセッションに登録
//   - review スキルなら review ワークフローを有効化
// プロジェクト（リポジトリ）由来のスキルは悪意ある内容を含み得るため、フォルダが明示的に信頼されて
// いる場合にしか副作用を適用しない。その他、モデルからの呼び出し可否判定（skillModelInvocationBlock）、
// 利用可能スキル一覧のキャッシュ（collectAvailableSkillEntries）なども検証する。

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// 【補足】debugLogger の各レベルを spy にして、warn / debug のどちらで記録されたかを検証できるようにする。
const debugLoggerSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  isEnabled: () => true,
}));
vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => debugLoggerSpies,
}));
import {
  applySkillAllowedTools,
  applySkillSideEffects,
  canApplySkillSideEffects,
  collectAvailableSkillEntries,
  clearCollectedSkillEntriesCache,
  clearLoadedSkillTracking,
  skillModelInvocationBlock,
} from './skill-utils.js';
import { ToolNames } from './tool-names.js';
import type { ToolRegistry } from './tool-registry.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import type { SkillManager } from '../skills/skill-manager.js';
import type { SkillConfig } from '../skills/types.js';
import type { Config } from '../config/config.js';

function mockPermissionManager(): {
  pm: PermissionManager;
  addSessionAllowRule: ReturnType<typeof vi.fn>;
} {
  const addSessionAllowRule = vi.fn();
  return {
    pm: { addSessionAllowRule } as unknown as PermissionManager,
    addSessionAllowRule,
  };
}

/** Asserts exactly `rules` were added, in order, none trust-gated. （`rules` がちょうどその順で追加され、いずれも信頼ゲート（trustGated）付きでないことを検証する） */
function expectUngatedRules(
  addSessionAllowRule: ReturnType<typeof vi.fn>,
  rules: string[],
) {
  expect(addSessionAllowRule).toHaveBeenCalledTimes(rules.length);
  rules.forEach((rule, i) =>
    expect(addSessionAllowRule).toHaveBeenNthCalledWith(i + 1, rule, {
      trustGated: false,
    }),
  );
}

// 【補足】applySkillAllowedTools: スキルの allowedTools（例: 'Bash(git *)'）を PermissionManager の
// セッション許可ルールとして登録する。trustGated: true なら「フォルダが信頼されている間だけ有効」なルールになる。
describe('applySkillAllowedTools', () => {
  it("marks the grants trust-gated when told to — a project skill's rules apply only while the folder is trusted", () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, ['Bash(git *)'], { trustGated: true });
    expect(addSessionAllowRule).toHaveBeenCalledWith('Bash(git *)', {
      trustGated: true,
    });
  });

  it('adds one session allow rule per entry, verbatim and in order', () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    const rules = ['Bash(git *)', 'Edit', 'mcp__server__tool'];
    applySkillAllowedTools(pm, rules);
    expectUngatedRules(addSessionAllowRule, rules);
  });

  it('no-ops when allowedTools is undefined', () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, undefined);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
  });

  it('no-ops when allowedTools is empty', () => {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, []);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
  });

  it('no-ops without throwing when there is no permission manager', () => {
    expect(() => applySkillAllowedTools(null, ['Bash(git *)'])).not.toThrow();
    expect(() =>
      applySkillAllowedTools(undefined, ['Bash(git *)']),
    ).not.toThrow();
  });

  it('delegates malformed-entry handling to the permission manager (does not pre-filter)', () => {
    // The permission manager is the single authority on rule validity: the
    // helper forwards every entry and lets addSessionAllowRule log/skip bad
    // ones, keeping validation in one place.
    // 日本語: ルールの妥当性を判断するのは PermissionManager だけ。このヘルパーは全エントリをそのまま渡し、
    // 不正なものは addSessionAllowRule にログ出力・スキップさせる。検証ロジックを 1 か所に保つため。
    const { pm, addSessionAllowRule } = mockPermissionManager();
    applySkillAllowedTools(pm, ['Bash(unbalanced', 'Read']);
    expectUngatedRules(addSessionAllowRule, ['Bash(unbalanced', 'Read']);
  });
});

// 【補足】canApplySkillSideEffects: 副作用を適用してよいかの判定。
// project レベル（リポジトリ内 .qwen/skills 等）だけはフォルダの明示的な信頼が必要。
// user / extension / bundled はリポジトリの持ち主が制御できないので常に許可。
describe('canApplySkillSideEffects', () => {
  const trusted = { isExplicitlyTrustedFolder: () => true };
  const untrusted = { isExplicitlyTrustedFolder: () => false };

  it('gates project skills on folder trust', () => {
    expect(canApplySkillSideEffects({ level: 'project' }, trusted)).toBe(true);
    expect(canApplySkillSideEffects({ level: 'project' }, untrusted)).toBe(
      false,
    );
  });

  it.each(['user', 'extension', 'bundled'] as const)(
    'never gates %s skills, which are not repo-controlled',
    (level) => {
      expect(canApplySkillSideEffects({ level }, untrusted)).toBe(true);
    },
  );
});

describe('applySkillSideEffects', () => {
  beforeEach(() => {
    // Module-scoped spies: uncleared, each case sees earlier cases' log calls
    // and the positive and negative assertions below stop meaning anything.
    // 日本語: spy はモジュール全体で共有されている。クリアしないと各ケースが前のケースのログ呼び出しまで見てしまい、
    // 下の「呼ばれた／呼ばれていない」の検証が意味をなさなくなる。
    debugLoggerSpies.warn.mockClear();
    debugLoggerSpies.debug.mockClear();
  });

  // 【補足】テスト用スキル: allowedTools（Edit 許可）と hooks（Shell 実行前に ./gate.sh を実行する「関所」）の
  // 両方の副作用を持つ。level は user なので信頼ゲートは掛からない。
  const gatedSkill = {
    name: 'gated-skill',
    description: 'Gated',
    level: 'user',
    filePath: '/skills/gated-skill/SKILL.md',
    skillRoot: '/skills/gated-skill',
    body: 'Body.',
    allowedTools: ['Edit'],
    hooks: {
      PreToolUse: [
        {
          matcher: 'Shell',
          hooks: [{ type: 'command', command: './gate.sh' }],
        },
      ],
    },
  } as unknown as SkillConfig;

  const expectGatedResolves = (config: Config | null | undefined) =>
    expect(applySkillSideEffects(config, gatedSkill)).resolves.toBeUndefined();
  const expectEditAllowed = (addSessionAllowRule: ReturnType<typeof vi.fn>) =>
    expect(addSessionAllowRule).toHaveBeenCalledWith('Edit', {
      trustGated: false,
    });

  // 【補足】既定は「信頼済みフォルダ・セッション ID あり・フック機構あり」の偽 Config。
  // overrides で一部のメソッドだけ差し替えて、各ガード条件を個別に検証する。
  function makeConfig(
    overrides: Partial<{
      isExplicitlyTrustedFolder: () => boolean;
      getHookSystem: () => unknown;
      getSessionId: () => string | undefined;
      isWorkspaceAgentSession: () => boolean;
    }> = {},
  ) {
    const { pm, addSessionAllowRule } = mockPermissionManager();
    const addSessionHook = vi.fn();
    const config = {
      isExplicitlyTrustedFolder: () => true,
      getPermissionManager: () => pm,
      getSessionId: () => 'session-1',
      enableReviewWorkflow: vi.fn().mockResolvedValue(undefined),
      getHookSystem: () => ({
        getSessionHooksManager: () => ({
          addSessionHook,
          getHooksForEvent: () => [],
        }),
      }),
      ...overrides,
    } as unknown as Config;
    return { config, addSessionAllowRule, addSessionHook };
  }

  it('applies both allowedTools and hooks', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig();
    await applySkillSideEffects(config, gatedSkill);
    expectEditAllowed(addSessionAllowRule);
    expect(addSessionHook).toHaveBeenCalledTimes(1);
  });

  // Hooks can be disabled session-wide (`disableAllHooks`, safe/bare mode, ACP
  // `skipHooks`), so no hook system is built; without the guard,
  // getSessionHooksManager() on undefined crashes every skill invocation.
  // 日本語: フックはセッション全体で無効化できる（`disableAllHooks`、safe/bare モード、ACP の `skipHooks`）。
  // その場合フック機構は作られないので、ガードが無いと undefined に対する getSessionHooksManager() 呼び出しで
  // すべてのスキル呼び出しがクラッシュする。
  it('registers nothing and does not throw when there is no hook system', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      getHookSystem: () => undefined,
    });
    await expectGatedResolves(config);
    expect(addSessionHook).not.toHaveBeenCalled();
    // The allowedTools half still applies — only the hooks are skipped.
    // 日本語: allowedTools 側は依然として適用される。スキップされるのはフックだけ。
    expectEditAllowed(addSessionAllowRule);
    // Pinned at `warn`: a promised gate is being dropped, and at `debug` the
    // only trace of that would sit below the level anyone reads.
    // 日本語: ログレベルは `warn` に固定。スキルが約束した関所（gate）が失われているのに、
    // `debug` だと誰も読まないレベルにしか痕跡が残らないため。
    expect(debugLoggerSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping hook registration for skill'),
    );
    expect(debugLoggerSpies.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('Skipping hook registration for skill'),
    );
  });

  // Pins `applySkillHooks`'s `if (!skill.hooks) return;`, which lets the
  // no-hook-system branch below it be a `warn` that fires only for a skill
  // declaring a gate. Without it, every hookless skill in a hooks-disabled
  // session warns: the steady-state noise the level was chosen to avoid.
  // 日本語: `applySkillHooks` の `if (!skill.hooks) return;` を固定するテスト。この早期 return があるからこそ、
  // その下の「フック機構なし」分岐を、関所を宣言したスキルのときだけ出る `warn` にできる。
  // これが無いと、フック無効セッションではフックを持たない全スキルが警告を出し、
  // warn を選んだ目的に反して常時ノイズになってしまう。
  it('stays silent for a skill that declares no hooks, even with no hook system', async () => {
    const { config, addSessionAllowRule } = makeConfig({
      getHookSystem: () => undefined,
    });
    const hookless = { ...gatedSkill, hooks: undefined } as SkillConfig;

    await applySkillSideEffects(config, hookless);

    expect(debugLoggerSpies.warn).not.toHaveBeenCalled();
    // The allowedTools half is unaffected by the hooks early return.
    // 日本語: allowedTools 側はフック処理の早期 return の影響を受けない。
    expectEditAllowed(addSessionAllowRule);
  });

  it('stays silent for a skill whose hooks block parses to nothing', async () => {
    const { config, addSessionAllowRule } = makeConfig({
      getHookSystem: () => undefined,
    });
    // `parseSkillContent` assigns `{}` for an explicit `hooks: {}` and for a
    // block whose event names are all unknown, and `{}` is truthy — so this
    // is the shape a `!skill.hooks` guard alone lets through.
    // 日本語: `parseSkillContent` は、明示的な `hooks: {}` やイベント名がすべて未知のブロックに対して `{}` を代入する。
    // `{}` は truthy（真と評価される）なので、`!skill.hooks` のガードだけではすり抜けてしまう形である。
    // 【補足】JavaScript では空オブジェクトも true 扱い。Java の null チェックだけでは空を弾けないのと同じ注意点。
    const emptyHooks = { ...gatedSkill, hooks: {} } as SkillConfig;

    await applySkillSideEffects(config, emptyHooks);

    expect(debugLoggerSpies.warn).not.toHaveBeenCalled();
    expectEditAllowed(addSessionAllowRule);
  });

  it('registers nothing and does not throw when there is no session id', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      getSessionId: () => undefined,
    });
    await expectGatedResolves(config);
    expect(addSessionHook).not.toHaveBeenCalled();
    // Same asymmetry as the no-hook-system case: only hooks are skipped. Else
    // hoisting the session-id guard above `applySkillAllowedTools` goes
    // untested.
    // 日本語: 「フック機構なし」と同じ非対称性で、スキップされるのはフックだけ。これを確認しないと、
    // セッション ID のガードを `applySkillAllowedTools` より前に移動する変更（許可まで止まる退行）を検出できない。
    expectEditAllowed(addSessionAllowRule);
  });

  it('applies neither for a project skill in an untrusted folder', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      isExplicitlyTrustedFolder: () => false,
    });
    const projectSkill = {
      ...gatedSkill,
      level: 'project',
    } as unknown as SkillConfig;
    await applySkillSideEffects(config, projectSkill);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
    expect(addSessionHook).not.toHaveBeenCalled();
  });

  it('warns for a project skill in an untrusted folder that declares only hooks', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      isExplicitlyTrustedFolder: () => false,
    });
    // The sibling test above uses a skill carrying both halves, so it passes
    // on the `allowedTools` operand alone. This one pins the `|| skill.hooks`
    // half: a skill whose only side effect is a gate must still say so.
    // 日本語: 上の兄弟テストは両方の副作用を持つスキルを使うので、`allowedTools` の条件だけで通ってしまう。
    // こちらは `|| skill.hooks` 側を固定する。副作用が関所（フック）だけのスキルでも、適用しなかったことを警告すべき。
    const hooksOnly = {
      ...gatedSkill,
      level: 'project',
      allowedTools: undefined,
    } as unknown as SkillConfig;

    await applySkillSideEffects(config, hooksOnly);

    expect(addSessionAllowRule).not.toHaveBeenCalled();
    expect(addSessionHook).not.toHaveBeenCalled();
    expect(debugLoggerSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining('requires explicit folder trust'),
    );
  });

  // A workspace agent's capability boundary is read-only, and a skill hook
  // spawns a command before the invocation guard ever runs.
  // 日本語: ワークスペースエージェント（読み取り専用の権限境界で動くセッション）では一切の副作用を適用しない。
  // スキルのフックは呼び出しガードが動く前にコマンドを起動してしまうため。review ワークフローの有効化も行わない。
  it('applies no side effects in a workspace-agent session', async () => {
    const { config, addSessionAllowRule, addSessionHook } = makeConfig({
      isWorkspaceAgentSession: () => true,
    });
    await applySkillSideEffects(config, gatedSkill);
    expect(addSessionAllowRule).not.toHaveBeenCalled();
    expect(addSessionHook).not.toHaveBeenCalled();
    expect(debugLoggerSpies.warn).toHaveBeenCalledWith(
      expect.stringContaining('workspace-agent session'),
    );

    await applySkillSideEffects(config, {
      ...gatedSkill,
      name: 'review',
      level: 'bundled',
    } as SkillConfig);
    expect(config.enableReviewWorkflow).not.toHaveBeenCalled();
  });

  it('is a no-op without a config', async () => {
    await expectGatedResolves(null);
    await expectGatedResolves(undefined);
  });
  // 【補足】review ワークフローを有効化するのは「同梱（bundled）の review スキル」だけ。
  // 同名の project / user スキルで有効化できてしまうと、なりすましで機能を起動できるため。
  it.each([
    ['review', 'bundled', true],
    ['review', 'project', false],
    ['review', 'user', false],
    ['other', 'bundled', false],
  ] as const)(
    'activates workflows only for %s at %s level',
    async (name, level, enabled) => {
      const { config } = makeConfig();
      await applySkillSideEffects(config, { ...gatedSkill, name, level });
      expect(config.enableReviewWorkflow).toHaveBeenCalledTimes(
        enabled ? 1 : 0,
      );
    },
  );
});

// 【補足】skillModelInvocationBlock: モデルがそのスキルを呼べない理由を返す（呼べるなら undefined）。
// 'disabled'＝設定で無効, 'hidden'＝disableModelInvocation（利用者専用）, 'inactive'＝条件不成立で非アクティブ。
// 複数該当する場合は 'disabled' が優先されることを最後のケースで確認する。
describe('skillModelInvocationBlock', () => {
  const skill = {
    name: 'gated-skill',
    level: 'user',
    filePath: '/skills/gated-skill/SKILL.md',
    body: 'Body.',
  } as unknown as SkillConfig;

  it.each([
    [{}, undefined],
    [{ enabled: false }, 'disabled'],
    [{ hidden: true }, 'hidden'],
    [{ active: false }, 'inactive'],
    [{ enabled: false, hidden: true, active: false }, 'disabled'],
  ] as const)('%o -> %s', (opts, expected) => {
    const config = {
      isSkillEnabled: () => ('enabled' in opts ? opts.enabled : true),
    } as unknown as Config;
    const skillManager = {
      isSkillActive: () => ('active' in opts ? opts.active : true),
    } as unknown as SkillManager;
    const subject =
      'hidden' in opts ? { ...skill, disableModelInvocation: true } : skill;
    expect(skillModelInvocationBlock(config, skillManager, subject)).toBe(
      expected,
    );
  });
});

// 【補足】collectAvailableSkillEntries は利用可能スキルの一覧を集める（ディスク走査を伴い重い）。
// 短時間（約 2 秒の TTL）に何度も呼ばれるため、SkillManager ごとに Promise をメモ化（memoize）している。
// 偽タイマー（vi.useFakeTimers）で時間を進め、キャッシュの有効期限・失敗時の破棄・手動クリアを検証する。
describe('collectAvailableSkillEntries memoize cache', () => {
  function mockSkillManager(): SkillManager {
    return {
      listSkills: vi.fn().mockResolvedValue([]),
      isSkillActive: vi.fn().mockReturnValue(false),
    } as unknown as SkillManager;
  }

  function mockConfig(): Config {
    return {
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      isSkillEnabled: vi.fn().mockReturnValue(true),
      getModelInvocableCommandsProvider: vi.fn().mockReturnValue(null),
    } as unknown as Config;
  }

  function setup() {
    vi.useFakeTimers();
    return { sm: mockSkillManager(), cfg: mockConfig() };
  }

  afterEach(() => {
    clearCollectedSkillEntriesCache();
    vi.useRealTimers();
  });

  it('returns the same promise on cache hit within TTL', async () => {
    const { sm, cfg } = setup();

    const r1 = collectAvailableSkillEntries(sm, cfg);
    const r2 = collectAvailableSkillEntries(sm, cfg);

    // The underlying scan should run only once.
    // 日本語: 実際の走査は 1 回だけ行われるはず。
    expect(sm.listSkills).toHaveBeenCalledTimes(1);
    // Both calls resolve to the exact same result object.
    // 日本語: 2 回の呼び出しはまったく同じ結果オブジェクトに解決される。
    const [v1, v2] = await Promise.all([r1, r2]);
    expect(v1).toBe(v2);
  });

  it('rescans after TTL expires', async () => {
    const { sm, cfg } = setup();

    await collectAvailableSkillEntries(sm, cfg);
    vi.advanceTimersByTime(2001);
    await collectAvailableSkillEntries(sm, cfg);

    expect(sm.listSkills).toHaveBeenCalledTimes(2);
  });

  // 【補足】失敗（reject）した Promise をキャッシュに残すと、TTL の間ずっと同じエラーを返し続ける。
  // そのため失敗時はエントリを破棄し、次の呼び出しで再走査されることを確認する。
  it('evicts cache entry on rejection so next caller retries', async () => {
    const { sm, cfg } = setup();

    (sm.listSkills as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([]);

    const p1 = collectAvailableSkillEntries(sm, cfg);
    await expect(p1).rejects.toThrow('boom');

    // Flush microtask queue so the .catch() eviction handler runs.
    // 日本語: マイクロタスクキューを空にして、.catch() 内のキャッシュ破棄処理を実行させる。
    await vi.runAllTimersAsync();

    const p2 = collectAvailableSkillEntries(sm, cfg);
    await expect(p2).resolves.toBeDefined();
    expect(sm.listSkills).toHaveBeenCalledTimes(2);
  });

  it('clearCollectedSkillEntriesCache evicts the entry', async () => {
    const { sm, cfg } = setup();

    await collectAvailableSkillEntries(sm, cfg);
    clearCollectedSkillEntriesCache(sm);
    await collectAvailableSkillEntries(sm, cfg);

    expect(sm.listSkills).toHaveBeenCalledTimes(2);
  });
});

// 【補足】clearLoadedSkillTracking: SkillTool が覚えている「このセッションで読み込み済みのスキル」を消す。
// 会話の圧縮（compaction）などの境界で呼ばれ、スキル本文が文脈から消えた後に再読み込みできるようにする。
// ToolRegistry やツールが無い場合も例外を出さないこと。
describe('clearLoadedSkillTracking', () => {
  it('clears the SkillTool tracker when one is registered', () => {
    const clearLoadedSkills = vi.fn();
    const registry = {
      getTool: vi.fn().mockReturnValue({ clearLoadedSkills }),
    } as unknown as ToolRegistry;

    clearLoadedSkillTracking(registry, 'test-boundary');

    expect(registry.getTool).toHaveBeenCalledWith(ToolNames.SKILL);
    expect(clearLoadedSkills).toHaveBeenCalledTimes(1);
  });

  it('no-ops when the registry or tracker is missing', () => {
    expect(() =>
      clearLoadedSkillTracking(undefined, 'test-boundary'),
    ).not.toThrow();

    const registry = {
      getTool: vi.fn().mockReturnValue(undefined),
    } as unknown as ToolRegistry;
    expect(() =>
      clearLoadedSkillTracking(registry, 'test-boundary'),
    ).not.toThrow();
  });
});
