/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hookRegistry.ts の HookRegistry（settings の system/user/project・
// 拡張機能・サブエージェントからフック定義を読み込み、検証・重複除去・優先順位付けして保持するクラス）の
// ユニットテスト。HookRegistry は hookSystem.ts の HookSystem が生成し、hookPlanner.ts の HookPlanner が
// getHooksForEvent() で実行対象を取得する。主な検証対象:
//   1. 各スコープからの読み込みと、ソース優先順位（project > user > system > extensions）による並び
//   2. 不正・未対応設定の破棄と警告（警告に秘密値を含めないことを含む）
//   3. 重複検出（name / command・event・matcher・sequential・source をキーとする）
//   4. 有効/無効の切り替え、reload、サブエージェント用フックの一時的な追加・削除
// Config は HookRegistryConfig の最小インターフェースを vi.fn() でモックする。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  HookRegistryConfig,
  FeedbackEmitter,
  ExtensionWithHooks,
} from './hookRegistry.js';
import { HookRegistry } from './hookRegistry.js';
import { HookEventName, HooksConfigSource, HookType } from './types.js';
import type { HookConfig, HookDefinition } from './types.js';
import { resolveEnvVarsInObject } from '../utils/envVarResolver.js';

// 【補足】HooksMap は addAgentHooks() の第 1 引数の型（イベント名 → フック定義配列のマップ）。
// Sources は init() に渡す「どのスコープにどの設定があるか」の指定。
type HooksMap = Parameters<HookRegistry['addAgentHooks']>[0];
interface Sources {
  trusted?: boolean;
  system?: HooksMap;
  user?: HooksMap;
  project?: HooksMap;
  extensions?: ExtensionWithHooks[];
}

/** A command hook; the `name` key is absent when no name is given. （コマンドフック。name が与えられなければ `name` キー自体を持たない） */
const cmd = (command: string, name?: string): HookConfig =>
  name === undefined
    ? { type: HookType.Command, command }
    : { type: HookType.Command, command, name };
/** `{ [event]: definitions }`. （`{ [イベント]: 定義配列 }` を作る） */
const on = (event: HookEventName, ...defs: HookDefinition[]): HooksMap => ({
  [event]: defs,
});
/** One PreToolUse definition `{ ...opts, hooks }`. （PreToolUse の定義 1 件 `{ ...opts, hooks }` を作る） */
// 【補足】以下は設定オブジェクトを短く書くためのヘルパー群。[hooks].flat() で単体/配列どちらも配列に揃える。
// bash = matcher 'Bash' の PreToolUse、ext = 拡張機能、preHooks = PreToolUse の有効フック取得。
const pre = (
  hooks: HookConfig | HookConfig[],
  opts: Omit<HookDefinition, 'hooks'> = {},
) => on(HookEventName.PreToolUse, { ...opts, hooks: [hooks].flat() });
const bash = (command: string, name: string) =>
  pre(cmd(command, name), { matcher: 'Bash' });
const ext = (hooks: HooksMap, isActive = true) => ({ isActive, hooks });
const preHooks = (registry: HookRegistry) =>
  registry.getHooksForEvent(HookEventName.PreToolUse);

// 【補足】vi.hoisted() はファイル先頭へ巻き上げて評価される。vi.mock() のファクトリも巻き上げられるため、
// そこから参照する debugWarn は hoisted で先に作っておく必要がある。デバッグログに秘密値が出ないかの検証に使う。
const { debugWarn } = vi.hoisted(() => ({
  debugWarn: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    warn: debugWarn,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

describe('HookRegistry', () => {
  let mockConfig: HookRegistryConfig;
  let mockFeedbackEmitter: FeedbackEmitter;

  beforeEach(() => {
    mockConfig = {
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue(undefined),
      getProjectHooks: vi.fn().mockReturnValue(undefined),
      getExtensions: vi.fn().mockReturnValue([]),
    };
    mockFeedbackEmitter = {
      emitFeedback: vi.fn(),
    };
    vi.clearAllMocks();
  });

  /** Point each config getter at the given sources, then build and initialize a registry. （各設定ゲッターが指定のソースを返すようにし、レジストリを生成・初期化する） */
  const init = async (
    { trusted = true, system, user, project, extensions = [] }: Sources = {},
    emitter?: FeedbackEmitter,
  ) => {
    mockConfig.isTrustedFolder = vi.fn().mockReturnValue(trusted);
    mockConfig.getSystemHooks = vi.fn().mockReturnValue(system);
    mockConfig.getUserHooks = vi.fn().mockReturnValue(user);
    mockConfig.getProjectHooks = vi.fn().mockReturnValue(project);
    mockConfig.getExtensions = vi.fn().mockReturnValue(extensions);
    const registry = new HookRegistry(mockConfig, emitter);
    await registry.initialize();
    return registry;
  };
  /** Rows of [title, sources, expected getAllHooks() length]. （[タイトル, ソース, 期待する getAllHooks() の件数] の行） */
  // 【補足】件数だけを確認するテーブル駆動テストを it.each で一括生成するヘルパー。
  const itCounts = (rows: Array<[string, Sources, number]>) =>
    it.each(rows)('%s', async (_title, sources, length) => {
      expect((await init(sources)).getAllHooks()).toHaveLength(length);
    });

  // 【補足】initialize() による各スコープ（system/user/project/拡張機能）からの読み込みを検証する。
  describe('initialize', () => {
    it('should initialize with empty hooks when no config provided', async () => {
      const registry = await init();
      expect(registry.getAllHooks()).toHaveLength(0);
    });

    // 【補足】テスト名は "project hooks" だが、実際に渡しているのはユーザー設定（user）で、
    // source が User になることを確認している。
    it('should process project hooks from config', async () => {
      const registry = await init({ user: pre(cmd('echo test', 'test-hook')) });

      const allHooks = registry.getAllHooks();
      expect(allHooks).toHaveLength(1);
      expect(allHooks[0].eventName).toBe(HookEventName.PreToolUse);
      expect(allHooks[0].source).toBe(HooksConfigSource.User);
    });

    it('should process user hooks even in untrusted folder', async () => {
      const registry = await init({
        trusted: false,
        user: pre(cmd('echo user', 'user-hook')),
      });

      const allHooks = registry.getAllHooks();
      expect(allHooks).toHaveLength(1);
      expect(allHooks[0].source).toBe(HooksConfigSource.User);
    });

    // 【補足】システム設定（管理者が配布する system スコープ）のフックの扱いを検証するグループ。
    describe('system scope', () => {
      const commandHooks = (command: string, name: string) =>
        pre(cmd(command, name));
      const allSources = {
        system: commandHooks('echo system', 'system-hook'),
        user: commandHooks('echo user', 'user-hook'),
        project: commandHooks('echo project', 'project-hook'),
      };

      it('registers system hooks under the system source, before user and project hooks', async () => {
        const registry = await init(allSources);

        expect(
          registry.getAllHooks().map(({ source, config }) => ({
            source,
            name: config.name,
          })),
        ).toEqual([
          { source: HooksConfigSource.System, name: 'system-hook' },
          { source: HooksConfigSource.User, name: 'user-hook' },
          { source: HooksConfigSource.Project, name: 'project-hook' },
        ]);
      });

      // 【補足】getAllHooks() は登録順（system → user → project）だが、getHooksForEvent() は
      // ソース優先順位（project → user → system → extensions）で並べ替えて返すことを確認する。
      it('orders the hooks planned for an event by source priority: project, user, system, extensions', async () => {
        const registry = await init({
          ...allSources,
          extensions: [ext(commandHooks('echo extension', 'extension-hook'))],
        });

        expect(preHooks(registry).map(({ source }) => source)).toEqual([
          HooksConfigSource.Project,
          HooksConfigSource.User,
          HooksConfigSource.System,
          HooksConfigSource.Extensions,
        ]);
      });

      it('registers system-only hooks as system hooks, not user hooks', async () => {
        const registry = await init({
          system: commandHooks('echo system', 'system-hook'),
        });

        const allHooks = registry.getAllHooks();
        expect(allHooks).toHaveLength(1);
        expect(allHooks[0].source).toBe(HooksConfigSource.System);
        expect(
          allHooks.some(({ source }) => source === HooksConfigSource.User),
        ).toBe(false);
      });

      it('registers nothing and does not throw when there are no system hooks', async () => {
        mockConfig.getSystemHooks = vi.fn().mockReturnValue(undefined);

        const registry = new HookRegistry(mockConfig);
        await expect(registry.initialize()).resolves.toBeUndefined();

        expect(registry.getAllHooks()).toHaveLength(0);
      });

      it('keeps the same hook from system and user settings as two entries', async () => {
        // The duplicate key includes the source; this pins that established
        // behaviour so a change to the key is a deliberate one.
        //
        // 日本語
        // 重複判定のキーにはソースが含まれる。この確立済みの挙動を固定しておくことで、
        // キーを変更する場合はそれが意図的な変更になるようにする。
        const same = commandHooks('echo same', 'same-hook');
        const registry = await init({ system: same, user: same });

        expect(registry.getAllHooks().map(({ source }) => source)).toEqual([
          HooksConfigSource.System,
          HooksConfigSource.User,
        ]);
      });
    });

    it('should load hooks from getUserHooks regardless of trust', async () => {
      // The CLI filters workspace hooks before passing them to core, so core
      // loads whatever getUserHooks returns, even in an untrusted folder.
      //
      // 日本語
      // CLI がワークスペースのフックを core に渡す前にフィルターするので、core は
      // 未信頼のフォルダーであっても getUserHooks が返したものをそのまま読み込む。
      const registry = await init({
        trusted: false,
        user: pre(cmd('echo test', 'test-hook')),
      });

      expect(registry.getAllHooks()).toHaveLength(1);
      expect(registry.getAllHooks()[0].source).toBe(HooksConfigSource.User);
    });

    it('should load both user and project hooks in trusted folder', async () => {
      const registry = await init({
        trusted: true,
        user: pre(cmd('echo user', 'user-hook')),
        project: pre(cmd('echo project', 'project-hook')),
      });

      const allHooks = registry.getAllHooks();
      expect(allHooks).toHaveLength(2);
      // User hooks should have priority (lower number) over project hooks
      // ユーザーフックはプロジェクトフックより優先度が高い（番号が小さい）はず。
      // 【注意: 実装との差異】getHooksForEvent() の並び（上の 'orders the hooks planned...' テスト）では
      // project が user より先になる。ここで見ている getAllHooks() は登録順であり、優先度順ではない。
      expect(allHooks[0].source).toBe(HooksConfigSource.User);
      expect(allHooks[0].config.name).toBe('user-hook');
      expect(allHooks[1].source).toBe(HooksConfigSource.Project);
      expect(allHooks[1].config.name).toBe('project-hook');
    });

    it('should not load project hooks in untrusted folder', async () => {
      // Project hooks stay undefined: Config.getProjectHooks() checks trust.
      // プロジェクトフックは undefined のまま: 信頼の確認は Config.getProjectHooks() 側で行われる。
      const registry = await init({
        trusted: false,
        user: pre(cmd('echo user', 'user-hook')),
      });

      const allHooks = registry.getAllHooks();
      expect(allHooks).toHaveLength(1);
      expect(allHooks[0].source).toBe(HooksConfigSource.User);
      expect(allHooks[0].config.name).toBe('user-hook');
    });
  });

  // 【補足】getHooksForEvent(): 指定イベントの有効なフックだけを優先順位順で返すことを検証する。
  describe('getHooksForEvent', () => {
    it('should return hooks for specific event', async () => {
      const registry = await init({
        user: {
          ...pre(cmd('echo pre', 'pre-hook')),
          ...on(HookEventName.PostToolUse, {
            hooks: [cmd('echo post', 'post-hook')],
          }),
        },
      });

      const preToolHooks = preHooks(registry);
      expect(preToolHooks).toHaveLength(1);
      expect(preToolHooks[0].config.name).toBe('pre-hook');

      const postHooks = registry.getHooksForEvent(HookEventName.PostToolUse);
      expect(postHooks).toHaveLength(1);
      expect(postHooks[0].config.name).toBe('post-hook');
    });

    it('should register all hooks as enabled by default', async () => {
      const registry = await init({
        user: pre([
          cmd('echo first', 'first-hook'),
          cmd('echo second', 'second-hook'),
        ]),
      });

      const hooks = preHooks(registry);
      expect(hooks).toHaveLength(2);
      expect(hooks[0].enabled).toBe(true);
      expect(hooks[1].enabled).toBe(true);
    });

    it('should sort hooks by source priority', async () => {
      const registry = await init({
        user: pre(cmd('echo user', 'user-hook')),
        extensions: [ext(pre(cmd('echo extension', 'extension-hook')))],
      });

      const hooks = preHooks(registry);
      expect(hooks).toHaveLength(2);
      // User hooks have higher priority (lower number) than extensions
      // ユーザーフックは拡張機能より優先度が高い（番号が小さい）。
      expect(hooks[0].source).toBe(HooksConfigSource.User);
      expect(hooks[1].source).toBe(HooksConfigSource.Extensions);
    });
  });

  // 【補足】setHookEnabled(name, enabled): 名前一致の全エントリ（イベントをまたいでも）を有効/無効に切り替え、
  // 無効なものは getHooksForEvent() から除外されることを検証する。
  describe('setHookEnabled', () => {
    it('should disable an enabled hook', async () => {
      const registry = await init({ user: pre(cmd('echo test', 'test-hook')) });

      expect(preHooks(registry)).toHaveLength(1);
      registry.setHookEnabled('test-hook', false);
      expect(preHooks(registry)).toHaveLength(0);
    });

    it('should enable a disabled hook', async () => {
      const registry = await init({ user: pre(cmd('echo test', 'test-hook')) });

      registry.setHookEnabled('test-hook', false);
      expect(preHooks(registry)).toHaveLength(0);
      registry.setHookEnabled('test-hook', true);
      expect(preHooks(registry)).toHaveLength(1);
    });

    it('should update all hooks with matching name', async () => {
      const registry = await init({
        user: {
          ...pre(cmd('echo 1', 'same-name')),
          ...on(HookEventName.PostToolUse, {
            hooks: [cmd('echo 2', 'same-name')],
          }),
        },
      });
      const postHooks = () =>
        registry.getHooksForEvent(HookEventName.PostToolUse);

      expect(registry.getAllHooks()).toHaveLength(2);
      expect(preHooks(registry)).toHaveLength(1);
      expect(postHooks()).toHaveLength(1);

      registry.setHookEnabled('same-name', false);

      expect(preHooks(registry)).toHaveLength(0);
      expect(postHooks()).toHaveLength(0);
    });
  });

  // 【補足】フック設定の検証。必須フィールドを欠くもの・不正な type は破棄し、未対応のフィールドは
  // 警告付きで無視または破棄する（FeedbackEmitter 経由でユーザーに警告を出す）。
  describe('hook validation', () => {
    itCounts([
      [
        'should discard hooks with invalid type',
        {
          user: pre({
            type: 'invalid-type',
            command: 'echo test',
          } as unknown as HookConfig),
        },
        0,
      ],
      [
        'should discard command hooks without command field',
        { user: pre({ type: HookType.Command } as HookConfig) },
        0,
      ],
      [
        'should discard HTTP hooks without url field',
        { user: pre({ type: HookType.Http } as HookConfig) },
        0,
      ],
      [
        'should discard function hooks without callback field',
        {
          user: on(HookEventName.SessionStart, {
            hooks: [{ type: HookType.Function } as HookConfig],
          }),
        },
        0,
      ],
    ]);

    it('should accept valid HTTP hooks with url', async () => {
      const registry = await init({
        user: pre({
          type: HookType.Http,
          url: 'http://localhost:8080/hook',
          name: 'http-hook',
        }),
      });

      expect(registry.getAllHooks()).toHaveLength(1);
      expect(registry.getAllHooks()[0].config.type).toBe(HookType.Http);
    });

    it('should accept valid function hooks with callback', async () => {
      const callback = vi.fn();
      const registry = await init({
        user: on(HookEventName.SessionStart, {
          hooks: [
            {
              type: HookType.Function,
              callback,
              name: 'function-hook',
              errorMessage: 'Error occurred',
            },
          ],
        }),
      });

      expect(registry.getAllHooks()).toHaveLength(1);
      expect(registry.getAllHooks()[0].config.type).toBe(HookType.Function);
    });

    it('should skip invalid event names', async () => {
      const user = {
        InvalidEventName: [{ hooks: [cmd('echo test')] }],
      } as HooksMap;
      const registry = await init({ user }, mockFeedbackEmitter);

      expect(registry.getAllHooks()).toHaveLength(0);
      expect(mockFeedbackEmitter.emitFeedback).toHaveBeenCalledWith(
        'warning',
        'Hook event "InvalidEventName" from user config is not supported and was skipped.',
      );
    });

    // 【補足】Claude Code 互換の設定のうち Qwen Code が未対応のもの（mcp_tool/agent 型、args、onFailure 等）の扱い。
    // warnings() は emitFeedback に渡された警告メッセージ一覧、register() はユーザー設定として登録する。
    describe('unsupported configuration', () => {
      const warnings = () =>
        vi
          .mocked(mockFeedbackEmitter.emitFeedback)
          .mock.calls.map(([, message]) => message);
      const register = (hooks: unknown[]) =>
        init({ user: pre(hooks as HookConfig[]) }, mockFeedbackEmitter);

      it('skips an unsupported type with a warning', async () => {
        const registry = await register([
          { type: 'mcp_tool', server: 'scanner', tool: 'scan' },
          { type: 'agent', prompt: 'Verify the tests pass' },
        ]);
        expect(registry.getAllHooks()).toHaveLength(0);
        expect(warnings()).toEqual([
          'Hook #1 in entry #1 for PreToolUse from user config has a missing or unsupported "type" and was skipped.',
          'Hook #2 in entry #1 for PreToolUse from user config has a missing or unsupported "type" and was skipped.',
        ]);
      });

      it('skips a hook missing its required field with a warning', async () => {
        const registry = await register([
          { type: HookType.Http, name: 'audit' },
        ]);
        expect(registry.getAllHooks()).toHaveLength(0);
        expect(warnings()).toEqual([
          'Hook #1 in entry #1 for PreToolUse from user config has no "url" and was skipped.',
        ]);
      });

      // 【補足】args を持つコマンドフックは未対応なので破棄（空配列なら許容）。HTTP/prompt フックの args は
      // 単に無関係なフィールドとして残すこと。
      it('only skips command hooks with args other than an empty list', async () => {
        const registry = await register([
          { type: HookType.Command, command: 'node', args: ['check.js'] },
          { type: HookType.Command, command: '/hooks/check.sh', args: [] },
          {
            type: HookType.Http,
            url: 'https://audit.example',
            args: ['extra'],
          },
          { type: HookType.Prompt, prompt: 'Review', args: ['extra'] },
        ]);
        expect(registry.getAllHooks().map((e) => e.config)).toMatchObject([
          { command: '/hooks/check.sh' },
          { url: 'https://audit.example' },
          { prompt: 'Review' },
        ]);
        expect(warnings()).toEqual([
          'Hook #1 in entry #1 for PreToolUse from user config uses "args", which Qwen Code does not support yet, and was skipped.',
        ]);
      });

      // 【補足】コマンドフックの onFailure/if/once は未対応なので無視して登録し、警告を 1 件出す。
      // HTTP フックの once は対応済みなので警告は出ない。
      it('keeps a hook whose unsupported fields are ignored, with a warning', async () => {
        const registry = await register([
          {
            type: HookType.Command,
            command: 'guard.sh',
            if: 'Bash(rm *)',
            onFailure: 'block',
            once: true,
          },
          { type: HookType.Http, url: 'https://audit.example', once: true },
        ]);
        expect(registry.getAllHooks()).toHaveLength(2);
        expect(warnings()).toEqual([
          'Hook #1 in entry #1 for PreToolUse from user config sets "onFailure", "if", "once", which Qwen Code does not support yet; ignored.',
        ]);
      });

      // 【補足】セキュリティのテスト。設定中の ${AUDIT_AUTH} は環境変数展開（resolveEnvVarsInObject）で
      // 秘密値に置き換わっている。警告メッセージにもデバッグログにも、その秘密値が含まれないこと
      // （警告は「Hook #n in entry #m」のように位置で示し、値そのものを出さない）。
      it('keeps resolved hook values out of warnings and debug diagnostics', async () => {
        const secret = 'synthetic-hook-credential';
        const hooks = resolveEnvVarsInObject(
          [
            {
              type: HookType.Command,
              command: 'audit ${AUDIT_AUTH}',
              args: ['x'],
            },
            {
              type: HookType.Http,
              url: 'https://a.test/${AUDIT_AUTH}',
              onFailure: 'block',
            },
            { type: '${AUDIT_AUTH}', name: '${AUDIT_AUTH}' },
          ],
          { AUDIT_AUTH: secret },
        );
        expect(hooks[0]?.command).toContain(secret);
        await register(hooks);
        expect(warnings()).toHaveLength(3);
        expect(JSON.stringify(warnings())).not.toContain(secret);
        expect(JSON.stringify(debugWarn.mock.calls)).not.toContain(secret);
      });

      // 【補足】未対応フィールドでも、既定値と同じ（false や空文字）なら実質的に無効なので警告しないこと。
      it('accepts explicit no-op defaults without warning', async () => {
        const registry = await register([
          {
            type: HookType.Command,
            command: 'guard.sh',
            asyncRewake: false,
            if: '',
            once: false,
          },
        ]);
        expect(registry.getAllHooks()).toHaveLength(1);
        expect(warnings()).toEqual([]);
      });

      // 【補足】未知のイベント名を警告に載せる際、制御文字（\u0007）を除去し、長さを制限して "..." を付けること。
      // 切り詰め位置でサロゲートペア（絵文字 😀 は UTF-16 で 2 コード単位）を分断しないことも確認する。
      it('sanitizes and bounds an unknown event name without splitting an emoji', async () => {
        const prefix = `Unknown${'x'.repeat(52)}😀`;
        const event = `\u0007${prefix}${'x'.repeat(80)}`;
        await init({ user: { [event]: [] } as HooksMap }, mockFeedbackEmitter);
        expect(warnings()).toEqual([
          `Hook event "${prefix}..." from user config is not supported and was skipped.`,
        ]);
      });
    });

    // 【補足】hooks 設定内の enabled/disabled はイベント名ではなく設定用フィールドなので、
    // フック定義として扱わずに読み飛ばすこと。
    it('should skip hooks config fields like enabled and disabled', async () => {
      const user = {
        enabled: ['hook1'],
        disabled: ['hook2'],
        ...pre(cmd('echo test', 'valid-hook')),
      } as HooksMap;
      const registry = await init({ user });

      expect(registry.getAllHooks()).toHaveLength(1);
      expect(registry.getAllHooks()[0].config.name).toBe('valid-hook');
    });
  });

  // 【補足】重複検出。同じ設定が複数回書かれていても 1 件にまとめ、matcher や sequential が違えば別物として残す。
  describe('duplicate detection', () => {
    itCounts([
      [
        'should skip duplicate hooks with same name+source+event+matcher+sequential',
        {
          user: pre(
            [cmd('echo test', 'dup-hook'), cmd('echo test', 'dup-hook')],
            { matcher: '*.ts', sequential: true },
          ),
        },
        1,
      ],
      [
        'should allow hooks with same name but different matcher',
        {
          user: on(
            HookEventName.PreToolUse,
            { matcher: '*.ts', hooks: [cmd('echo ts', 'my-hook')] },
            { matcher: '*.js', hooks: [cmd('echo js', 'my-hook')] },
          ),
        },
        2,
      ],
      [
        'should allow hooks with same name but different sequential',
        {
          user: on(
            HookEventName.PreToolUse,
            { sequential: true, hooks: [cmd('echo seq', 'my-hook')] },
            { sequential: false, hooks: [cmd('echo par', 'my-hook')] },
          ),
        },
        2,
      ],
      [
        'should skip truly duplicate unnamed prompt hooks with identical prompt',
        {
          user: pre([
            { type: HookType.Prompt, prompt: 'This is a test prompt' },
            { type: HookType.Prompt, prompt: 'This is a test prompt' },
          ]),
        },
        1,
      ],
    ]);

    it('should distinguish unnamed prompt hooks with same prefix but different content', async () => {
      // Two unnamed prompt hooks sharing their first 30 chars must both register.
      // 先頭 30 文字が同じ名前なしの prompt フック 2 つは、両方とも登録されなければならない
      // （【補足】識別キーにプロンプトの先頭だけを使うと誤って重複扱いされるので、その退行を防ぐ）。
      const prompt = (ending: string) => ({
        type: HookType.Prompt as const,
        prompt: `This is a very long prompt that exceeds thirty characters and has ending ${ending}`,
      });
      const registry = await init({ user: pre([prompt('A'), prompt('B')]) });

      const hooks = registry.getAllHooks();
      expect(hooks).toHaveLength(2);
      expect(hooks[0].config.type).toBe(HookType.Prompt);
      expect(hooks[1].config.type).toBe(HookType.Prompt);
    });
  });

  // 【補足】拡張機能のフック: 有効（isActive）な拡張機能のものだけを Extensions ソースとして読み込む。
  describe('extension hooks', () => {
    it('should process hooks from active extensions', async () => {
      const registry = await init({
        extensions: [ext(pre(cmd('echo ext', 'ext-hook')))],
      });

      const allHooks = registry.getAllHooks();
      expect(allHooks).toHaveLength(1);
      expect(allHooks[0].source).toBe(HooksConfigSource.Extensions);
      expect(allHooks[0].config.name).toBe('ext-hook');
    });

    itCounts([
      [
        'should skip hooks from inactive extensions',
        { extensions: [ext(pre(cmd('echo ext')), false)] },
        0,
      ],
      [
        'should process multiple extensions',
        {
          extensions: [
            ext(pre(cmd('echo ext1', 'ext1-hook'))),
            ext(pre(cmd('echo ext2', 'ext2-hook'))),
          ],
        },
        2,
      ],
    ]);
  });

  // 【補足】定義側の matcher / sequential がエントリに保持され、config にも source が書き込まれることを検証する。
  describe('hook metadata', () => {
    it('should preserve matcher in registry entry', async () => {
      const registry = await init({
        user: pre(cmd('echo test', 'matcher-hook'), {
          matcher: 'ReadFileTool',
        }),
      });
      expect(registry.getAllHooks()[0].matcher).toBe('ReadFileTool');
    });

    it('should preserve sequential flag in registry entry', async () => {
      const registry = await init({
        user: pre(cmd('echo test', 'seq-hook'), { sequential: true }),
      });
      expect(registry.getAllHooks()[0].sequential).toBe(true);
    });

    it('should add source to hook config', async () => {
      const registry = await init({
        user: pre(cmd('echo test', 'source-hook')),
      });
      expect(
        (registry.getAllHooks()[0].config as { source?: unknown }).source,
      ).toBe(HooksConfigSource.User);
    });
  });

  // 【補足】addAgentHooks(): サブエージェント定義のフロントマターに書かれたフックを、そのエージェントの
  // 実行中だけ一時的にレジストリへ追加する API。戻り値は登録解除用のコールバック関数。
  // source は Session、agentScope にエージェント識別子が付く。
  describe('addAgentHooks — per-agent frontmatter ephemeral entries', () => {
    // 【補足】登録途中で例外が起きたら（getter が throw する壊れた定義）、途中まで追加した分を巻き戻し、
    // 既存エントリだけが残ること（原子性の確認）。
    it('rolls back partially registered entries when registration throws', async () => {
      const registry = await init();
      const valid = {
        hooks: [{ type: HookType.Command as const, command: 'echo valid' }],
      };
      registry.addAgentHooks(
        { [HookEventName.PreToolUse]: [valid] },
        'existing',
        {
          owner: { sessionId: 's', agentId: 'existing' },
        },
      );
      const broken = {
        get hooks(): HookConfig[] {
          throw new Error('broken definition');
        },
      };
      expect(() =>
        registry.addAgentHooks(
          { [HookEventName.PreToolUse]: [valid, broken] },
          'new',
          {
            owner: { sessionId: 's', agentId: 'new' },
          },
        ),
      ).toThrow('broken definition');
      expect(registry.getAllHooks()).toHaveLength(1);
      expect(registry.getAllHooks()[0].agentScope).toBe('existing');
    });

    it('appends entries tagged with agentScope and returns an unregister callback', async () => {
      const registry = await init();
      expect(registry.getAllHooks()).toHaveLength(0);

      const unregister = registry.addAgentHooks(
        bash('echo per-agent', 'agent-hook'),
        'agent:test:abc',
        { owner: { sessionId: 'session-1', agentId: 'agent-1' } },
      );

      const after = registry.getAllHooks();
      expect(after).toHaveLength(1);
      expect(after[0].source).toBe(HooksConfigSource.Session);
      expect(after[0].agentScope).toBe('agent:test:abc');

      unregister();
      expect(registry.getAllHooks()).toHaveLength(0);
    });

    it('coexists with session/user hooks of the same identity', async () => {
      const userHooks = bash('echo same', 'shared');
      const registry = await init({ user: userHooks });
      expect(registry.getAllHooks()).toHaveLength(1);

      // Same identity, different source path (Session + agentScope): must NOT
      // be deduped against the user-source entry.
      //
      // 日本語
      // 識別情報は同じだが経路が違う（Session + agentScope）: ユーザーソースのエントリと
      // 重複扱いして除去してはならない。
      registry.addAgentHooks(userHooks, 'agent:test:def', {
        owner: { sessionId: 'session-1', agentId: 'agent-1' },
      });
      const after = registry.getAllHooks();
      expect(after).toHaveLength(2);
      // Pin the scope tag itself as part of the dedup key, not just the count:
      // dropping `agentScope` from the check could still yield 2 entries by
      // ordering luck.
      //
      // 日本語
      // 件数だけでなく、スコープタグそのものが重複判定キーの一部であることを固定する:
      // 判定から `agentScope` を外しても、並び順の偶然で 2 件になってしまう可能性があるため。
      expect(
        after.some(
          (e) =>
            e.source === HooksConfigSource.User && e.agentScope === undefined,
        ),
      ).toBe(true);
      expect(
        after.some(
          (e) =>
            e.source === HooksConfigSource.Session &&
            e.agentScope === 'agent:test:def',
        ),
      ).toBe(true);
    });

    // 【補足】同時に動く 2 つのエージェントが同一のフックを登録しても、それぞれ別エントリとして保持し、
    // 片方の解除がもう片方のエントリを消さないこと。
    it('two concurrent agents each keep their own copy of an identical hook', async () => {
      const registry = await init();
      const sameHooks = on(HookEventName.PostToolUse, {
        hooks: [cmd('echo done', 'h')],
      });

      const u1 = registry.addAgentHooks(sameHooks, 'agent:a:1', {
        owner: { sessionId: 'session-1', agentId: 'agent-1' },
      });
      const u2 = registry.addAgentHooks(sameHooks, 'agent:b:2', {
        owner: { sessionId: 'session-1', agentId: 'agent-1' },
      });

      expect(registry.getAllHooks()).toHaveLength(2);
      u1();
      const remaining = registry.getAllHooks();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].agentScope).toBe('agent:b:2');
      u2();
      expect(registry.getAllHooks()).toHaveLength(0);
    });

    // 【補足】reloadConfiguredHooks() は settings 由来のエントリだけを作り直し、
    // 実行中エージェントの一時エントリは残すこと。
    it('preserves agent-scoped hooks when configured hooks reload', async () => {
      const registry = await init({ user: bash('echo user', 'user-hook') });
      registry.addAgentHooks(
        bash('echo agent', 'agent-hook'),
        'agent:test:reload',
        { owner: { sessionId: 'session-1', agentId: 'agent-1' } },
      );

      mockConfig.getUserHooks = vi.fn().mockReturnValue(undefined);
      await registry.reloadConfiguredHooks();

      const after = registry.getAllHooks();
      expect(after).toHaveLength(1);
      expect(after[0].source).toBe(HooksConfigSource.Session);
      expect(after[0].agentScope).toBe('agent:test:reload');
    });

    it('preserves configured hook enabled state when hooks reload', async () => {
      const registry = await init({ user: bash('echo user', 'user-hook') });
      registry.setHookEnabled('user-hook', false);

      expect(preHooks(registry)).toHaveLength(0);

      await registry.reloadConfiguredHooks();

      const after = registry.getAllHooks();
      expect(after).toHaveLength(1);
      expect(after[0].enabled).toBe(false);
      expect(preHooks(registry)).toHaveLength(0);
    });

    // 【補足】reload 中に設定の取得が例外を投げたら、エラーを呼び出し元へ伝えつつ、
    // レジストリの中身は reload 前の状態に完全に戻すこと（中途半端な状態を残さない）。
    it('restores all previous hooks when configured hooks reload fails', async () => {
      const registry = await init({ user: bash('echo user', 'user-hook') });
      registry.addAgentHooks(
        bash('echo agent', 'agent-hook'),
        'agent:test:reload-failure',
        { owner: { sessionId: 'session-1', agentId: 'agent-1' } },
      );

      const before = registry.getAllHooks();
      mockConfig.getUserHooks = vi.fn(() => {
        throw new Error('reload failed');
      });

      await expect(registry.reloadConfiguredHooks()).rejects.toThrow(
        'reload failed',
      );

      expect(registry.getAllHooks()).toEqual(before);
    });

    it('silently keeps entries when the hooks payload is empty', async () => {
      const registry = await init();
      const unregister = registry.addAgentHooks({}, 'agent:empty:0', {
        owner: { sessionId: 'session-1', agentId: 'agent-1' },
      });
      expect(registry.getAllHooks()).toHaveLength(0);
      // No-op unregister should not throw
      // 何もしない登録解除でも例外を投げないこと。
      unregister();
      expect(registry.getAllHooks()).toHaveLength(0);
    });
  });

  // 【補足】reload 時の有効/無効状態の引き継ぎを検証するグループ。名前付きフックは name をキーに状態を
  // 引き継ぐので、ディスク上でコマンド/URL/プロンプト本文を編集しても無効のまま維持される。
  // 名前を変えた場合は別フック扱いで有効に戻り、対応先が無くなった旧キーについてデバッグ警告を 1 回出す。
  // 名前なしフックは安定した識別子が無いため、個別の無効化自体を受け付けない。
  describe('reloadConfiguredHooks — stable enabled-state keying', () => {
    beforeEach(() => {
      debugWarn.mockClear();
    });
    it('preserves disabled state of a named command hook when its command is edited on disk', async () => {
      const userHooks = {
        [HookEventName.PreToolUse]: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: HookType.Command,
                command: 'echo old-command',
                name: 'my-named-hook',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(userHooks);

      const registry = new HookRegistry(mockConfig);
      await registry.initialize();
      registry.setHookEnabled('my-named-hook', false);
      expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toHaveLength(
        0,
      );
      const editedHooks = {
        [HookEventName.PreToolUse]: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: HookType.Command,
                command: 'echo new-command',
                name: 'my-named-hook',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(editedHooks);

      await registry.reloadConfiguredHooks();

      const after = registry.getAllHooks();
      expect(after).toHaveLength(1);
      expect((after[0].config as { command: string }).command).toBe(
        'echo new-command',
      );
      expect(after[0].enabled).toBe(false);
      expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toHaveLength(
        0,
      );
      expect(debugWarn).not.toHaveBeenCalled();
    });

    it('preserves disabled state of a named HTTP hook when its URL is edited on disk', async () => {
      const userHooks = {
        [HookEventName.PreToolUse]: [
          {
            hooks: [
              {
                type: HookType.Http,
                url: 'http://old.example.com/hook',
                name: 'my-http-hook',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(userHooks);

      const registry = new HookRegistry(mockConfig);
      await registry.initialize();
      registry.setHookEnabled('my-http-hook', false);
      expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toHaveLength(
        0,
      );

      const editedHooks = {
        [HookEventName.PreToolUse]: [
          {
            hooks: [
              {
                type: HookType.Http,
                url: 'http://new.example.com/hook',
                name: 'my-http-hook',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(editedHooks);

      await registry.reloadConfiguredHooks();

      const after = registry.getAllHooks();
      expect(after).toHaveLength(1);
      expect((after[0].config as { url: string }).url).toBe(
        'http://new.example.com/hook',
      );
      expect(after[0].enabled).toBe(false);
      expect(debugWarn).not.toHaveBeenCalled();
    });

    it('preserves disabled state of a named prompt hook when its prompt text is edited on disk', async () => {
      const userHooks = {
        [HookEventName.PreToolUse]: [
          {
            hooks: [
              {
                type: HookType.Prompt,
                prompt: 'Evaluate this tool call for safety (old)',
                name: 'my-prompt-hook',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(userHooks);

      const registry = new HookRegistry(mockConfig);
      await registry.initialize();
      registry.setHookEnabled('my-prompt-hook', false);
      expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toHaveLength(
        0,
      );

      const editedHooks = {
        [HookEventName.PreToolUse]: [
          {
            hooks: [
              {
                type: HookType.Prompt,
                prompt: 'Evaluate this tool call for safety (new)',
                name: 'my-prompt-hook',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(editedHooks);

      await registry.reloadConfiguredHooks();

      const after = registry.getAllHooks();
      expect(after).toHaveLength(1);
      expect((after[0].config as { prompt: string }).prompt).toBe(
        'Evaluate this tool call for safety (new)',
      );
      expect(after[0].enabled).toBe(false);
      expect(debugWarn).not.toHaveBeenCalled();
    });

    it('refuses to disable an unnamed command hook individually', async () => {
      const userHooks = {
        [HookEventName.PreToolUse]: [
          {
            hooks: [
              {
                type: HookType.Command,
                command: 'echo unnamed',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(userHooks);

      const registry = new HookRegistry(mockConfig);
      await registry.initialize();

      registry.setHookEnabled('echo unnamed', false);

      const hooks = registry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect(hooks[0].enabled).toBe(true);
      expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toHaveLength(
        1,
      );
    });

    it('resets disabled state when a hook is renamed on disk', async () => {
      const userHooks = {
        [HookEventName.PreToolUse]: [
          {
            hooks: [
              {
                type: HookType.Command,
                command: 'echo test',
                name: 'old-name',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(userHooks);

      const registry = new HookRegistry(mockConfig);
      await registry.initialize();
      registry.setHookEnabled('old-name', false);
      expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toHaveLength(
        0,
      );

      const renamedHooks = {
        [HookEventName.PreToolUse]: [
          {
            hooks: [
              {
                type: HookType.Command,
                command: 'echo test',
                name: 'new-name',
              },
            ],
          },
        ],
      };
      mockConfig.getUserHooks = vi.fn().mockReturnValue(renamedHooks);

      await registry.reloadConfiguredHooks();

      const after = registry.getAllHooks();
      expect(after).toHaveLength(1);
      expect(after[0].config.name).toBe('new-name');
      expect(after[0].enabled).toBe(true);
      expect(registry.getHooksForEvent(HookEventName.PreToolUse)).toHaveLength(
        1,
      );
      // The reload warning should fire exactly once for the orphaned key
      // 対応先を失ったキー（old-name）について、reload の警告がちょうど 1 回出るはず。
      expect(debugWarn).toHaveBeenCalledTimes(1);
      expect(debugWarn.mock.calls[0][0]).toContain(
        'did not match any entry after reload',
      );
    });
  });

  // 【補足】getAllHooks() は内部配列ではなくコピーを返すこと（呼び出し側の変更が内部状態を壊さないように）。
  describe('getAllHooks', () => {
    it('should return a copy of entries array', async () => {
      const registry = await init({ user: pre(cmd('echo test', 'test-hook')) });

      const hooks1 = registry.getAllHooks();
      const hooks2 = registry.getAllHooks();

      expect(hooks1).toEqual(hooks2);
      expect(hooks1).not.toBe(hooks2); // Different array reference （別の配列参照）
    });
  });
});
