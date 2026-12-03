/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-lifecycle-state.ts の単体テスト。1 回の query() に付ける
// 「業務情報」（BusinessInfo: 計測・課金・サーバー側追跡用の属性）を作る処理を検証する。主な対象:
//   - AgentLifecycleState.create()（メインターン用）/ createForSubagent()（サブエージェント用）
//   - createQueryBusinessInfo()（メインターンの BusinessInfo を先に確保する関数）
//   - resolveBusinessIdentity()（環境変数から product / type を決める関数）
//   - collectConversationModelDisplayName()（モデルの表示名をキャッシュから引く関数）
// 業務情報が誤るとサーバー側の統計・課金の集計がずれるため、バージョン・ID・sub_task の決まり方を細かく確認する。
// 一部のテスト名は中国語で書かれている（下の【補足】で日本語の意味を示す）。
import { ENV_BUSINESS_PRODUCT, ENV_BUSINESS_SUB_TASK, ENV_BUSINESS_TYPE } from "../config/brand.js";

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  AgentLifecycleState,
  createQueryBusinessInfo,
  resolveBusinessIdentity,
  collectConversationModelDisplayName,
} from './agent-lifecycle-state.js';
import {
  BusinessStageError,
  BUSINESS_ENV_CLI_VERSION_FIELD,
} from '../qoder/business-info.js';
import type { Config } from '../config/config.js';

// 【補足】BusinessInfo.version（業務バージョン）の決まり方を検証する。
// ホスト（CLI を組み込むアプリ）が configureBusinessVersion() で版数を設定していればそれを優先し、
// 無ければ CLI 自身のバージョン（getVersion()）を使う。
// configureBusinessVersion() はモジュール内のグローバル状態を書き換えるため、テストごとに
// vi.resetModules() でモジュールキャッシュを捨て、動的 import（await import(...)）で読み直して
// 他のテストへ設定が漏れないようにしている（Java でいう static フィールドの初期化し直しに近い）。
describe('business version', () => {
  afterEach(() => vi.resetModules());

  // 【補足】テスト名の意味:「業務バージョンはホスト設定を優先し、渡されなければ CLI にフォールバックする」。
  // hostVersion=undefined（ホスト未設定）とプレリリース版数（設定あり）の 2 パターンで、
  // createQueryBusinessInfo / create / createForSubagent（親あり・親なし＝orphan）の全経路が
  // 同じ版数になることを確認する。さらに envInfo には CLI 自身の版数が別フィールドで残ること、
  // getVersion() 自体の戻り値はホスト設定で変わらないことも確認する。
  it.each([undefined, '9.8.7-beta.1+build.42'])(
    '业务版本优先宿主配置，未传回落 CLI（%s）',
    async (hostVersion) => {
      vi.resetModules();
      const brand = await import('../config/brand.js');
      const { getVersion } = await import('../utils/version.js');
      const { AgentLifecycleState, createQueryBusinessInfo } = await import(
        './agent-lifecycle-state.js'
      );
      if (hostVersion !== undefined) brand.configureBusinessVersion(hostVersion);
      const cliVersion = await getVersion();
      const expected = hostVersion ?? cliVersion;
      const info = await createQueryBusinessInfo('version-session', 'hello', 'rs');
      const lifecycle = await AgentLifecycleState.create(
        'version-session',
        'hello',
      );
      const child = await AgentLifecycleState.createForSubagent(
        'version-session',
        'hello',
        lifecycle.businessInfo,
      );
      const orphan = await AgentLifecycleState.createForSubagent(
        'orphan',
        'hello',
      );
      expect(info.version).toBe(expected);
      expect(lifecycle.businessInfo.version).toBe(expected);
      expect(child.businessInfo.version).toBe(expected);
      expect(orphan.businessInfo.version).toBe(expected);
      expect(lifecycle.snapshot().envInfo).toEqual(
        expect.objectContaining({ [BUSINESS_ENV_CLI_VERSION_FIELD]: cliVersion }),
      );
      expect(await getVersion()).toBe(cliVersion);
    },
  );

  // 【補足】テスト名の意味:「明示的に渡された過去の業務スナップショットは元のバージョンを保つ」。
  // create() の第 6 引数 businessInfoOverride で既存の BusinessInfo を渡した場合、
  // ホスト設定（9.8.7）で上書きせず、渡された version（'old-host'）をそのまま使うことを確認する。
  // 【推測】履歴セッションの再開などで、当時の版数を保つ必要があるため。
  it('显式传入的历史业务快照保留原版本', async () => {
    vi.resetModules();
    const brand = await import('../config/brand.js');
    const { AgentLifecycleState } = await import('./agent-lifecycle-state.js');
    brand.configureBusinessVersion('9.8.7');
    const lifecycle = await AgentLifecycleState.create(
      'history',
      'hello',
      undefined,
      undefined,
      undefined,
      { version: 'old-host', id: 'history-business' },
    );
    expect(lifecycle.businessInfo.version).toBe('old-host');
  });
});

// 【補足】collectConversationModelDisplayName() の検証。モデルの表示名は計測用の「あれば付ける」情報なので、
// ネットワーク取得をせず、待ち時間にも上限（50ms のタイムアウト）を設け、本処理を遅らせないことが要件。
// Config は必要なメソッドだけを持つオブジェクトを `as unknown as Config` で型変換して渡すモック
// （TypeScript は構造的型付けのため、Java のようにインターフェースを全部実装しなくてよい）。
describe('optional conversation model display name', () => {
  // 【補足】getModel（ネットワークで取得し得る）ではなく listModels({ cachedOnly: true }) で
  // キャッシュ済みカタログだけを読むこと、表示名の前後の空白が trim されることを確認する。
  it('reads the cached catalog without refreshing it through getModel', async () => {
    const getModel = vi.fn(async () => ({ displayName: 'Network result' }));
    const listModels = vi.fn(async () => [
      { key: 'chosen', displayName: ' Cached Choice ' },
    ]);
    const config = {
      getModelProviderManager: () => ({ getModel, listModels }),
    } as unknown as Config;

    await expect(collectConversationModelDisplayName(config, 'chosen'))
      .resolves.toBe('Cached Choice');
    expect(listModels).toHaveBeenCalledWith({ cachedOnly: true });
    expect(getModel).not.toHaveBeenCalled();
  });

  // 【補足】カタログ取得の Promise が永遠に解決しない場合でも、
  //   - 'deadline': 50ms のタイムアウト経過
  //   - 'parent cancellation': 呼び出し元の AbortController が abort()
  // のどちらかで待ちを打ち切り、undefined を返すことを確認する。
  // vi.useFakeTimers() で時間を擬似的に進め、残りタイマー数 0（clearTimeout 漏れなし）も検証する。
  // release は未解決の Promise を最後に解決させるための関数で、`let release!:` の `!` は
  // 「代入前に使われないことを保証する」明確な代入アサーション（definite assignment assertion）。
  it.each(['deadline', 'parent cancellation'])(
    'stops waiting for an unresolved catalog after %s',
    async (boundary) => {
      vi.useFakeTimers();
      let release!: (value: undefined) => void;
      const lookup = vi.fn(() => new Promise<undefined>((resolve) => {
        release = resolve;
      }));
      const config = {
        getModelProviderManager: () => ({ getModel: lookup, listModels: lookup }),
      } as unknown as Config;
      const controller = new AbortController();
      let settled = false;
      const work = collectConversationModelDisplayName(
        config,
        'chosen',
        controller.signal,
      ).then((name) => {
        settled = true;
        return name;
      });

      try {
        if (boundary === 'parent cancellation') controller.abort();
        await vi.advanceTimersByTimeAsync(boundary === 'deadline' ? 50 : 0);

        expect(settled).toBe(true);
        await expect(work).resolves.toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release(undefined);
        await work;
        vi.useRealTimers();
      }
    },
  );

  // 【補足】呼び出し前に既に中断済み（signal.aborted が true）なら、カタログ取得自体を始めないことを確認する。
  it('does not start a lookup after the parent has already cancelled', async () => {
    const lookup = vi.fn(async () => undefined);
    const config = {
      getModelProviderManager: () => ({ getModel: lookup, listModels: lookup }),
    } as unknown as Config;
    const controller = new AbortController();
    controller.abort();

    await expect(collectConversationModelDisplayName(config, 'chosen', controller.signal))
      .resolves.toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });
});

// 【補足】業務の product / sub_task / type を上書きする環境変数名（実際の名前は config/brand.ts で決まる）。
// 下の describe で、テスト後に元の値へ戻す対象として使う。
const ENV_KEYS = [
  ENV_BUSINESS_PRODUCT,
  ENV_BUSINESS_SUB_TASK,
  ENV_BUSINESS_TYPE,
] as const;

// 【補足】環境変数による業務識別子（product / type / sub_task）の決定と、requestSetId・businessInfo.id、
// サブエージェントの sub_task の割り当て、終了時の stage を検証する。
// process.env はプロセス全体で共有されるため、元の値を original に退避し、afterEach で必ず復元する。
describe('resolveBusinessIdentity', () => {
  // 【補足】テスト名の意味:「並行する Query の明示的な業務タイプはそれぞれ固定され、グローバルの既定値は変えない」。
  // createQueryBusinessInfo の第 6 引数で type を指定した 2 つの呼び出しを Promise.all で同時に走らせ、
  // 互いに混ざらないこと、resolveBusinessIdentity() の結果（グローバル既定値）が変わらないことを確認する。
  it('并发 Query 的显式业务类型分别固化，不修改全局默认值', async () => {
    const before = resolveBusinessIdentity();
    const [agent, review] = await Promise.all([
      createQueryBusinessInfo('session-a', '分析', 'turn-a', undefined, 'auto', 'agent'),
      createQueryBusinessInfo('session-b', '评审', 'turn-b', undefined, 'auto', 'code_review'),
    ]);
    expect(agent).toMatchObject({ id: 'turn-a', type: 'agent', product: before.product });
    expect(review).toMatchObject({ id: 'turn-b', type: 'code_review', product: before.product });
    expect(resolveBusinessIdentity()).toEqual(before);
  });
  const original: Record<(typeof ENV_KEYS)[number], string | undefined> = {
    [ENV_BUSINESS_PRODUCT]: process.env[ENV_BUSINESS_PRODUCT],
    [ENV_BUSINESS_SUB_TASK]: process.env[ENV_BUSINESS_SUB_TASK],
    [ENV_BUSINESS_TYPE]: process.env[ENV_BUSINESS_TYPE],
  };

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = original[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  // 【補足】各テストの前提をそろえるため、対象の環境変数をすべて未設定にする。
  function clearAll() {
    for (const key of ENV_KEYS) delete process.env[key];
  }

  it('defaults to cli/agent when no env vars are set', () => {
    clearAll();
    expect(resolveBusinessIdentity()).toEqual({ product: 'cli', type: 'agent' });
  });

  it('lets ENV_BUSINESS_TYPE override the default type', () => {
    clearAll();
    process.env[ENV_BUSINESS_TYPE] = 'custom-type';
    expect(resolveBusinessIdentity()).toEqual({
      product: 'cli',
      type: 'custom-type',
    });
  });

  it('lets ENV_BUSINESS_PRODUCT override the product without affecting type', () => {
    clearAll();
    process.env[ENV_BUSINESS_PRODUCT] = 'custom-product';
    expect(resolveBusinessIdentity()).toEqual({
      product: 'custom-product',
      type: 'agent',
    });
  });

  it('lets both env vars override at once', () => {
    clearAll();
    process.env[ENV_BUSINESS_PRODUCT] = 'p';
    process.env[ENV_BUSINESS_TYPE] = 't';
    expect(resolveBusinessIdentity()).toEqual({ product: 'p', type: 't' });
  });

  // 【補足】【推測】「統合モード（integration mode）」は別の経路で product/type が決まる動作モードを指す。
  // ただしこのテストでは統合モードを有効にする設定をしておらず、内容は直前のテストと同じになっている。
  it('env override wins over integration mode for both fields', () => {
    clearAll();
    process.env[ENV_BUSINESS_PRODUCT] = 'p';
    process.env[ENV_BUSINESS_TYPE] = 't';
    expect(resolveBusinessIdentity()).toEqual({ product: 'p', type: 't' });
  });

  it('reads ENV_BUSINESS_SUB_TASK into root business info', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = 'code-review-summary';

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'summarize changes',
    );

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        product: 'cli',
        type: 'agent',
        sub_task: 'code-review-summary',
      }),
    );
  });

  // 【補足】businessInfo.name はプロンプト先頭から作られるが、巨大なプロンプト（20 万文字）でも
  // 全文をコピーせず短い接頭辞（ここでは '0123456789'）に制限されることを確認する。
  it('uses a bounded prompt prefix for long root business names', async () => {
    clearAll();
    const prompt = `0123456789${'x'.repeat(200_000)}`;

    const lifecycle = await AgentLifecycleState.create('session-1', prompt);

    expect(lifecycle.businessInfo.name).toBe('0123456789');
  });

  it('omits empty ENV_BUSINESS_SUB_TASK from root business info', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = '';

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'summarize changes',
    );

    expect(lifecycle.businessInfo).not.toHaveProperty('sub_task');
  });

  // 【補足】create() の第 3 引数 querySource に 'prompt_suggestion'（次のプロンプト候補の生成）を渡すと、
  // 環境変数の sub_task より優先されることを確認する。
  it('lets explicit prompt-suggestion querySource override env sub_task', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = 'env-task';

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'suggest next prompt',
      'prompt_suggestion',
    );

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        sub_task: 'prompt_suggestion',
      }),
    );
  });

  // 【補足】組み込みサブエージェント（'Explore' など）は、親の sub_task や環境変数を引き継がず、
  // 種類に対応した固定ラベル（'agent_sub_explore'）を sub_task にする。id は親の業務 id を継承する。
  // createForSubagent の引数: (sessionId, prompt, 親の BusinessInfo, promptId, 親の requestSetId, サブエージェント種別)。
  it('maps a built-in subagent type instead of inheriting the parent sub_task', async () => {
    clearAll();
    process.env[ENV_BUSINESS_SUB_TASK] = 'env-task';

    const lifecycle = await AgentLifecycleState.createForSubagent(
      'session-1',
      'inspect the repository',
      {
        version: '1.2.3',
        id: 'parent-business-id',
        sub_task: 'parent-task',
      },
      'prompt-subagent-1',
      'parent-request-set-1',
      'Explore',
    );

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        id: 'parent-business-id',
        sub_task: 'agent_sub_explore',
      }),
    );
    expect(lifecycle.subagentContext?.agentType).toBe('Explore');
  });

  // 【補足】種別を渡さない古い呼び出し元では、sub_task は 'agent_sub_custom'、agentType は 'subagent' になる。
  it('uses the custom subagent label when an older caller omits its type', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.createForSubagent(
      'session-1',
      'inspect the repository',
      { version: '1.2.3', id: 'parent-business-id' },
    );

    expect(lifecycle.businessInfo.sub_task).toBe('agent_sub_custom');
    expect(lifecycle.subagentContext?.agentType).toBe('subagent');
  });

  // 【補足】ユーザー定義のカスタムエージェント名（'TeamSpecificReviewer'）は、業務情報の sub_task には出さず
  // 'agent_sub_custom' にまとめる（名前は subagentContext にだけ残る）。
  // 【推測】任意の名前を集計軸にすると値の種類が際限なく増え、個別の名前が外部へ漏れることも避けたいため。
  it('does not expose a custom agent name as a business dimension', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.createForSubagent(
      'session-1',
      'review the repository',
      { version: '1.2.3', id: 'parent-business-id' },
      'prompt-subagent-custom',
      'parent-request-set-1',
      'TeamSpecificReviewer',
    );

    expect(lifecycle.businessInfo.sub_task).toBe('agent_sub_custom');
    expect(lifecycle.subagentContext?.agentType).toBe('TeamSpecificReviewer');
  });

  // 【補足】以下 3 つは create() の第 4 引数 requestSetIdOverride（外部指定）と
  // 第 5 引数 preallocatedRequestSetId（事前確保）の優先順位を検証する:
  //   - 外部指定あり → requestSetId と businessInfo.id の両方にその値を使う
  //   - 事前確保のみ → requestSetId には使うが、businessInfo.id は別の値のまま
  //   - 両方あり → 外部指定が優先
  it('uses caller-provided requestSetId for root lifecycle and aligns businessInfo.id', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'trace this turn',
      'sdk',
      'assistant-message-id-1',
    );

    expect(lifecycle.requestSetId).toBe('assistant-message-id-1');
    expect(lifecycle.businessInfo.id).toBe('assistant-message-id-1');
  });

  it('uses a preallocated requestSetId without overriding businessInfo.id', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'trace this turn',
      'sdk',
      undefined,
      'preallocated-request-set-1',
    );

    expect(lifecycle.requestSetId).toBe('preallocated-request-set-1');
    expect(lifecycle.businessInfo.id).not.toBe('preallocated-request-set-1');
  });

  it('keeps the external override precedence over a preallocated requestSetId', async () => {
    clearAll();

    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'trace this turn',
      'sdk',
      'external-request-set-1',
      'preallocated-request-set-1',
    );

    expect(lifecycle.requestSetId).toBe('external-request-set-1');
    expect(lifecycle.businessInfo.id).toBe('external-request-set-1');
  });

  // 【補足】finalize('max_turns')（ターン上限到達で終了）は業務ステージ上「エラー」扱いになり、
  // 終了時刻 end_at が記録されることを確認する。
  it('maps max_turns to an error business stage', async () => {
    clearAll();
    const lifecycle = await AgentLifecycleState.create(
      'session-1',
      'continue until the turn limit',
    );

    lifecycle.finalize('max_turns');

    expect(lifecycle.businessInfo).toEqual(
      expect.objectContaining({
        stage: BusinessStageError,
        end_at: expect.any(Number),
      }),
    );
  });
});


// 【補足】事前に確保した BusinessInfo（createQueryBusinessInfo で作ったもの等）を create() の第 6 引数で渡すと、
// タスク ID（requestSetId）とは独立にその内容を使い、かつコピーして保持する（toBe でない＝別オブジェクト）ことを確認する。
// Object.freeze で凍結した親を渡し、元オブジェクトを書き換えずに済む設計であることも暗に検証している。
describe('preallocated business attribution', () => {
  it('keeps the supplied business independently of task IDs and copies it', async () => {
    const parent = Object.freeze({
      id: 'main-business',
      name: 'original prompt',
      product: 'cli',
      type: 'agent',
      version: '1',
    });
    const state = await AgentLifecycleState.create(
      'session',
      'derived prompt',
      'tui',
      'task-id',
      undefined,
      parent,
    );
    expect(state.businessInfo).toEqual(parent);
    expect(state.businessInfo).not.toBe(parent);
    expect(state.requestSetId).toBe('task-id');
  });
});


// 【補足】createQueryBusinessInfo の第 5 引数で固定したユーザー選択モデル（model_key）が、
// メインの lifecycle を経てサブエージェントの BusinessInfo にも引き継がれることを確認する。
// 同時に、サブエージェント側で sub_task を付けても元の business オブジェクトは変更されない（sub_task は undefined のまま）ことも確認する。
it('inherits the frozen user model through lifecycle and subagent routing', async () => {
  const business = await createQueryBusinessInfo(
    'session',
    'prompt',
    'business',
    'tui',
    'ultimate',
  );
  const main = await AgentLifecycleState.create(
    'session',
    'prompt',
    'tui',
    'task',
    undefined,
    business,
  );
  const child = await AgentLifecycleState.createForSubagent(
    'session',
    'child',
    main.businessInfo,
    'child-prompt',
    'task',
    'Explore',
  );
  expect(child.businessInfo).toMatchObject({
    id: 'business',
    model_key: 'ultimate',
    sub_task: 'agent_sub_explore',
  });
  expect(business).toMatchObject({ id: 'business', model_key: 'ultimate' });
  expect(business.sub_task).toBeUndefined();
});
