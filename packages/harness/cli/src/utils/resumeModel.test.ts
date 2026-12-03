/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {
  type Config,
  ModelProviderManager,
  type Model,
  type ModelConfig,
} from '@qwen-code/core';
import {
  restoreModelFromResumeData,
  restoreRuntimeConfigFromResumeData,
} from './resumeModel.js';
import { testListedModel } from '../../../core/src/test-utils/listed-model.js';

// 【補足】このファイルの役割: resumeModel.ts の restoreModelFromResumeData() と
// restoreRuntimeConfigFromResumeData() の単体テスト。これらはセッション再開（--resume / /resume）時に、
// 保存済みトランスクリプトに記録されたモデル・生成パラメータ・推論強度（reasoning effort）・
// コンテキストウィンドウを現在の Config に戻す関数で、startup/rootCommandHandler.ts や
// ui/hooks/useSessionResume.ts から呼ばれる。
// 検証の観点:
//   1. カタログ（モデル一覧）に存在し有効なモデルだけを復元する。
//   2. CLI 引数（--model / --reasoning-effort / --context-window）による明示指定は上書きしない。
//   3. 復元した設定は「このセッション限り」（persist しない）で書き込む。
//   4. 非同期処理の途中でモデル・アカウント・セッションが変わったら復元を破棄する（競合対策）。
// 【補足】実物の ModelProviderManager を使うとプロバイダー設定やファイルが必要になるため、
// prototype のメソッドを vi.spyOn で差し替え、下の listedModels / preferences（メモリ上の Map）を
// 擬似的なモデルカタログ・モデル別設定ストアとして使う。

// 【補足】テスト間で共有する擬似状態。listedModels = カタログに載っているモデル、
// preferences = モデルキー → モデル別設定（ModelConfig）、setModelConfig = 書き込み呼び出しのスパイ。

let listedModels: Model[] = [];
let preferences: Map<string, ModelConfig>;
let setModelConfig: MockInstance<ModelProviderManager['setModelConfig']>;

// 【補足】restore* 関数が使う Config のメソッドだけを持つフェイクを作る。
// setModel() は呼ばれると getModel() の戻り値も更新するので、「モデルが切り替わった」状態を再現できる。
// `as unknown as Config` は型を強制変換する TypeScript の書き方（Java のキャストより緩く、実行時チェックはない）。
function makeConfig(): Config {
  return {
    getCliModel: vi.fn().mockReturnValue(undefined),
    getCliReasoningEffort: vi.fn().mockReturnValue(undefined),
    getCliContextWindow: vi.fn().mockReturnValue(undefined),
    getModelRequestIdentity: vi.fn(() => 'account-1'),
    getSessionId: vi.fn(() => 'session-1'),
    getModel: vi.fn().mockReturnValue('current-model'),
    getAvailableContextWindows: vi.fn().mockReturnValue([128000, 200000]),
    setModel: vi.fn(async function (this: Config, model: string) {
      vi.mocked(this.getModel).mockReturnValue(model);
      return true;
    }),
    getModelProviderManager: () =>
      Object.create(ModelProviderManager.prototype) as ModelProviderManager,
  } as unknown as Config;
}

function addCatalogModel(key: string, enable = true) {
  listedModels.push(testListedModel(key, { enable }));
}

/** 与 provider 一致的补丁语义：字段级合并，显式 undefined 表示清除。 */
// 実際のプロバイダーと同じパッチ（patch）の意味論: フィールド単位でマージし、明示的な undefined は削除を表す。
// 【補足】例: base = { sampling: { temperature: 0.2, topK: 40 } } に
// patch = { sampling: { temperature: undefined } } を適用すると { sampling: { topK: 40 } } になる。
// グループごと undefined（例: { context: undefined }）ならそのグループ全体を消す。
function applyPatch(base: ModelConfig, patch: ModelConfig): ModelConfig {
  const next: Record<string, Record<string, unknown> | undefined> = {
    ...(base as Record<string, Record<string, unknown>>),
  };
  for (const [group, fields] of Object.entries(patch)) {
    if (fields === undefined) {
      delete next[group];
      continue;
    }
    const merged = { ...next[group] };
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) delete merged[field];
      else merged[field] = value;
    }
    next[group] = merged;
  }
  return next as ModelConfig;
}

// 【補足】各テストの前に擬似カタログと設定ストアを空にし、ModelProviderManager の
// listModels / getModel / getModelConfig / setModelConfig をメモリ上の状態を読み書きする実装に差し替える。
function resetCatalogModels() {
  listedModels = [];
  preferences = new Map();
  vi.spyOn(ModelProviderManager.prototype, 'listModels').mockImplementation(
    async () => listedModels,
  );
  vi.spyOn(ModelProviderManager.prototype, 'getModel').mockImplementation(
    async (key) => listedModels.find((model) => model.key === key),
  );
  vi.spyOn(
    ModelProviderManager.prototype,
    'getModelConfig',
  ).mockImplementation((target) =>
    preferences.get(typeof target === 'string' ? target : target.key),
  );
  setModelConfig = vi
    .spyOn(ModelProviderManager.prototype, 'setModelConfig')
    .mockImplementation((model, patch) => {
      preferences.set(
        model.key,
        applyPatch(preferences.get(model.key) ?? {}, patch),
      );
      return true;
    });
}

/** 某模型收到的偏好写入：[patch, persist]。 */
// 指定モデルが受け取った設定書き込みの一覧を [patch, persist] の形で返す。
// 【補足】persist が true だと設定ファイルへ永続化される。再開時の復元は「このセッション限り」であるべきなので、
// テストでは persist が falsy であることをこのヘルパーで確認する。
function writesTo(key: string): Array<[ModelConfig, boolean | undefined]> {
  return setModelConfig.mock.calls
    .filter(([model]) => model.key === key)
    .map(([, patch, persist]) => [patch, persist]);
}

// 【補足】モデル自体の復元（config.setModel を呼ぶかどうか）を検証するグループ。
describe('restoreModelFromResumeData', () => {
  beforeEach(() => {
    resetCatalogModels();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('restores the resume model when the catalog knows it is enabled', async () => {
    addCatalogModel('resume-model', true);
    const config = makeConfig();

    await restoreModelFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'resume-model',
    });

    expect(config.setModel).toHaveBeenCalledWith('resume-model', true);
  });

  // 【補足】カタログにないモデル（削除済み・別アカウントのモデルなど）へは切り替えない。
  // 切り替えてしまうと、再開直後の最初のリクエストが存在しないモデル宛てに送られて失敗する。
  it('skips a resume model that is missing from a loaded catalog', async () => {
    addCatalogModel('other-model', true);
    const config = makeConfig();

    await restoreModelFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'missing-model',
    });

    expect(config.setModel).not.toHaveBeenCalled();
  });

  it('skips a resume model that is disabled in the catalog', async () => {
    addCatalogModel('disabled-model', false);
    const config = makeConfig();

    await restoreModelFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'disabled-model',
    });

    expect(config.setModel).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーが --model を明示した場合はそちらを優先し、トランスクリプトのモデルに戻さない。
  it('keeps an explicit CLI model override', async () => {
    addCatalogModel('resume-model', true);
    const config = makeConfig();
    vi.mocked(config.getCliModel).mockReturnValue('cli-model');

    await restoreModelFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'resume-model',
    });

    expect(config.setModel).not.toHaveBeenCalled();
  });

  // 【補足】CLI の --reasoning-effort（ここでは low）はモデル切り替え後も引き継ぐ。
  // 一方、再開先モデルが持っていた sampling（temperature 0.8）は残す。書き込みは永続化しない。
  it('carries the CLI reasoning onto the resumed model and keeps its sampling', async () => {
    addCatalogModel('current-model');
    addCatalogModel('resume-model');
    preferences.set('current-model', { reasoning: { effort: 'low' } });
    preferences.set('resume-model', {
      reasoning: { effort: 'high' },
      sampling: { temperature: 0.8 },
    });
    const config = makeConfig();
    vi.mocked(config.getCliReasoningEffort).mockReturnValue('low');

    await restoreModelFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'resume-model',
    });

    expect(preferences.get('resume-model')).toMatchObject({
      reasoning: { effort: 'low' },
      sampling: { temperature: 0.8 },
    });
    expect(writesTo('resume-model').every(([, persist]) => !persist)).toBe(
      true,
    );
  });
});

// 【補足】モデル以外の実行時設定（generation / reasoningEffort / contextWindow）を含む一括復元のグループ。
// トランスクリプト側の値の意味: undefined = 記録なし（何もしない）、null = 「未設定だった」（設定を消す）。
describe('restoreRuntimeConfigFromResumeData', () => {
  beforeEach(() => {
    resetCatalogModels();
    addCatalogModel('current-model');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('restores the resume context window after restoring the model', async () => {
    addCatalogModel('resume-model', true);
    const config = makeConfig();
    vi.mocked(config.getAvailableContextWindows).mockReturnValue([
      128000, 256000,
    ]);

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'resume-model',
      contextWindow: 256000,
    });

    expect(config.setModel).toHaveBeenCalledWith('resume-model', true);
    expect(writesTo('resume-model')).toEqual([
      [{ context: { contextWindow: 256000 } }, undefined],
    ]);
  });

  // 【補足】--model に表示名（'Resume Model'）が渡され、解決後のモデルが再開モデルと同じ場合は、
  // setModel は不要だがモデル単位の設定（推論強度・sampling・コンテキスト）は復元する。
  it('restores model-scoped runtime settings when the active CLI model resolves to the resumed model', async () => {
    addCatalogModel('resume-model', true);
    const config = makeConfig();
    vi.mocked(config.getCliModel).mockReturnValue('Resume Model');
    vi.mocked(config.getModel).mockReturnValue('resume-model');
    vi.mocked(config.getAvailableContextWindows).mockReturnValue([
      128000, 400000,
    ]);

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'resume-model',
      generation: { temperature: 0.6 },
      reasoningEffort: 'high',
      contextWindow: 400000,
    });

    expect(config.setModel).not.toHaveBeenCalled();
    expect(preferences.get('resume-model')).toMatchObject({
      reasoning: { effort: 'high' },
      sampling: { temperature: 0.6 },
      context: { contextWindow: 400000 },
    });
  });

  // 【補足】トランスクリプトにモデルが記録されておらず CLI でモデルが指定されている場合、
  // どのモデルの設定か判断できないため、モデル単位の設定は一切書き込まない。
  it('keeps model-scoped CLI settings when the resumed model is unknown', async () => {
    const config = makeConfig();
    vi.mocked(config.getCliModel).mockReturnValue('cli-model');
    vi.mocked(config.getModel).mockReturnValue('cli-model');

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      generation: { temperature: 0.6 },
      reasoningEffort: 'high',
      contextWindow: 128000,
    });

    expect(setModelConfig).not.toHaveBeenCalled();
  });

  // 【補足】generation（temperature, topK, reasoning）が reasoning / sampling グループに振り分けて
  // 保存され（正規化）、永続化されないことと、戻り値に復元結果が入ることを確認する。
  it('restores normalized generation config as session-only preference', async () => {
    const config = makeConfig();

    const restored = await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      generation: {
        temperature: 0.6,
        topK: 40,
        reasoning: { effort: 'high', preserve: false },
      },
    });

    expect(preferences.get('current-model')).toMatchObject({
      reasoning: { effort: 'high', preserve: false },
      sampling: { temperature: 0.6, topK: 40 },
    });
    expect(writesTo('current-model').every(([, persist]) => !persist)).toBe(
      true,
    );
    expect(restored.generation).toEqual({
      temperature: 0.6,
      topK: 40,
      reasoning: { effort: 'high', preserve: false },
    });
  });

  // 【補足】generation: null は「元のセッションでは未設定だった」ことを表すので、現在の値を消して揃える。
  it('clears generation config when the resumed session explicitly had none', async () => {
    preferences.set('current-model', { sampling: { temperature: 0.2 } });
    const config = makeConfig();

    const restored = await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      generation: null,
    });

    expect(
      preferences.get('current-model')?.sampling?.temperature,
    ).toBeUndefined();
    expect(restored.generation).toBeNull();
  });

  // 【補足】CLI の推論強度（max）が指定されていれば reasoning は上書きせず、sampling だけ復元する。
  // generation 内の reasoning（low, budgetTokens）も適用されない（thinking が増えない）ことを確認する。
  it('keeps a CLI reasoning override while restoring sampling fields', async () => {
    preferences.set('current-model', { reasoning: { effort: 'max' } });
    const config = makeConfig();
    vi.mocked(config.getCliReasoningEffort).mockReturnValue('max');

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      generation: {
        temperature: 0.7,
        reasoning: { effort: 'low', budgetTokens: 1024 },
      },
      reasoningEffort: 'low',
    });

    expect(preferences.get('current-model')).toMatchObject({
      reasoning: { effort: 'max' },
      sampling: { temperature: 0.7 },
    });
    expect(
      preferences.get('current-model')?.reasoning?.thinking,
    ).toBeUndefined();
  });

  // 【補足】contextWindow: null なら、パッチで contextWindow を undefined にして既定値へ戻す。
  it('clears a context window when the resumed session explicitly had none', async () => {
    preferences.set('current-model', { context: { contextWindow: 128000 } });
    const config = makeConfig();

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      contextWindow: null,
    });

    expect(writesTo('current-model')).toEqual([
      [{ context: { contextWindow: undefined } }, undefined],
    ]);
    vi.unstubAllEnvs();
  });

  it('skips context restore when --context-window was provided', async () => {
    const config = makeConfig();
    vi.mocked(config.getCliContextWindow).mockReturnValue('128000');

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      contextWindow: 256000,
    });

    expect(setModelConfig).not.toHaveBeenCalled();
  });

  // 【補足】モデルが対応しない値（候補 [128000] に 256000 はない）は適用しない。
  it('skips a context window unsupported by the resumed model', async () => {
    const config = makeConfig();
    vi.mocked(config.getAvailableContextWindows).mockReturnValue([128000]);

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      contextWindow: 256000,
    });

    expect(setModelConfig).not.toHaveBeenCalled();
  });

  // 【補足】setModelConfig が例外を投げても再開全体は失敗させず、その項目だけ未復元（undefined）にする。
  it('skips an effort the model rejects without failing the resume', async () => {
    setModelConfig.mockImplementationOnce(() => {
      throw new Error('unsupported effort');
    });
    const config = makeConfig();

    const restored = await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      reasoningEffort: 'max',
    });

    expect(restored.reasoningEffort).toBeUndefined();
  });

  // 【補足】モデルを戻せなかった場合、モデル単位の設定を現在の別モデルに誤って書き込まないことを確認する。
  it('does not apply context when the resume model could not be restored', async () => {
    addCatalogModel('other-model', true);
    const config = makeConfig();

    await restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      model: 'missing-model',
      contextWindow: 128000,
    });

    expect(config.setModel).not.toHaveBeenCalled();
    expect(setModelConfig).not.toHaveBeenCalled();
  });
});

// 【補足】describe 名（中国語）の意味:「復元中の問い合わせに対する非同期の分離」。
// 非同期のモデル一覧取得を待っている間に状態が変わった場合、古い復元結果を適用しないことを検証する。
describe('恢复查询的异步隔离', () => {
  beforeEach(resetCatalogModels);
  afterEach(() => vi.restoreAllMocks());

  // 【補足】テスト名の意味:「問い合わせ中に %s が変わったら復元結果を破棄する」。
  // 手順: 1. listModels() を未解決の Promise にして処理を途中で止める。
  //       2. その間にモデル / アカウント（リクエスト識別子）/ セッション ID のいずれかを変える。
  //       3. Promise を解決（complete）して処理を再開させる。
  //       4. setModel も setModelConfig も呼ばれないこと（＝古い結果を捨てたこと）を確認する。
  // `let complete!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it.each(['model', 'account', 'session'])(
    '丢弃查询期间 %s 变化后的恢复结果',
    async (changed) => {
      const config = makeConfig();
      let complete!: (models: Model[]) => void;
      vi.mocked(
        config.getModelProviderManager().listModels,
      ).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const restoring = restoreRuntimeConfigFromResumeData(config, {
        sessionId: 'session-1',
        messages: [],
        model: 'resume-model',
        generation: { temperature: 0.6 },
        reasoningEffort: 'high',
        contextWindow: 128000,
      });
      if (changed === 'model')
        vi.mocked(config.getModel).mockReturnValue('new-model');
      if (changed === 'account')
        vi.mocked(config.getModelRequestIdentity).mockReturnValue('account-2');
      if (changed === 'session')
        vi.mocked(config.getSessionId).mockReturnValue('session-2');
      complete([]);
      await restoring;
      expect(config.setModel).not.toHaveBeenCalled();
      expect(setModelConfig).not.toHaveBeenCalled();
    },
  );

  // 【補足】テスト名の意味:「generation の書き込みが終わってから推論強度を復元する」。
  // getModel() を未解決のまま止めた間は何も書き込まれず、再開後は
  // 1 回目に sampling（generation）、2 回目に reasoning（effort）の順で書き込まれることを確認する。
  // 順序が逆だと、generation の reasoning が後から effort を上書きしてしまう恐れがある。
  it('等待 generation 提交后才恢复 effort', async () => {
    addCatalogModel('current-model');
    const config = makeConfig();
    let complete!: () => void;
    const getModel = vi.mocked(config.getModelProviderManager().getModel);
    getModel.mockImplementationOnce(
      (key) =>
        new Promise((resolve) => {
          complete = () =>
            resolve(listedModels.find((model) => model.key === key));
        }),
    );
    const restoring = restoreRuntimeConfigFromResumeData(config, {
      sessionId: 'session-1',
      messages: [],
      generation: { temperature: 0.6 },
      reasoningEffort: 'high',
    });
    await vi.waitFor(() => expect(getModel).toHaveBeenCalled());
    expect(setModelConfig).not.toHaveBeenCalled();
    complete();
    await restoring;
    const writes = writesTo('current-model');
    expect(writes).toHaveLength(2);
    expect(writes[0]![0].sampling?.temperature).toBe(0.6);
    expect(writes[1]![0]).toEqual({ reasoning: { effort: 'high' } });
  });
});
