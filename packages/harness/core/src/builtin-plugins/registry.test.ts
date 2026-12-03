/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { SkillDefinition } from '@qwen-code/resource';
import type { LocalAgentDefinition } from '../agents/types.js';
import type { OutputStyleConfig } from '../prompts/outputStyles/types.js';
import type { BuiltinPlugin, BuiltinPluginContext } from './types.js';
import { BuiltinPluginRegistry } from './registry.js';

// 【補足】このファイルの役割: registry.ts の BuiltinPluginRegistry（製品同梱の組み込みプラグインの
// 初期化・提供物（スキル/フック/エージェント/出力スタイル）の集約・破棄を管理するクラス）の単体テスト。
// 主な検証観点:
// 1. ライフサイクル: initialize() は 1 回だけ・プラグインは順番に初期化、失敗時は初期化済み分を片付ける、dispose() は冪等
// 2. 待機と通知: whenReady() はホストの markHostReady() まで待つ、notifyChanged() は全購読者へ届く、中断シグナルで待機解除
// 3. 提供物の集約: 全プラグイン分を連結、getter 省略は空扱い、配列でない値（型を無視した JS プラグイン）は例外
// テスト名の一部は中国語で書かれているので、各テストの直前に日本語で意味を補っている。
//
// 【補足】context はプラグインへ渡される実行コンテキスト（BuiltinPluginContext）の最小限のダミー。
// mode: 'headless' は非対話モード、runtime / コールバック類はすべて何もしない実装にしている。
const context: BuiltinPluginContext = {
  runtime: {
    prepare: async () => {},
    getSetting: async () => undefined,
  },
  mode: 'headless',
  getLaunchSetting: () => undefined,
  isSettingSourceAllowed: () => true,
  notifyChanged: async () => {},
  whenReady: async () => {},
};
// 【補足】テスト用プラグインの工場関数。initialize / dispose は vi.fn() のスパイなので、呼ばれた回数・引数を検証できる。
// skill / agent() / outputStyle() は「プラグインが提供する定義」のダミーデータ。
function plugin(id: string): BuiltinPlugin {
  return {
    apiVersion: 1,
    id,
    initialize: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    getSkillDefinitions: () => [],
    getHooks: () => [],
  };
}
const skill: SkillDefinition = {
  name: 'example',
  description: 'Example',
  location: '/skills/example/SKILL.md',
  skillRoot: '/skills/example',
  body: 'Instructions',
};
function agent(name: string): LocalAgentDefinition {
  return {
    kind: 'local',
    name,
    description: `${name} agent`,
    promptConfig: { systemPrompt: 'Instructions' },
    modelConfig: { model: 'inherit' },
  };
}

function outputStyle(name: string): OutputStyleConfig {
  return {
    name,
    source: 'built-in',
    description: `${name} style`,
    prompt: 'Instructions',
  };
}

describe('BuiltinPluginRegistry', () => {
  // 【補足】テスト名の意味:「全プラグインは同じ入口の許可（ホストの準備完了）を待つ。変更通知は最初の Config だけでなく、
  // 生きている全購読者に届く」。
  // 手順: initialize() で渡された context を捕まえる → whenReady() はマイクロタスクを 1 回進めても未解決のまま →
  // markHostReady() で解決 → 購読者 2 つに notifyChanged() が届く → 片方を解除するともう片方にだけ届く。
  // `let appContext!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('所有插件等待同一入口许可，变化通知覆盖存活订阅者而不是首个 Config', async () => {
    let appContext!: BuiltinPluginContext;
    const contributor = plugin('notifications');
    contributor.initialize = async (value) => {
      appContext = value;
    };
    const registry = new BuiltinPluginRegistry([contributor], context);
    await registry.initialize();
    let ready = false;
    const waiting = appContext.whenReady().then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    registry.markHostReady();
    await waiting;
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    const unsubscribe = registry.subscribeChanged(first);
    registry.subscribeChanged(second);
    await appContext.notifyChanged();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    unsubscribe();
    await appContext.notifyChanged();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
    await registry.dispose();
  });

  // 【補足】テスト名の意味:「終了（exit）時は、プラグインがまだ許可を得ていないバックグラウンドの待機を終わらせる」。
  // context に中断シグナル（AbortSignal）を渡し、abort() すると whenReady() が abort 理由のエラーで reject される。
  // これがないと、ホストが準備完了にならないまま終了した場合にプラグインの待機が永遠に残る。
  it('退出会结束插件尚未获得的后台许可等待', async () => {
    const abort = new AbortController();
    let appContext!: BuiltinPluginContext;
    const contributor = plugin('cancel');
    contributor.initialize = async (value) => {
      appContext = value;
    };
    const registry = new BuiltinPluginRegistry([contributor], {
      ...context,
      signal: abort.signal,
    });
    await registry.initialize();
    const waiting = appContext.whenReady().catch((error: unknown) => error);
    abort.abort(new Error('exit'));
    expect(await waiting).toEqual(expect.objectContaining({ message: 'exit' }));
    await registry.dispose();
  });

  // 【補足】テスト名の意味:「初期化中に閉じた場合、遅れて終わる初期化の後片付けを待ち、提供物を再び公開したり
  // 二重に閉じたりしない」。
  // 手順: initialize() が終わらないうちに dispose() → その後で初期化を完了させる → initialize() は「disposed」エラー、
  // ready にはならず、プラグインの dispose は 1 回だけ、2 回目の dispose() は同じ Promise を返す（冪等）。
  it('初始化中关闭会等待迟到清理，不会重新暴露贡献或重复关闭', async () => {
    let finish!: () => void;
    const contributor = plugin('late');
    contributor.initialize = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const registry = new BuiltinPluginRegistry([contributor], context);
    const initializing = registry.initialize().catch((error: unknown) => error);
    const closing = registry.dispose();
    finish();
    expect(await initializing).toEqual(
      expect.objectContaining({ message: expect.stringContaining('disposed') }),
    );
    await closing;
    expect(registry.isReady()).toBe(false);
    expect(contributor.dispose).toHaveBeenCalledOnce();
    expect(registry.dispose()).toBe(closing);
  });

  // 【補足】2 番目のプラグインの初期化が失敗したら、成功済みの 1 番目と、途中まで初期化した 2 番目の両方を dispose する
  // （リソースリーク防止）。後から registry.dispose() を呼んでも二重に dispose しない。
  it('cleans up both successful and partially initialized plugins on failure', async () => {
    const first = plugin('first');
    const second = plugin('second');
    second.initialize = vi.fn(async () => {
      throw new Error('initialization failed');
    });
    const registry = new BuiltinPluginRegistry([first, second], context);
    await expect(registry.initialize()).rejects.toThrow(
      'initialization failed',
    );
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(second.dispose).toHaveBeenCalledOnce();
    await registry.dispose();
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(() => registry.getHooks()).toThrow('not initialized');
  });

  // 【補足】1 つのプラグインの dispose が失敗しても、他のプラグインの dispose は実行され、エラーは最後に伝播する。
  it('continues cleanup when one plugin cannot dispose', async () => {
    const first = plugin('first');
    const second = plugin('second');
    second.dispose = vi.fn(async () => {
      throw new Error('cleanup failed');
    });
    const registry = new BuiltinPluginRegistry([first, second], context);
    await registry.initialize();
    await expect(registry.dispose()).rejects.toThrow('cleanup failed');
    expect(first.dispose).toHaveBeenCalledOnce();
  });

  // 【補足】初期化の順序と一回性を検証する:
  // 1. コンストラクタだけでは initialize は呼ばれず、提供物の取得は「not initialized」で例外
  // 2. initialize() を 2 回呼んでも同じ Promise が返る（二重初期化しない）
  // 3. プラグインは直列に初期化される（1 番目の Promise が解決するまで 2 番目は呼ばれない）
  // 4. 全プラグインに同じ context オブジェクトが渡され、完了後に全員のスキル/フックが取得できる
  it('awaits asynchronous initialization once before exposing contributions', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = plugin('first');
    first.initialize = vi.fn(() => pending);
    first.getSkillDefinitions = () => [skill];
    const second = plugin('second');
    second.getHooks = () => [
      { event: 'PreToolUse', matcher: 'Bash', command: 'check' },
    ];
    const registry = new BuiltinPluginRegistry([first, second], context);
    expect(first.initialize).not.toHaveBeenCalled();
    expect(() => registry.getSkillDefinitions()).toThrow('not initialized');
    const initializing = registry.initialize();
    expect(registry.initialize()).toBe(initializing);
    expect(first.initialize).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        mode: context.mode,
        runtime: context.runtime,
      }),
    );
    expect(second.initialize).not.toHaveBeenCalled();
    finish();
    await initializing;
    expect(second.initialize).toHaveBeenCalledExactlyOnceWith(
      vi.mocked(first.initialize).mock.calls[0][0],
    );
    expect(registry.getSkillDefinitions()).toEqual([skill]);
    expect(registry.getHooks()).toEqual([
      { event: 'PreToolUse', matcher: 'Bash', command: 'check' },
    ]);
  });

  // 【補足】以下 4 つは、サブエージェント定義・出力スタイル定義が全プラグイン分プラグイン順に連結されること、
  // getter（getAgentDefinitions 等）を実装していないプラグインは空配列扱いになることを確認する。
  it('aggregates agent definitions from every plugin', async () => {
    const first = plugin('first');
    first.getAgentDefinitions = () => [agent('guide')];
    const second = plugin('second');
    second.getAgentDefinitions = () => [agent('helper')];
    const registry = new BuiltinPluginRegistry([first, second], context);
    await registry.initialize();
    expect(registry.getAgentDefinitions().map((value) => value.name)).toEqual([
      'guide',
      'helper',
    ]);
  });

  it('treats an omitted agent contribution getter as empty', async () => {
    const registry = new BuiltinPluginRegistry([plugin('plain')], context);
    await registry.initialize();
    expect(registry.getAgentDefinitions()).toEqual([]);
  });

  it('aggregates output style definitions from every plugin', async () => {
    const first = plugin('first');
    first.getOutputStyleDefinitions = () => [outputStyle('Product-A')];
    const second = plugin('second');
    second.getOutputStyleDefinitions = () => [outputStyle('Product-B')];
    const registry = new BuiltinPluginRegistry([first, second], context);
    await registry.initialize();
    expect(
      registry.getOutputStyleDefinitions().map((value) => value.name),
    ).toEqual(['Product-A', 'Product-B']);
  });

  it('treats an omitted output style contribution getter as empty', async () => {
    const registry = new BuiltinPluginRegistry([plugin('plain')], context);
    await registry.initialize();
    expect(registry.getOutputStyleDefinitions()).toEqual([]);
  });

  // 【補足】型を無視した JS 製プラグインが配列以外（ここでは {}）を返した場合、黙って無視せず
  // どのプラグインが不正かを示すエラーにする。`as unknown as BuiltinPlugin` は型検査をわざと回避するキャスト。
  it('rejects non-array output style contributions', async () => {
    const invalid = {
      ...plugin('invalid'),
      getOutputStyleDefinitions: () => ({}),
    } as unknown as BuiltinPlugin;
    const registry = new BuiltinPluginRegistry([invalid], context);
    await registry.initialize();
    expect(() => registry.getOutputStyleDefinitions()).toThrow(
      'Invalid builtin plugin output styles: invalid',
    );
  });

  it('rejects non-array agent contributions', async () => {
    const invalid = {
      ...plugin('invalid'),
      getAgentDefinitions: () => ({}),
    } as unknown as BuiltinPlugin;
    const registry = new BuiltinPluginRegistry([invalid], context);
    await registry.initialize();
    expect(() => registry.getAgentDefinitions()).toThrow(
      'Invalid builtin plugin agents: invalid',
    );
  });

  // 【補足】Registry は提供物をキャッシュせず、問い合わせのたびにプラグインの getter を呼ぶ。
  // プラグイン側でスキルが増減した場合（notifyChanged() の後など）に最新の内容が反映されるようにするため。
  it('reads fresh definitions when the host asks again', async () => {
    const contributor = plugin('example');
    let skills: SkillDefinition[] = [];
    contributor.getSkillDefinitions = () => skills;
    const registry = new BuiltinPluginRegistry([contributor], context);
    await registry.initialize();
    expect(registry.getSkillDefinitions()).toEqual([]);
    skills = [skill];
    expect(registry.getSkillDefinitions()).toEqual([skill]);
  });

  // 【補足】スキル定義の respectBuiltinSkillSwitch（組み込みスキルの ON/OFF 設定に従うかのフラグ）を
  // Registry が書き換えずにそのまま渡すこと。判定は利用側（スキル管理）の責務。
  it('passes the builtin switch flag through unchanged', async () => {
    const contributor = plugin('flagged');
    const flagged = {
      ...skill,
      name: 'flagged',
      respectBuiltinSkillSwitch: true,
    };
    contributor.getSkillDefinitions = () => [flagged];
    const registry = new BuiltinPluginRegistry([contributor], context);

    await registry.initialize();

    expect(registry.getSkillDefinitions()).toEqual([flagged]);
  });

  it('supports an empty product configuration', async () => {
    const registry = new BuiltinPluginRegistry([], context);
    await registry.initialize();
    expect(registry.getSkillDefinitions()).toEqual([]);
    expect(registry.getHooks()).toEqual([]);
  });

  // 【補足】ID 重複などの検証は全プラグインに対して先に行い、1 つでも不正なら誰の initialize も呼ばない
  // （途中まで起動してから失敗すると後片付けが必要になるため）。
  it('validates all plugins before starting any of them', async () => {
    const first = plugin('duplicate');
    const registry = new BuiltinPluginRegistry(
      [first, plugin('duplicate')],
      context,
    );
    await expect(registry.initialize()).rejects.toThrow(
      'duplicate builtin plugin',
    );
    expect(first.initialize).not.toHaveBeenCalled();
  });

  // 【補足】対応していない API バージョン（2）や、必須のライフサイクルメソッド（initialize / dispose）が欠けた
  // プラグインは初期化時に拒否する。it.each で 3 パターンを同じテスト本体で実行する。
  it.each([
    { ...plugin('invalid'), apiVersion: 2 },
    { ...plugin('invalid'), initialize: undefined },
    { ...plugin('invalid'), dispose: undefined },
  ])('rejects incompatible lifecycle implementations', async (value) => {
    const registry = new BuiltinPluginRegistry(
      [value as unknown as BuiltinPlugin],
      context,
    );
    await expect(registry.initialize()).rejects.toThrow(
      'Invalid or duplicate builtin plugin',
    );
  });

  it('treats omitted contribution getters as empty', async () => {
    const registry = new BuiltinPluginRegistry(
      [
        {
          apiVersion: 1,
          id: 'lifecycle-only',
          initialize: async () => {},
          dispose: async () => {},
        },
      ],
      context,
    );

    await registry.initialize();

    expect(registry.getSkillDefinitions()).toEqual([]);
    expect(registry.getHooks()).toEqual([]);
  });

  // 【補足】初期化失敗は記憶され、2 回目の initialize() も同じエラーで失敗する（再試行で initialize を再度呼ばない）。
  // 失敗後のプラグインは初期化されず、途中までの提供物も公開されない。
  it('propagates initialization failure and never exposes partial contributions', async () => {
    const first = plugin('failing');
    first.initialize = vi.fn(async () => {
      throw new Error('initialization failed');
    });
    const second = plugin('next');
    const registry = new BuiltinPluginRegistry([first, second], context);
    await expect(registry.initialize()).rejects.toThrow(
      'initialization failed',
    );
    await expect(registry.initialize()).rejects.toThrow(
      'initialization failed',
    );
    expect(first.initialize).toHaveBeenCalledTimes(1);
    expect(second.initialize).not.toHaveBeenCalled();
    expect(() => registry.getHooks()).toThrow('not initialized');
  });

  // 【補足】スキル（null）・フック（{}）についても、配列以外を返すプラグインは取得時に例外にする。
  it('rejects non-array contributions from JavaScript plugins', async () => {
    const invalid = {
      ...plugin('invalid'),
      getSkillDefinitions: () => null,
      getHooks: () => ({}),
    } as unknown as BuiltinPlugin;
    const registry = new BuiltinPluginRegistry([invalid], context);
    await registry.initialize();
    expect(() => registry.getSkillDefinitions()).toThrow(
      'Invalid builtin plugin skills',
    );
    expect(() => registry.getHooks()).toThrow('Invalid builtin plugin hooks');
  });
});
