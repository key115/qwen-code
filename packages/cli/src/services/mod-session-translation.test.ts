/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  BaseLlmClient,
  type GenerateTextOptions,
} from '@qwen-code/qwen-code-core/core/baseLlmClient.js';
import type {
  ModAssistantMessageInput,
  ModRenderSite,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { AcpDisplayTranslationRows } from '../acp-integration/session/acp-display-translation-rows.js';
import type { LoadedSettings } from '../config/settings.js';
import type { JsonOutputAdapterInterface } from '../nonInteractive/io/BaseJsonOutputAdapter.js';
import type { translateDisplayText } from './display-translation-mod.js';
import { ModSession } from './mod-session.js';

// 【補足】このファイルの役割: ./mod-session.ts の ModSession のうち「表示翻訳（display translation）」機能の単体テスト。
// 表示翻訳は設定 general.displayLanguage（'zh-CN' か 'en'）が有効なとき、アシスタントの返答や思考（Thinking）の
// 行を LLM で翻訳して表示する機能で、./display-translation-mod.ts の translateDisplayText() が実際の翻訳を行う。
// インストール済み Mods（experimental.mods）とは別の opt-in で、Mods が無くても・未信頼ワークスペースでも動く。
// 主な検証観点:
//   - ModSession.create() がどの設定・ホストで翻訳用セッションを作るか
//   - 信頼（trust）・ベアモード・フック無効などの安全ゲートとの関係
//   - デスクトップ（ACP）クライアントからの askRow() に対する「認可（authorization）」の扱い
//     （認可が無い/失効した/セッションやトランスクリプトの分岐が変わった場合は翻訳結果を返さない・LLM を呼ばない）
// 実際の Mod ワーカーや LLM は使わず、discovery / runtime / translateDisplayText をモックに差し替えている。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるモック置き場（vi.mock はファイル先頭へ巻き上げられるため、
// 普通の const だと未初期化で参照できない）。load/dependencies は Mod のソース読み込み、create は ModRuntime の生成、
// translate は翻訳関数の差し替えに使う。
const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  dependencies: vi.fn(),
  create: vi.fn(),
  translate: vi.fn<typeof translateDisplayText>(),
}));
vi.mock('@qwen-code/qwen-code-core/mods/discovery.js', () => ({
  loadModSource: mocks.load,
  loadModDependencies: mocks.dependencies,
}));
vi.mock('@qwen-code/qwen-code-core/mods/runtime.js', () => ({
  ModRuntime: { createGroup: mocks.create },
}));
// 【補足】display-translation-mod.js は translateDisplayText だけを差し替え、displayTranslationTarget など他の関数は本物を使う。
vi.mock('./display-translation-mod.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./display-translation-mod.js')>()),
  translateDisplayText: mocks.translate,
}));

const reply: ModAssistantMessageInput = {
  surface: 'terminal',
  component: 'AssistantMessage',
  requestId: 'reply-1',
  props: { text: 'Hello', isFirstOfReply: true },
};

const translatedReply = { ...reply.props, text: '译文' };
// 【補足】翻訳の認可（ModRowAuthorization）を作るヘルパー。isCurrent() が true を返す間だけ認可が有効。
// 実際には ACP 側（acp-display-translation-rows.ts の authorize()）が「この行は翻訳してよい」と判断して発行する。
function authorizeWhen(isCurrent: () => boolean) {
  return { isCurrent, signal: new AbortController().signal };
}

const authorize = authorizeWhen(() => true);

// 【補足】外から resolve できる Promise（deferred）。翻訳や LLM 応答を「保留中」のまま止めておき、
// その間にセッション切替や認可失効を起こすテストで使う。`let resolve!:` の `!` は「後で必ず代入される」と型検査に伝える記法。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】translateDisplayText の簡易版。渡された complete（= ModSession が用意する LLM 呼び出し関数）を 1 回呼び、
// 回答があればそのテキストを返す。これを使うと ModSession → completeModModel → generateText の経路まで通せるので、
// 「LLM が呼ばれたか/呼ばれなかったか」を generateText のモックで確認できる。
const translateWithFakeModel: typeof translateDisplayText = async (
  text,
  _target,
  complete,
  signal,
) => {
  const result = await complete({ model: 'haiku', prompt: text }, signal);
  return result.isAnswered ? result.text : undefined;
};

// 【補足】LoadedSettings（ユーザー/システム設定の統合結果）の最小限の偽物。general に displayLanguage、
// experimental に mods（インストール済み Mods の有効化）を入れる。`as unknown as` は型を強制変換するテスト用の書き方。
const settings = (
  general: Record<string, unknown>,
  experimental: Record<string, unknown> = {},
) =>
  ({
    merged: { general, experimental },
    systemDefaults: { settings: {} },
    user: { settings: {} },
    system: { settings: {} },
  }) as unknown as LoadedSettings;

describe('Mod session display translation', () => {
  const sessions: ModSession[] = [];

  // 【補足】作成したセッションは毎回 close し（終了処理を待つ）、モックの戻り値設定も全てリセットする。
  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.close()));
    vi.resetAllMocks();
  });

  // 【補足】テストごとの ModSession を組み立てるヘルパー。引数で条件を切り替える:
  //   mods: インストール済み Mods を有効にするか / displayLanguage: 翻訳先言語 / sites: ホストが描く行の種類
  //   trusted: ワークスペースを信頼済みとするか / hooksDisabled・bare: Mods を止める安全ゲート
  //   terminal: true ならターミナル（TUI）ホスト、false ならデスクトップ（ACP / Zed 統合）ホスト
  //   extensions: 拡張機能（Mod 入り）の数
  // config は Config の必要メソッドだけを持つ偽物、runtime は ModRuntime の偽物で、render は常に
  // 'Rewritten by an installed Mod' に書き換えた props を返す（= 「インストール済み Mod が描き直した」状態）。
  // generateText は LLM 呼び出し（BaseLlmClient）の偽物で、既定では '译文'（訳文）を返す。
  function setup({
    mods = false,
    displayLanguage = 'zh-CN',
    sites = ['AssistantMessage', 'Thinking'],
    trusted = true,
    hooksDisabled = false,
    bare = false,
    terminal = false,
    extensions = 1,
  }: {
    mods?: boolean;
    displayLanguage?: string;
    sites?: readonly ModRenderSite[];
    trusted?: boolean;
    hooksDisabled?: boolean;
    bare?: boolean;
    terminal?: boolean;
    extensions?: number;
  } = {}) {
    const generateText = vi.fn().mockResolvedValue({ text: '译文' });
    const config = {
      getSessionId: vi.fn(() => 'session-1'),
      getTargetDir: () => '/workspace',
      getProjectRoot: () => '/workspace',
      getModel: () => 'model',
      getCliVersion: () => '1.2.3',
      getExtensions: vi.fn(() =>
        Array.from({ length: extensions }, (_, index) => ({
          id: `ext-${index}`,
          name: `my-mod-${index}`,
          version: '1.0.0',
          path: '/mod',
          isActive: true,
        })),
      ),
      isInteractive: () => terminal,
      getExperimentalZedIntegration: () => !terminal,
      isTrustedFolder: () => trusted,
      getDisableAllHooks: () => hooksDisabled,
      getBareMode: () => bare,
      isSafeMode: () => false,
      getExecutionEnvironment: () => undefined,
      getExecutionEnvironmentFactory: () => undefined,
      getHookSystem: () => undefined,
      getSandbox: () => undefined,
      isSessionAgentSession: () => false,
      getChatRecordingService: vi.fn<Config['getChatRecordingService']>(),
      getContentGeneratorConfig: () => undefined,
      getResumedSessionData: () => undefined,
      getLlmClient: () => undefined,
      getAllConfiguredModels: vi.fn(() => []),
      getBaseLlmClient: () => ({ generateText }),
    };
    const runtime = {
      hasToolHooks: false,
      renderHooksFor: (site: ModRenderSite) =>
        sites.includes(site) ? ['my-mod-0'] : [],
      promptHooks: ['my-mod-0'],
      submitPrompt: vi.fn().mockResolvedValue({ text: 'Next prompt' }),
      turnHooks: { start: false, complete: [] as string[] },
      getCommands: () => [],
      render: vi.fn(async () => ({
        tree: { type: 'engine' as const, ref: 0 },
        props: { ...reply.props, text: 'Rewritten by an installed Mod' },
        notes: [],
      })),
      end: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    mocks.load.mockResolvedValue({
      root: '/mod',
      entry: '/mod/entry.js',
      source: 'export function register() {}',
      dependencies: [],
    });
    mocks.dependencies.mockResolvedValue([]);
    mocks.create.mockResolvedValue(runtime);
    mocks.translate.mockResolvedValue('译文');
    const session = ModSession.create(
      config as unknown as Config,
      settings({ displayLanguage }, { mods }),
      terminal
        ? {
            surface: 'terminal',
            presentation: () => ({ isFullscreen: true, columns: 80 }),
            sites: () => sites,
            prompts: () => true,
            log: vi.fn(),
          }
        : { surface: 'desktop', log: vi.fn(), sites: () => sites },
    );
    if (session) sessions.push(session);
    return { config, runtime, session, generateText };
  }

  // 【補足】ModSession.create() は displayLanguage が対応言語（zh-CN / en）なら Mods 無しでもセッションを作るが、
  // 'off' や未対応の 'fr' では作らない。行を描画しないヘッドレス出力（JSON アダプター）でも作らない。
  it('starts for the setting alone, only where rows are drawn', () => {
    expect(setup().session).toBeInstanceOf(ModSession);
    expect(setup({ displayLanguage: 'off' }).session).toBeUndefined();
    expect(setup({ displayLanguage: 'fr' }).session).toBeUndefined();
    // Headless output draws no rows.
    // ヘッドレス出力は行を描画しない。
    expect(
      ModSession.create(
        {} as Config,
        settings({ displayLanguage: 'en' }),
        {} as JsonOutputAdapterInterface,
      ),
    ).toBeUndefined();
  });

  // 【補足】翻訳だけならサードパーティコードを動かさないので、未信頼ワークスペースでも動く。
  // その際、拡張機能の列挙・Mod の読み込み・ランタイム生成は一切行わないことも確認する。
  it('translates without installed Mods, including in an untrusted workspace', async () => {
    const { session, config } = setup({
      displayLanguage: 'en',
      trusted: false,
    });
    await session!.initialize(new AbortController().signal);
    expect(config.getExtensions).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(session!.canTranslateRow('AssistantMessage')).toBe(true);
    await expect(
      session!.askRow(
        'AssistantMessage',
        reply.props,
        new AbortController().signal,
        authorize,
      ),
    ).resolves.toEqual({
      status: 'answered',
      props: { ...reply.props, text: '译文' },
    });
  });

  // 【補足】Mods と翻訳を併用した場合、翻訳は Mod が書き換えた後のテキストに掛かる（順序: Mod の描画 → 翻訳）。
  // また翻訳は Mod の枠を消費しないので、32 個の拡張機能がすべてランタイムに渡されることも確認する。
  it('translates what installed Mods drew and leaves all 32 installed slots available', async () => {
    const { session } = setup({ mods: true, extensions: 32 });
    await session!.initialize(new AbortController().signal);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][0]).toHaveLength(32);
    const signal = new AbortController().signal;
    await expect(
      session!.askRow('AssistantMessage', reply.props, signal, authorize),
    ).resolves.toEqual({
      status: 'answered',
      props: { ...reply.props, text: '译文' },
    });
    expect(mocks.translate.mock.calls[0][0]).toBe(
      'Rewritten by an installed Mod',
    );
  });

  // 【補足】未信頼ワークスペースでは、インストール済み Mods は読み込まないが翻訳は使える。
  it('keeps installed Mods behind workspace trust', async () => {
    const { session } = setup({ mods: true, trusted: false });
    await session!.initialize(new AbortController().signal);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(session!.canTranslateRow('AssistantMessage')).toBe(true);
  });

  // 【補足】ベアモードや「全フック無効」の設定では、翻訳も含めて止まる（信頼以外のゲートは翻訳にも効く）。
  // it.each は配列の各要素で同じテストを繰り返す（%o はタイトルに要素を埋め込む書式）。
  it.each([{ bare: true }, { hooksDisabled: true }])(
    'keeps the other gates: %o',
    async (gate) => {
      const { session } = setup(gate);
      await session!.initialize(new AbortController().signal);
      expect(session!.canTranslateRow('AssistantMessage')).toBe(false);
    },
  );

  // 【補足】ホストが返答/思考の行を描画しない（sites が空）なら、翻訳対象が無いので翻訳不可。
  it('is not loaded by a host that draws no reply or thinking rows', async () => {
    const { session } = setup({ sites: [] });
    await session!.initialize(new AbortController().signal);
    expect(session!.canTranslateRow('AssistantMessage')).toBe(false);
  });

  // 【補足】翻訳が結果を返さなくても（undefined）、Mod による書き換えは失わずに返す。
  it('keeps installed rewrites when translation returns no result', async () => {
    const { session } = setup({ mods: true });
    mocks.translate.mockResolvedValueOnce(undefined);
    await session!.initialize(new AbortController().signal);
    await expect(
      session!.askRow(
        'AssistantMessage',
        reply.props,
        new AbortController().signal,
        authorize,
      ),
    ).resolves.toEqual({
      status: 'answered',
      props: { ...reply.props, text: 'Rewritten by an installed Mod' },
    });
  });

  // 【補足】翻訳が有効でも、Mod ランタイムの生成失敗は握りつぶさず initialize() の例外として伝える。
  it('still reports failures to load installed Mods', async () => {
    const { session } = setup({ mods: true });
    mocks.create.mockRejectedValueOnce(new Error('worker failed'));
    await expect(
      session!.initialize(new AbortController().signal),
    ).rejects.toThrow('worker failed');
  });

  // 【補足】ターミナルで翻訳（LLM 呼び出し）が終わらないうちにユーザーが次のプロンプトを送っても、
  // Mod の prompt.submit フック（runtime.submitPrompt）は翻訳の完了を待たずに呼ばれることを確認する。
  // 翻訳が Mod のディスパッチキュー（toolQueue）を塞ぐと、入力が固まってしまうため。
  // finally で必ず resolve しているのは、失敗時に保留中の Promise を残してテストをハングさせないため。
  it('admits a terminal prompt while translation is pending', async () => {
    const { session, runtime } = setup({ mods: true, terminal: true });
    const translation = deferred<string>();
    mocks.translate.mockReturnValueOnce(translation.promise);
    await session!.initialize(new AbortController().signal);
    const unwatch = session!.watchRow('session-1', reply, () => {});
    try {
      await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledOnce());
      const prompt = session!.submitPrompt(
        'Next prompt',
        new AbortController().signal,
      );
      try {
        await vi.waitFor(() => expect(runtime.submitPrompt).toHaveBeenCalled());
      } finally {
        translation.resolve('译文');
      }
      await expect(prompt).resolves.toEqual({ text: 'Next prompt' });
    } finally {
      translation.resolve('译文');
      unwatch?.();
    }
  });

  // 【補足】認可なしの askRow は翻訳せず 'unanswered' を返す。その結果（翻訳なし）がキャッシュされて、
  // 後から認可付きで問い合わせたときの翻訳を妨げてはいけない（キャッシュキーに認可の有無が含まれる）。
  it('does not let an unauthorized row ask suppress a later translation', async () => {
    const { session } = setup();
    const signal = new AbortController().signal;
    await session!.initialize(signal);
    await expect(
      session!.askRow('AssistantMessage', reply.props, signal),
    ).resolves.toEqual({ status: 'unanswered' });
    expect(mocks.translate).not.toHaveBeenCalled();
    await expect(
      session!.askRow('AssistantMessage', reply.props, signal, authorize),
    ).resolves.toMatchObject({ props: { text: '译文' } });
  });

  // 【補足】翻訳中にセッションが切り替わった（/resume など）場合:
  // 1. 実行中の翻訳に渡された AbortSignal（translate の第 4 引数）が中断される。
  // 2. 元の問い合わせは 'unanswered' で終わり、遅れて届いた古い訳文（'旧译文'）は使われない。
  // 3. 新しいセッションで問い合わせ直せば、改めて翻訳される。
  it('cancels a translation on session switch and ignores its late answer', async () => {
    const { config, session } = setup();
    const translation = deferred<string>();
    mocks.translate.mockReturnValueOnce(translation.promise);
    const signal = new AbortController().signal;
    await session!.initialize(signal);
    const ask = () =>
      session!.askRow('AssistantMessage', reply.props, signal, authorize);
    const original = ask();
    try {
      await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledOnce());
      const originalSignal = mocks.translate.mock.calls[0][3];
      config.getSessionId.mockReturnValue('session-2');
      await session!.syncSession('resume');
      expect(originalSignal.aborted).toBe(true);
      await expect(original).resolves.toEqual({ status: 'unanswered' });
    } finally {
      translation.resolve('旧译文');
    }
    await expect(ask()).resolves.toMatchObject({ props: { text: '译文' } });
  });

  // 【補足】同じ行でも「認可あり（Mod の書き換え＋翻訳）」と「認可なし（Mod の書き換えのみ）」は別の答えとして
  // キャッシュされ、混ざらない。翻訳（translate）は 1 回だけで、2 回目の認可付き問い合わせはキャッシュから返る。
  it('keeps installed Mod answers and translation answers distinct for remote asks', async () => {
    const { session } = setup({ mods: true });
    const signal = new AbortController().signal;
    await session!.initialize(signal);
    const authorized = () =>
      session!.askRow('AssistantMessage', reply.props, signal, authorize);
    await expect(authorized()).resolves.toMatchObject({
      props: { text: '译文' },
    });
    await expect(
      session!.askRow('AssistantMessage', reply.props, signal),
    ).resolves.toMatchObject({
      props: { text: 'Rewritten by an installed Mod' },
    });
    await expect(authorized()).resolves.toMatchObject({
      props: { text: '译文' },
    });
    expect(mocks.translate).toHaveBeenCalledOnce();
  });

  // 【補足】トランスクリプトの分岐（branch）が変わった（例: 巻き戻し＝rewind で以前の会話が無効になった）場合:
  // 1. 1 件目の翻訳は LLM 応答待ち、2 件目はキューで待機中。
  // 2. branch を進めると両方の認可が isCurrent()=false になり、どちらも 'unanswered' で終わる。
  // 3. 待機中だった 2 件目は LLM を呼ばない（generateText は 1 回のまま）。
  // 4. 新しい認可で問い合わせ直すと翻訳される。
  it('drops the pending and queued translations when their transcript branch changes', async () => {
    const { session, generateText } = setup();
    const firstModelReply = deferred<{ text: string }>();
    generateText.mockReturnValueOnce(firstModelReply.promise);
    mocks.translate.mockImplementation(translateWithFakeModel);
    const signal = new AbortController().signal;
    let branch = 1;
    const authorizeFirstBranch = authorizeWhen(() => branch === 1);
    const secondReply = { ...reply.props, text: 'Another reply' };
    await session!.initialize(signal);
    const pending = session!.askRow(
      'AssistantMessage',
      reply.props,
      signal,
      authorizeFirstBranch,
    );
    try {
      await vi.waitFor(() => expect(generateText).toHaveBeenCalledOnce());
      const queued = session!.askRow(
        'AssistantMessage',
        secondReply,
        signal,
        authorizeFirstBranch,
      );
      branch++;
      firstModelReply.resolve({ text: '旧译文' });
      await expect(pending).resolves.toEqual({ status: 'unanswered' });
      await expect(queued).resolves.toEqual({ status: 'unanswered' });
      expect(generateText).toHaveBeenCalledOnce();
    } finally {
      firstModelReply.resolve({ text: '旧译文' });
    }
    await expect(
      session!.askRow('AssistantMessage', secondReply, signal, authorize),
    ).resolves.toEqual({ status: 'answered', props: translatedReply });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  // 【補足】翻訳関数が LLM リクエストを準備している間（parsing、例: Markdown の解析）に認可が失効したら、
  // LLM を呼ぶ前に再確認して中止する（generateText が呼ばれない）。認可は非同期処理の区切りごとに確認する必要がある。
  it('rechecks remote authorization after preparing the model request', async () => {
    const { session, generateText } = setup();
    const parsing = deferred<void>();
    mocks.translate.mockImplementationOnce(async (...args) => {
      await parsing.promise;
      return translateWithFakeModel(...args);
    });
    const signal = new AbortController().signal;
    let authorized = true;
    await session!.initialize(signal);
    const pending = session!.askRow(
      'AssistantMessage',
      reply.props,
      signal,
      authorizeWhen(() => authorized),
    );
    try {
      await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledOnce());
      authorized = false;
    } finally {
      parsing.resolve();
    }
    await expect(pending).resolves.toEqual({ status: 'unanswered' });
    expect(generateText).not.toHaveBeenCalled();
  });

  // 【補足】使うモデルの決定（getAllConfiguredModels によるルーティング）の直後、マイクロタスクで認可が失効する状況を作り、
  // 非同期のモデル呼び出しを始める前に認可を確認し直して LLM を呼ばないことを確認する。
  // queueMicrotask は「現在の同期処理が終わった直後」にコールバックを実行する Node.js/ブラウザ共通の API。
  it('rechecks authorization before starting asynchronous model routing', async () => {
    const { config, session, generateText } = setup();
    mocks.translate.mockImplementation(translateWithFakeModel);
    let authorized = true;
    config.getAllConfiguredModels.mockImplementationOnce(() => {
      queueMicrotask(() => {
        authorized = false;
      });
      return [];
    });
    const signal = new AbortController().signal;
    await session!.initialize(signal);
    await expect(
      session!.askRow(
        'AssistantMessage',
        reply.props,
        signal,
        authorizeWhen(() => authorized),
      ),
    ).resolves.toEqual({ status: 'unanswered' });
    expect(config.getAllConfiguredModels).toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
  });

  // 【補足】本物の AcpDisplayTranslationRows（ACP 側で翻訳の認可を管理するクラス）と BaseLlmClient.generateText を使い、
  // 巻き戻し（rewind）がプロバイダーへの送信を止めることを結合的に確認する。recorded の true/false で 2 通り:
  //   - true: ChatRecordingService（会話記録）がある場合。rebuildTurnBoundaries([]) で記録上のターンを消す。
  //   - false: 記録が無い場合。rewindLiveRows('removed-prompt') でライブの行を巻き戻す。
  // 手順: 認可を取得 → askRow 開始 → モデルのルーティング中（resolveForModel）に巻き戻し → ルーティング完了。
  // 期待: 'unanswered'、generateText は AbortError で reject、generateContent（実際の API 送信）は呼ばれない。
  // その後、行が改めて完了扱いになり新しい認可で問い合わせれば、翻訳され API が 1 回呼ばれる。
  it.each([true, false])(
    'cancels provider dispatch after a rewind with recording=%s',
    async (recorded) => {
      const { config, session, generateText } = setup();
      const recorder = recorded
        ? new ChatRecordingService(config as unknown as Config)
        : undefined;
      config.getChatRecordingService.mockReturnValue(recorder);
      const rows = new AcpDisplayTranslationRows(config as unknown as Config);
      rows.recordLiveCheckpoint('removed-prompt');
      rows.rememberCompleted('AssistantMessage', reply.props.text);
      mocks.translate.mockImplementation(translateWithFakeModel);
      const routingStarted = deferred<void>();
      const finishRouting = deferred<void>();
      const generateContent = vi.fn(async () => ({
        candidates: [{ content: { parts: [{ text: '译文' }] } }],
      }));
      const client = {
        config,
        async resolveForModel() {
          routingStarted.resolve();
          await finishRouting.promise;
          return {
            contentGenerator: { generateContent },
            contentGeneratorConfig: {},
            model: 'model',
          };
        },
      };
      generateText.mockImplementation((options: GenerateTextOptions) =>
        BaseLlmClient.prototype.generateText.call(client, options),
      );
      const signal = new AbortController().signal;
      await session!.initialize(signal);
      const authorization = await rows.authorize(
        'AssistantMessage',
        reply.props.text,
      );
      expect(authorization?.isCurrent()).toBe(true);
      const pending = session!.askRow(
        'AssistantMessage',
        reply.props,
        signal,
        authorization,
      );
      await routingStarted.promise;
      if (recorder) recorder.rebuildTurnBoundaries([]);
      else rows.rewindLiveRows('removed-prompt');
      finishRouting.resolve();
      await expect(pending).resolves.toEqual({ status: 'unanswered' });
      await expect(generateText.mock.results[0].value).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(generateContent).not.toHaveBeenCalled();

      rows.rememberCompleted('AssistantMessage', reply.props.text);
      const replacement = await rows.authorize(
        'AssistantMessage',
        reply.props.text,
      );
      await expect(
        session!.askRow('AssistantMessage', reply.props, signal, replacement),
      ).resolves.toEqual({ status: 'answered', props: translatedReply });
      expect(generateContent).toHaveBeenCalledOnce();
    },
  );

  // 【補足】キャッシュ済みの訳文でも、返す直前に認可が失効していたら返さない（'unanswered'）。
  // expiringAuthorization は 1 回目の isCurrent() だけ true、以降 false を返す。翻訳自体は最初の 1 回のみ。
  it('does not return a cached translation after authorization expires', async () => {
    const { session } = setup();
    const signal = new AbortController().signal;
    await session!.initialize(signal);
    await expect(
      session!.askRow('AssistantMessage', reply.props, signal, authorize),
    ).resolves.toEqual({ status: 'answered', props: translatedReply });
    const expiringAuthorization = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    await expect(
      session!.askRow(
        'AssistantMessage',
        reply.props,
        signal,
        authorizeWhen(expiringAuthorization),
      ),
    ).resolves.toEqual({ status: 'unanswered' });
    expect(mocks.translate).toHaveBeenCalledOnce();
  });
});
