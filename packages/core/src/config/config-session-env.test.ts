/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

// Tests for Config's module-level `sessionEnvClaimed` / `modelEnvClaimed`
// guards: only the first Config in a process sets QWEN_CODE_SESSION_ID /
// QWEN_CODE_MODEL, so throwaway instances (e.g. telemetry-only) cannot
// overwrite the real session's values. Each test gets a fresh module scope,
// resetting the module-level flags.
//
// 日本語
// Config のモジュール単位の `sessionEnvClaimed` と `modelEnvClaimed` を検証する。
// 同じプロセスで QWEN_CODE_SESSION_ID と QWEN_CODE_MODEL を設定できるのは最初の Config だけ。
// これによりテレメトリー専用などの一時的なインスタンスが、
// 実際のセッションの値を上書きできない。テストごとに新しいモジュールスコープを使い、
// モジュール単位のフラグを初期化する。

// Shared mocks needed by Config constructor
//
// 日本語
// Config のコンストラクターで必要となる共通モック。
vi.mock('node:fs');
vi.mock('node:fs/promises');
vi.mock('../telemetry/index.js', () => ({
  QwenLogger: vi.fn().mockImplementation(() => ({
    logStartSessionEvent: vi.fn().mockResolvedValue(undefined),
    logEndSessionEvent: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
  DEFAULT_TELEMETRY_TARGET: 'none',
  DEFAULT_OTLP_ENDPOINT: '',
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH: 1024 * 1024,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT: 100 * 1024 * 1024,
  isTelemetrySdkInitialized: vi.fn().mockReturnValue(false),
  shutdownTelemetry: vi.fn().mockResolvedValue(undefined),
  refreshSessionContext: vi.fn(),
  logSessionEnd: vi.fn(),
}));
vi.mock('../core/contentGenerator.js', () => ({
  resolveContentGeneratorConfigWithSources: vi.fn().mockReturnValue({
    config: { model: 'test-model', apiKey: 'test-key' },
    sources: {},
  }),
  createContentGeneratorConfig: vi.fn().mockReturnValue({}),
  createContentGenerator: vi.fn().mockReturnValue({}),
  AuthType: { USE_GEMINI: 'gemini', QWEN_OAUTH: 'qwen-oauth' },
}));
vi.mock('../core/baseLlmClient.js');
vi.mock('../core/toolHookTriggers.js', () => ({
  fireNotificationHook: vi.fn().mockResolvedValue({}),
}));
vi.mock('../services/skillManager.js', () => {
  const SkillManagerMock = vi.fn();
  SkillManagerMock.prototype.startWatching = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.refreshCache = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.stopWatching = vi.fn();
  SkillManagerMock.prototype.listSkills = vi.fn().mockResolvedValue([]);
  SkillManagerMock.prototype.addChangeListener = vi.fn();
  SkillManagerMock.prototype.removeChangeListener = vi.fn();
  SkillManagerMock.prototype.matchAndActivateByPath = vi
    .fn()
    .mockResolvedValue([]);
  SkillManagerMock.prototype.matchAndActivateByPaths = vi
    .fn()
    .mockResolvedValue([]);
  return { SkillManager: SkillManagerMock };
});
vi.mock('../subagents/subagent-manager.js', () => {
  const SubagentManagerMock = vi.fn();
  SubagentManagerMock.prototype.loadSessionSubagents = vi.fn();
  SubagentManagerMock.prototype.addChangeListener = vi
    .fn()
    .mockReturnValue(() => {});
  SubagentManagerMock.prototype.listSubagents = vi.fn().mockResolvedValue([]);
  return { SubagentManager: SubagentManagerMock };
});
vi.mock('../ide/ide-client.js', () => ({
  IdeClient: {
    getInstance: vi.fn().mockResolvedValue({
      getConnectionStatus: vi.fn(),
      initialize: vi.fn(),
      shutdown: vi.fn(),
    }),
  },
}));
vi.mock('../utils/memory-constants.js', () => ({
  setMemoryFilename: vi.fn(),
}));

import * as fs from 'node:fs';
import type { Mock } from 'vitest';
import type { ConfigParameters } from './config.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';

const baseParams: ConfigParameters = {
  cwd: '/tmp',
  targetDir: '/tmp',
  debugMode: false,
  model: 'test-model',
  telemetry: { enabled: false },
  usageStatisticsEnabled: false,
  overrideExtensions: [],
};

// Each test re-imports config.js's full transitive module graph cold
// (afterEach calls vi.resetModules() so the module-level sessionEnvClaimed
// flag resets). That cold transform+evaluate runs several seconds and, under
// a contended CI runner, crosses the 5s default — a flaky timeout, not a hang.
// The reset is load-bearing for what these tests check, so give them headroom.
//
// 日本語
// 各テストは config.js の推移的な依存モジュール一式を新たに読み込む。
// afterEach の vi.resetModules() がモジュール単位の
// sessionEnvClaimed フラグをリセットするため。変換から評価までやり直すのに数秒かかり、
// CI ランナーが混み合うと既定の5秒を超える。ハングではなく不安定なタイムアウトになる。
// リセットはテストの目的に必要なので、制限時間に余裕を持たせる。
const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

const ENV_KEYS = [
  'QWEN_CODE_SESSION_ID',
  'QWEN_CODE_MODEL',
  'QWEN_CODE_MODEL_IDENTITY',
] as const;
const originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }

  (fs.existsSync as Mock).mockReturnValue(true);
  (fs.readdirSync as Mock).mockReturnValue([]);
  (fs.statSync as Mock).mockReturnValue({
    isDirectory: vi.fn().mockReturnValue(true),
  });
  vi.mocked(fs.realpathSync).mockImplementation((p) => String(p));
  (fs.mkdirSync as Mock).mockImplementation(() => undefined);
  (fs.writeFileSync as Mock).mockImplementation(() => undefined);
  (fs.renameSync as Mock).mockImplementation(() => undefined);
  (fs.copyFileSync as Mock).mockImplementation(() => undefined);
  (fs.unlinkSync as Mock).mockImplementation(() => undefined);
  (fs.readFileSync as Mock).mockImplementation(() => undefined);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] !== undefined) {
      process.env[key] = originalEnv[key];
    } else {
      delete process.env[key];
    }
  }
  vi.resetModules();
});

const PROVIDER_A = 'https://provider-a.example/v1';

/**
 * Loads Config and the mocked contentGenerator from the same cold module
 * graph, so the re-mocks below are what refreshAuth actually calls.
 *
 * 日本語
 * 同じ初期読み込みの依存関係から Config とモック済み contentGenerator を読み込む。これにより refreshAuth は下で設定し直したモックを実際に呼び出す。
 */
async function loadWithAuth() {
  const { Config } = await import('./config.js');
  const { resolveContentGeneratorConfigWithSources, AuthType } = await import(
    '../core/contentGenerator.js'
  );
  /** The next refreshAuth resolves `model`, at `baseUrl` when given. （次の refreshAuth は `model` を解決する。`baseUrl` が指定されていればそこを使う。） */
  const resolveAuthTo = (model: string, baseUrl?: string) =>
    vi.mocked(resolveContentGeneratorConfigWithSources).mockReturnValue({
      config: (baseUrl === undefined
        ? { model, apiKey: 'k' }
        : { model, apiKey: 'k', baseUrl }) as ContentGeneratorConfig,
      sources: {},
    });
  const refreshAuth = (config: InstanceType<typeof Config>) =>
    config.refreshAuth(AuthType.USE_GEMINI);
  /** resolveAuthTo, then a new Config whose auth is refreshed once. （resolveAuthTo を実行し、新しい Config を作って認証を一度更新する。） */
  async function authedConfig(model: string, baseUrl?: string) {
    resolveAuthTo(model, baseUrl);
    const config = new Config({ ...baseParams });
    await refreshAuth(config);
    return config;
  }
  return { Config, resolveAuthTo, refreshAuth, authedConfig };
}

describe('Config sessionEnvClaimed guard', () => {
  it('first Config sets process.env QWEN_CODE_SESSION_ID to its sessionId', async () => {
    const { Config } = await import('./config.js');
    const config = new Config({ ...baseParams });

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(config.getSessionId());
  });

  it('subsequent Config does not overwrite the env var set by the first', async () => {
    const { Config } = await import('./config.js');
    const firstConfig = new Config({ ...baseParams });
    const firstSessionId = firstConfig.getSessionId();

    // Second Config (e.g. telemetry-only throwaway instance)
    //
    // 日本語
    // 二つ目の Config。テレメトリー専用などの一時的なインスタンス。
    const secondConfig = new Config({
      ...baseParams,
      sessionId: 'throwaway-session-id',
    });

    // The env var should still be the first config's session ID
    //
    // 日本語
    // 環境変数には最初の Config のセッション ID が残る。
    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(firstSessionId);
    expect(process.env['QWEN_CODE_SESSION_ID']).not.toBe(
      secondConfig.getSessionId(),
    );
  });

  it('startNewSession updates env var to the new session ID', async () => {
    const { Config } = await import('./config.js');
    const config = new Config({ ...baseParams });
    const originalSessionId = config.getSessionId();

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe(originalSessionId);

    // Simulate /clear or session switch
    //
    // 日本語
    // /clear またはセッションの切り替えを再現する。
    config.startNewSession('new-session-uuid-123');

    expect(process.env['QWEN_CODE_SESSION_ID']).toBe('new-session-uuid-123');
    expect(process.env['QWEN_CODE_SESSION_ID']).not.toBe(originalSessionId);
  });

  it('startNewSession forgets the autofix-pr watches the sessions confirmed, so a resumed one asks again', async () => {
    const { Config } = await import('./config.js');
    const grants = await import('../tools/autofix-pr-grants.js');
    const config = new Config({ ...baseParams });
    const first = config.getSessionId();
    const watch = {
      pr: 7,
      repo: 'o/r',
      host: null,
      targetDir: '/repo',
      preparedAt: null,
      worktree: '/w',
      authorCanPush: true,
    };
    grants.recordConfirmedWatch(first, watch);
    // `/resume` of a session left earlier comes back under its old id.
    //
    // 日本語
    // 以前離れたセッションを `/resume` すると、元の ID で再開する。
    grants.recordConfirmedWatch('resumed-session', watch);
    config.startNewSession('resumed-session');
    expect(grants.confirmedWatch(first, 7)).toBeUndefined();
    expect(grants.confirmedWatch('resumed-session', 7)).toBeUndefined();
  });

  it('shutdown forgets them too, so a daemon that loads the session again asks again', async () => {
    const { Config } = await import('./config.js');
    const grants = await import('../tools/autofix-pr-grants.js');
    const config = new Config({ ...baseParams, sessionId: 'daemon-session' });
    grants.recordConfirmedWatch('daemon-session', {
      pr: 7,
      repo: 'o/r',
      host: null,
      targetDir: '/repo',
      preparedAt: null,
      worktree: '/w',
      authorCanPush: true,
    });
    await config.shutdown({ shutdownTelemetry: false });
    expect(grants.confirmedWatch('daemon-session', 7)).toBeUndefined();
  });
});

describe('Config modelEnvClaimed guard', () => {
  it('first Config publishes its model to QWEN_CODE_MODEL', async () => {
    const { Config } = await import('./config.js');
    new Config({ ...baseParams });

    expect(process.env['QWEN_CODE_MODEL']).toBe('test-model');
  });

  it('a later Config does not overwrite the claimed slot', async () => {
    const { Config } = await import('./config.js');
    new Config({ ...baseParams });

    // Second Config (daemon side-session or telemetry-only throwaway)
    //
    // 日本語
    // 二つ目の Config。デーモンの別セッションやテレメトリー専用の一時インスタンスなど。
    new Config({ ...baseParams, model: 'other-model' });

    expect(process.env['QWEN_CODE_MODEL']).toBe('test-model');
  });

  it('only the claiming Config republishes on setModel', async () => {
    const { Config } = await import('./config.js');
    const owner = new Config({ ...baseParams });
    const later = new Config({ ...baseParams, model: 'other-model' });

    // Simulate /model on the live session
    //
    // 日本語
    // 実行中のセッションで /model を呼び出す状況を再現する。
    await owner.setModel('switched-model');
    expect(process.env['QWEN_CODE_MODEL']).toBe('switched-model');

    // A non-owner's switch must not touch the process-global slot
    //
    // 日本語
    // 所有者以外による切り替えでプロセス全体の値を変更してはいけない。
    await later.setModel('hijacked-model');
    expect(process.env['QWEN_CODE_MODEL']).toBe('switched-model');
  });

  it('republishes on refreshAuth when the resolved model changes', async () => {
    const { Config, resolveAuthTo, refreshAuth } = await loadWithAuth();
    const config = new Config({ ...baseParams });
    expect(process.env['QWEN_CODE_MODEL']).toBe('test-model');

    // Auth flows call refreshAuth directly — no model-change listener fires —
    // and the resolved model can differ from the pre-auth one; the slot must
    // follow it so subprocesses report the model that is actually active.
    //
    // 日本語
    // 認証フローは refreshAuth を直接呼ぶので、モデル変更リスナーは動かない。
    // 解決したモデルが認証前と異なることもあるため、
    // 子プロセスが実際に有効なモデルを報告するよう、プロセス全体の値も追従させる。
    resolveAuthTo('auth-resolved-model');
    await refreshAuth(config);

    expect(process.env['QWEN_CODE_MODEL']).toBe('auth-resolved-model');
  });

  it("registers each Config's model per session, so a daemon side-session reads its own", async () => {
    const { Config } = await import('./config.js');
    // Import from the same cold module graph the Config above bound to, so this
    // reads the registry the constructor actually wrote.
    //
    // 日本語
    // 上の Config が参照している、初期状態の同じ依存モジュールからインポートし、
    // コンストラクターが実際に書き込んだレジストリを読む。
    const { getSessionModel } = await import('../utils/sessionIdContext.js');
    const first = new Config({ ...baseParams });
    const later = new Config({ ...baseParams, model: 'other-model' });

    // The process-global slot is first-writer-wins (covered above), but the
    // per-session registry holds EACH session's model — this is what daemon
    // mode reads at spawn time, so a later session is not stuck reporting the
    // first session's model.
    //
    // 日本語
    // プロセス全体の値は、上で検証したとおり最初に書いたセッションのもの。
    // セッションごとのレジストリには、それぞれのセッションのモデルを保存する。
    // デーモンモードは子プロセスの起動時にこのレジストリを読むため、
    // 後から起動したセッションが最初のセッションのモデルを報告し続けることはない。
    expect(getSessionModel(first.getSessionId())).toBe('test-model');
    expect(getSessionModel(later.getSessionId())).toBe('other-model');
  });

  it('re-keys the per-session model registry on startNewSession', async () => {
    const { Config } = await import('./config.js');
    const { getSessionModel } = await import('../utils/sessionIdContext.js');
    // Owner boots first and claims the process-global slot; the side-session
    // is the non-owner Config whose subprocesses read the per-session registry.
    //
    // 日本語
    // 所有セッションが先に起動し、プロセス全体の値を設定する。後続の別セッションは
    // 所有者ではない Config であり、その子プロセスはセッション別レジストリを読む。
    new Config({ ...baseParams });
    const side = new Config({ ...baseParams, model: 'other-model' });
    const oldSessionId = side.getSessionId();
    expect(getSessionModel(oldSessionId)).toBe('other-model');

    // /clear (and /reset, /new, /resume) flow through startNewSession, which
    // mints a new session id. The registry entry must move with it — leaving
    // it keyed on the old id would make the side-session's subprocesses miss
    // and fall back to the owner's model.
    //
    // 日本語
    // /clear、/reset、/new、/resume は startNewSession を通り、
    // 新しいセッション ID を発行する。レジストリの項目も新しい ID に移す。
    // 旧 ID をキーにしたままだと、別セッションの子プロセスが項目を見つけられず、
    // 所有セッションのモデルにフォールバックしてしまう。
    const newSessionId = side.startNewSession();

    expect(newSessionId).not.toBe(oldSessionId);
    expect(getSessionModel(newSessionId)).toBe('other-model');
    expect(getSessionModel(oldSessionId)).toBeUndefined();
  });
});

describe('Config provider-qualified model identity', () => {
  it('publishes `<model>@<digest>` beside the bare model', async () => {
    const { authedConfig } = await loadWithAuth();
    await authedConfig('qualified-model', PROVIDER_A);

    expect(process.env['QWEN_CODE_MODEL']).toBe('qualified-model');
    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toMatch(
      /^qualified-model@[0-9a-f]{8}$/,
    );
  });

  it('falls back to the bare id when there is nothing to qualify with', async () => {
    // No auth type and no base URL resolved yet — the pre-auth boot. Inventing
    // a digest over two empty strings would qualify nothing while looking like
    // it did; the bare id says exactly as much as is known.
    //
    // 日本語
    // 認証前の起動段階なので、認証種別もベース URL も解決されていない。
    // 空文字列二つからダイジェストを作ると、何も特定できないのに特定済みのように見える。
    // ID だけなら、その時点で分かっていることだけを正確に示せる。
    const { Config } = await import('./config.js');
    new Config({ ...baseParams });

    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe(
      process.env['QWEN_CODE_MODEL'],
    );
  });

  it('separates one model id exposed by two provider configurations', async () => {
    // The whole point: /review\u2019s same-model gate must not let a review
    // done against provider A\u2019s `qwen3-coder-plus` certify a range for
    // provider B\u2019s. Same model name, different base URL, different
    // identity.
    //
    // 日本語
    // /review がモデルの一致を判定する際、プロバイダー A の
    // `qwen3-coder-plus` で行ったレビューを、プロバイダー B の
    // 同名モデルで対象範囲を検証した証拠として認めてはいけない。
    // モデル名が同じでもベース URL が異なれば識別情報も異なる。
    const { Config, resolveAuthTo, refreshAuth } = await loadWithAuth();
    const config = new Config({ ...baseParams });

    resolveAuthTo('same-model', PROVIDER_A);
    await refreshAuth(config);
    const a = process.env['QWEN_CODE_MODEL_IDENTITY'];

    resolveAuthTo('same-model', 'https://provider-b.example/v1');
    await refreshAuth(config);
    const b = process.env['QWEN_CODE_MODEL_IDENTITY'];

    expect(process.env['QWEN_CODE_MODEL']).toBe('same-model');
    expect(a).toMatch(/^same-model@[0-9a-f]{8}$/);
    expect(b).toMatch(/^same-model@[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });

  it('is stable for one configuration \u2014 the gate must not drift per boot', async () => {
    const { refreshAuth, authedConfig } = await loadWithAuth();
    const config = await authedConfig('steady-model', PROVIDER_A);
    const first = process.env['QWEN_CODE_MODEL_IDENTITY'];
    await refreshAuth(config);

    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe(first);
  });

  it('registers the identity PER SESSION, which is what daemon spawns read', async () => {
    // The process-global slot is first-writer-wins, so in daemon mode it
    // belongs to whichever session booted first. Handing that to a later
    // session's subprocess is worse than handing it nothing — a confidently
    // wrong qualification passes a gate the bare id would have failed — so
    // the registry is what `getShellContextEnvVars` resolves, and this is
    // where each session's entry is written.
    //
    // 日本語
    // プロセス全体の値は最初に書いたセッションのものなので、デーモンモードでは
    // 先に起動したセッションに属する。後続のセッションの子プロセスにそれを渡すと、
    // 何も渡さない場合よりも問題になる。誤った識別情報が付くと、
    // モデル ID だけなら通らない判定を通過できるため。
    // `getShellContextEnvVars` はレジストリで解決し、
    // ここで各セッションの項目を書き込む。
    const { Config } = await import('./config.js');
    const { getSessionModelIdentity } = await import(
      '../utils/sessionIdContext.js'
    );
    const first = new Config({ ...baseParams });
    const later = new Config({ ...baseParams, model: 'other-model' });

    expect(getSessionModelIdentity(first.getSessionId())).toBe('test-model');
    expect(getSessionModelIdentity(later.getSessionId())).toBe('other-model');
    // …and it is the OWNER's that reached the global slot.
    //
    // 日本語
    // プロセス全体の値に反映されるのは、所有セッションのモデルである。
    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe('test-model');
  });

  it('re-keys the identity on a mid-session model switch', async () => {
    // `setModel` republishes; an identity left keyed on the previous model
    // would qualify one this session no longer runs.
    //
    // 日本語
    // `setModel` は識別情報を公開し直す。以前のモデルをキーにしたままでは、
    // このセッションで実行していないモデルを示すことになる。
    const { Config } = await import('./config.js');
    const { getSessionModelIdentity } = await import(
      '../utils/sessionIdContext.js'
    );
    const config = new Config({ ...baseParams });
    expect(getSessionModelIdentity(config.getSessionId())).toBe('test-model');

    await config.setModel('switched-model');
    expect(getSessionModelIdentity(config.getSessionId())).toBe(
      'switched-model',
    );
  });

  it('a later Config cannot overwrite the claimed identity slot', async () => {
    const { Config } = await import('./config.js');
    new Config({ ...baseParams });
    const claimed = process.env['QWEN_CODE_MODEL_IDENTITY'];

    new Config({ ...baseParams, model: 'other-model' });

    expect(process.env['QWEN_CODE_MODEL_IDENTITY']).toBe(claimed);
  });
});

describe('Config.getModelRouteIdentity (#9454 route key)', () => {
  it('returns an identical identity across repeated calls for one configuration', async () => {
    const { authedConfig } = await loadWithAuth();
    const config = await authedConfig('steady-model', PROVIDER_A);

    // Route-scoped caches (e.g. LlmChat token counts) compare these
    // strings for equality — the value must not drift between calls.
    //
    // 日本語
    // LlmChat のトークン数など、経路別のキャッシュはこれらの文字列の一致で照合する。
    // 呼び出し間で値が変わってはいけない。
    const first = config.getModelRouteIdentity();
    expect(config.getModelRouteIdentity()).toBe(first);
    expect(config.getModelRouteIdentity()).toBe(first);
    expect(first).toMatch(/^steady-model@[0-9a-f]{8}$/);
  });

  it('keeps the `model@<sha-prefix>` digest shape for explicit route queries', async () => {
    const { authedConfig } = await loadWithAuth();
    const config = await authedConfig('active-model', PROVIDER_A);

    // The readable model id stays the prefix; the discriminator is exactly
    // eight hex characters, stable for one (auth type, endpoint) pair.
    //
    // 日本語
    // 人が読めるモデル ID を接頭辞として保存し、識別用の接尾辞には
    // 正確に8桁の16進文字を使う。同じ認証種別とエンドポイントの組では一定。
    const routeConfig = () =>
      ({
        model: 'route-model',
        authType: 'openai',
        baseUrl: 'https://route.example/v1',
      }) as ContentGeneratorConfig;
    const explicit = config.getModelRouteIdentity('route-model', routeConfig());
    expect(explicit).toMatch(/^route-model@[0-9a-f]{8}$/);
    expect(config.getModelRouteIdentity('route-model', routeConfig())).toBe(
      explicit,
    );
  });

  it('does not mix the registry base URL into a non-active model identity', async () => {
    // The registry-baseUrl fallback qualifies the ACTIVE model's route when
    // its own generator config carries no baseUrl. A foreign model queried
    // with its own configuration must not pick that fallback up — hashing
    // the registry endpoint into another model's identity would invalidate
    // its route-scoped state on unrelated registry changes.
    //
    // 日本語
    // 有効なモデル自身のジェネレーター設定に baseUrl がない場合、
    // レジストリの baseUrl を使って経路を識別する。別のモデルを
    // そのモデル自身の構成で照会する場合、このフォールバックは適用しない。
    // レジストリのエンドポイントまで他モデルの識別情報に含めると、
    // 無関係なレジストリの変更でその経路の状態を無効化してしまう。
    const { authedConfig } = await loadWithAuth();
    // No baseUrl of its own: the active model falls back to the registry
    // base URL below.
    //
    // 日本語
    // 自身の baseUrl がないので、有効なモデルは
    // 下のレジストリのベース URL を使う。
    const config = await authedConfig('active-model');
    const registrySpy = vi.spyOn(config, 'getCurrentModelRegistryBaseUrl');

    const foreignGeneratorConfig = {
      model: 'foreign-model',
      authType: 'openai',
    } as ContentGeneratorConfig;

    registrySpy.mockReturnValue('https://registry.example/v1');
    const activeWithRegistry = config.getModelRouteIdentity();
    const foreignWithRegistry = config.getModelRouteIdentity(
      'foreign-model',
      foreignGeneratorConfig,
    );

    registrySpy.mockReturnValue(null);
    const activeWithoutRegistry = config.getModelRouteIdentity();
    const foreignWithoutRegistry = config.getModelRouteIdentity(
      'foreign-model',
      foreignGeneratorConfig,
    );

    // The fallback is load-bearing for the ACTIVE model…
    //
    // 日本語
    // フォールバックは現在有効なモデルの識別に必要である。
    expect(activeWithRegistry).toMatch(/^active-model@[0-9a-f]{8}$/);
    expect(activeWithRegistry).not.toBe(activeWithoutRegistry);
    // …but the foreign model's identity ignores the registry entirely.
    //
    // 日本語
    // 別のモデルの識別情報はレジストリに一切依存しない。
    expect(foreignWithRegistry).toMatch(/^foreign-model@[0-9a-f]{8}$/);
    expect(foreignWithRegistry).toBe(foreignWithoutRegistry);
  });
});
