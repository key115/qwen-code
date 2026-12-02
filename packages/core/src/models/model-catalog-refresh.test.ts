/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultOutputCeiling, tokenLimit } from '../core/tokenLimits.js';
import bundled from './generated/model-registry.json' with { type: 'json' };
import {
  getModelCatalogCachePath,
  invalidateModelCatalog,
  loadModelCatalog,
  lookupModelCatalog,
  MODEL_CATALOG_PROJECTION_VERSION,
} from './model-catalog.js';
import {
  MODELS_DEV_PROVIDERS,
  MODELS_DEV_URL,
  refreshModelCatalog,
  trimModelsDevCatalog,
  type ModelsDevApi,
} from './model-catalog-refresh.js';

const NOW = '2026-09-16T00:00:00.000Z';
const LONG_AGO = '2000-01-01T00:00:00.000Z';

const chat = (
  id: string,
  limit: { context?: number; input?: number; output?: number },
  input: string[] = ['text'],
) => ({
  id,
  tool_call: true,
  limit,
  modalities: { input, output: ['text'] },
});

const providerStubs = Object.fromEntries(
  MODELS_DEV_PROVIDERS.map((provider) => [
    provider,
    {
      models: {
        placeholder: {
          id: `${provider}-placeholder`,
          tool_call: false,
          modalities: { input: ['text'], output: ['text'] },
        },
      },
    },
  ]),
) as ModelsDevApi;

const api: ModelsDevApi = {
  ...providerStubs,
  anthropic: {
    models: {
      'claude-x': chat('claude-x', { context: 200000, output: 64000 }, [
        'text',
        'image',
        'pdf',
      ]),
    },
  },
  openai: {
    models: {
      'gpt-x': chat(
        'gpt-x',
        { context: 400000, input: 272000, output: 128000 },
        ['text', 'image'],
      ),
      // Not an agent model: no tool calling.
      //
      // 日本語
      // ツールを呼び出せないため、エージェント用のモデルではありません。
      'embed-x': {
        id: 'embed-x',
        tool_call: false,
        limit: { context: 8192, output: 1 },
        modalities: { input: ['text'], output: ['text'] },
      },
      // Not an agent model: does not answer in text.
      //
      // 日本語
      // テキストで応答しないため、エージェント用のモデルではありません。
      'tts-x': {
        id: 'tts-x',
        tool_call: true,
        limit: { context: 8192, output: 16384 },
        modalities: { input: ['text'], output: ['audio'] },
      },
    },
  },
  zai: {
    models: {
      // Same id as the alibaba-cn entry below, different serving limits.
      //
      // 日本語
      // 下の alibaba-cn の項目と同じ ID ですが、提供時の上限が異なります。
      'glm-x': chat('glm-x', { context: 204800, output: 131072 }),
    },
  },
  'alibaba-cn': {
    models: {
      'qwen-x': chat('qwen-x', { context: 1000000, output: 65536 }, [
        'text',
        'image',
        'video',
      ]),
      'glm-x': chat('glm-x', { context: 202752, output: 16384 }),
      // Both normalize onto `foo`, neither verbatim, and they disagree.
      //
      // 日本語
      // どちらの表記もそのままでは `foo` ではなく、正規化すると同じ `foo` になり、値は異なります。
      'foo-v3': chat('foo-v3', { context: 3000 }),
      'foo-v4': chat('foo-v4', { context: 4000 }),
      // Invalid limits must not become catalog defaults.
      //
      // 日本語
      // 無効な上限をカタログの既定値にしてはいけません。
      'nothing-known': chat('nothing-known', { context: -1, output: 0 }),
      'tiny-context': chat('tiny-context', {
        context: 8_192,
        output: 4_096,
      }),
    },
  },
  alibaba: {
    models: {
      'qwen-x': chat('qwen-x', { context: 1000000, output: 65536 }, [
        'text',
        'image',
        'video',
      ]),
    },
  },
  openrouter: {
    models: {
      'router-only': chat('router-only', { context: 9, output: 9 }),
    },
  },
  thinkingmachines: {
    models: {
      // First-party vendor outside the allowlist (issue #8558): its
      // modalities project, its endpoint limits do not.
      //
      // 日本語
      // 許可リストに含まれないモデル提供元です（#8558）。
      // モダリティーは取り込みますが、そのエンドポイントの上限は取り込みません。
      inkling: chat('inkling', { context: 65536, output: 65536 }, [
        'text',
        'image',
      ]),
    },
  },
};

const trimmed = {
  'claude-x': {
    context: 200000,
    output: 64000,
    modalities: { image: true, pdf: true },
  },
  'gpt-x': { context: 272000, output: 128000, modalities: { image: true } },
  inkling: { modalities: { image: true } },
  // Text-only declaration survives as an empty modalities record on an entry
  // that ships limits: fidelity a future narrowing can tell from "unknown".
  //
  // 日本語
  // テキスト専用の宣言は、上限を含む項目では空のモダリティーのレコードとして残ります。
  // 後の絞り込みの際に「不明」と区別できる状態を保ちます。
  'tiny-context': { output: 4_096, modalities: {} },
  'qwen-x': {
    context: 1000000,
    output: 65536,
    modalities: { image: true, video: true },
  },
};

const ENV_NAMES = [
  'QWEN_HOME',
  'QWEN_CODE_MODELS_DEV',
  'QWEN_CODE_MODELS_DEV_REFRESH',
  'QWEN_CODE_MODELS_DEV_URL',
];

describe('trimModelsDevCatalog', () => {
  it('keeps limits from allowlisted providers and unions modalities across all of them, keyed by normalized id', () => {
    expect(trimModelsDevCatalog(api, NOW)).toEqual({
      source: MODELS_DEV_URL,
      fetchedAt: NOW,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: trimmed,
    });
  });

  it('ignores pure-mirror providers so a hub cannot veto first-party numbers', () => {
    // modelscope republishes GLM under a vendor-qualified id with different
    // serving limits; it is not in MODELS_DEV_PROVIDERS, so the first-party
    // z.ai entry wins outright instead of the key being dropped for
    // disagreement. A dated alias inside one first-party provider still
    // conflicts and drops.
    //
    // 日本語
    // modelscope は異なる提供上限とベンダー名付きの ID で GLM を再公開しています。
    // MODELS_DEV_PROVIDERS に含まれないので、
    // 値の不一致を理由にキーを除外することはなく、提供元の z.ai の項目が優先されます。
    // 1つの提供元の中で日付付きの別名と上限が食い違う場合は、
    // 引き続き競合として除外します。
    const models = trimModelsDevCatalog(
      {
        zai: { models: { 'glm-4.6': chat('glm-4.6', { output: 131072 }) } },
        modelscope: {
          models: {
            'ZhipuAI/GLM-4.6': chat('ZhipuAI/GLM-4.6', { output: 98304 }),
          },
        },
        deepseek: {
          models: {
            'deepseek-r1': chat('deepseek-r1', { output: 16384 }),
            'deepseek-r1-0528': chat('deepseek-r1-0528', { output: 32768 }),
          },
        },
      },
      NOW,
    ).models;
    expect(models['glm-4.6']).toEqual({ output: 131072, modalities: {} });
    expect(models).not.toHaveProperty('deepseek-r1');
  });

  it('does not widen non-vision DeepSeek models', () => {
    const models = trimModelsDevCatalog(
      {
        deepseek: {
          models: {
            bare: chat('deepseek-v4-flash', {}, ['text', 'image']),
            next: chat('deepseek-v4.1-flash', {}, ['text', 'image']),
            vision: chat('deepseek-v4-flash-vision-exp', {}, ['text', 'image']),
            // normalize('deepseek-v3') === 'deepseek': the bare-model record
            // the #10270 narrowing exists for collapses onto the family root,
            // which passes isModelCatalogKey — the guard must key on the
            // family, not the hyphenated prefix.
            //
            // 日本語
            // normalize('deepseek-v3') は 'deepseek' を返します。
            // #10270 の絞り込みの対象である接尾辞なしのレコードは、系列の根の名前に正規化されます。
            // その名前は isModelCatalogKey を通るため、確認の対象にするのは、
            // ハイフン付きの接頭辞ではなく系列の名前です。
            root: chat('deepseek-v3', {}, ['text', 'image']),
          },
        },
      },
      NOW,
    ).models;

    expect(models['deepseek-v4-flash']).toBeUndefined();
    expect(models['deepseek-v4.1-flash']).toBeUndefined();
    expect(models['deepseek']?.modalities?.image).toBeUndefined();
    expect(models['deepseek-v4-flash-vision-exp']).toEqual({
      modalities: { image: true },
    });
  });

  it('drops an id whose providers disagree instead of picking one', () => {
    // glm-x is served by zai and alibaba-cn with different output limits, so
    // the regex tables keep their current answer.
    //
    // 日本語
    // glm-x は zai と alibaba-cn で提供され、出力上限が異なるため、
    // 正規表現の表が返す値を維持します。
    expect(trimModelsDevCatalog(api, NOW).models).not.toHaveProperty('glm-x');
  });

  it('drops an id whose aliases disagree and none is verbatim', () => {
    expect(trimModelsDevCatalog(api, NOW).models).not.toHaveProperty('foo');
  });

  it('keeps an id two providers agree on', () => {
    // qwen-x is listed identically by alibaba-cn and alibaba.
    //
    // 日本語
    // qwen-x は alibaba-cn と alibaba で同じ内容が掲載されています。
    expect(trimModelsDevCatalog(api, NOW).models['qwen-x']).toBeDefined();
  });

  it('drops models that cannot drive an agent turn', () => {
    const models = trimModelsDevCatalog(api, NOW).models;
    expect(models).not.toHaveProperty('embed-x');
    expect(models).not.toHaveProperty('tts-x');
  });

  it('drops a model with no usable field and providers outside the list', () => {
    const models = trimModelsDevCatalog(api, NOW).models;
    expect(models).not.toHaveProperty('nothing-known');
    expect(models).not.toHaveProperty('router-only');
  });

  it('projects modalities, but not limits, for a first-party vendor outside the allowlist', () => {
    // issue #8558: thinkingmachines/inkling's image support was invisible
    // because the allowlist gated the whole entry.
    //
    // 日本語
    // #8558。thinkingmachines/inkling の画像対応は、許可リストが
    // 項目全体を制限していたため反映されませんでした。
    expect(trimModelsDevCatalog(api, NOW).models['inkling']).toEqual({
      modalities: { image: true },
    });
  });

  it('ignores modality claims from untrusted routers', () => {
    const models = trimModelsDevCatalog(
      {
        zai: {
          models: {
            'glm-x': chat('glm-x', { context: 204800 }, ['text', 'image']),
          },
        },
        openrouter: {
          models: { 'glm-x': chat('glm-x', { context: 999 }, ['text', 'pdf']) },
        },
      },
      NOW,
    ).models;
    expect(models['glm-x']).toEqual({
      context: 204800,
      modalities: { image: true },
    });
  });

  it('records the source it was trimmed from', () => {
    expect(trimModelsDevCatalog({}, NOW, 'https://mirror/api.json')).toEqual({
      source: 'https://mirror/api.json',
      fetchedAt: NOW,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: {},
    });
  });

  it('omits a key that is unreachable by its own normalized spelling', () => {
    // normalize('acme-v3-0324') -> 'acme-v3', which itself normalizes to
    // 'acme': the entry could never be looked up by the id it describes.
    //
    // 日本語
    // normalize('acme-v3-0324') は 'acme-v3' を返し、その値も正規化すると
    // 'acme' になるため、項目が表す ID 自体では取得できません。
    const models = trimModelsDevCatalog(
      {
        alibaba: {
          models: {
            'acme-v3-0324': chat('acme-v3-0324', {
              context: 163840,
              output: 163840,
            }),
          },
        },
      },
      NOW,
    ).models;
    expect(models).not.toHaveProperty('acme-v3');
    expect(models).toEqual({});
  });

  it('omits lossy and generic normalized keys', () => {
    const models = trimModelsDevCatalog(
      {
        anthropic: {
          models: {
            numeric: chat('claude-sonnet-4:thinking:32768', {
              context: 200000,
            }),
            tagged: chat('claude-sonnet-4@default', { context: 200000 }),
            generic: chat('anthropic/auto', { context: 200000 }),
          },
        },
      },
      NOW,
    ).models;
    expect(models).not.toHaveProperty('32768');
    expect(models).not.toHaveProperty('claude-sonnet-4@default');
    expect(models).not.toHaveProperty('auto');
  });

  it('keys a version under its dotted as well as its dashed spelling', () => {
    // #13209: alibaba publishes the dashed spelling only, so the dotted one
    // the vendor and every proxy in front of it also accept missed the
    // catalog and fell through to the `/^qwen/` family rows.
    //
    // 日本語
    // #13209。alibaba が公開するのはハイフン表記だけなので、
    // ベンダーと手前のプロキシが受け付けるドット表記ではカタログに一致せず、
    // `/^qwen/` の系列の表にフォールバックしました。
    const models = trimModelsDevCatalog(
      {
        alibaba: {
          models: {
            'qwen2-5-72b-instruct': chat('qwen2-5-72b-instruct', {
              context: 131072,
              output: 8192,
            }),
            'qwen2-5-vl-72b-instruct': chat(
              'qwen2-5-vl-72b-instruct',
              { context: 131072, output: 8192 },
              ['text', 'image'],
            ),
          },
        },
      },
      NOW,
    ).models;
    expect(models['qwen2.5-72b-instruct']).toEqual(
      models['qwen2-5-72b-instruct'],
    );
    expect(models['qwen2.5-72b-instruct']).toEqual({
      context: 131072,
      output: 8192,
      modalities: {},
    });
    expect(models['qwen2.5-vl-72b-instruct']).toEqual({
      context: 131072,
      output: 8192,
      modalities: { image: true },
    });
  });

  it('keys a dashed spelling next to the dotted one it committed', () => {
    // zai publishes `glm-5.3-flash`; the reverse direction has to work too
    // or a proxy exposing the dashed spelling misses the same entry.
    //
    // 日本語
    // zai は `glm-5.3-flash` を掲載します。逆方向への変換にも対応しなければ、
    // ハイフン表記を公開するプロキシが同じ項目を見つけられません。
    const models = trimModelsDevCatalog(
      {
        zai: {
          models: {
            'glm-5.3-flash': chat('glm-5.3-flash', {
              context: 1000000,
              output: 131072,
            }),
          },
        },
      },
      NOW,
    ).models;
    expect(models['glm-5-3-flash']).toEqual(models['glm-5.3-flash']);
  });

  it.each(['glm-4.5v', 'glm-4-5v'])(
    'projects both spellings of the vision model %s',
    (id) => {
      const entry = {
        context: 64_000,
        output: 16_384,
        modalities: { image: true, video: true },
      };
      const models = trimModelsDevCatalog(
        {
          zai: {
            models: {
              [id]: chat(id, { context: 64_000, output: 16_384 }, [
                'text',
                'image',
                'video',
              ]),
            },
          },
        },
        NOW,
      ).models;
      expect(models['glm-4.5v']).toEqual(entry);
      expect(models['glm-4-5v']).toEqual(entry);
    },
  );

  it('never aliases over a key the projection committed itself', () => {
    // Both spellings are real keys with different endpoint limits here, so
    // each keeps its own numbers instead of one aliasing over the other.
    //
    // 日本語
    // この例では両方の表記が実在するキーで、エンドポイントの上限が異なります。
    // 片方の別名がもう片方を上書きせず、それぞれ自分の値を維持します。
    const models = trimModelsDevCatalog(
      {
        zai: {
          models: {
            'glm-5.3-flash': chat('glm-5.3-flash', {
              context: 1000000,
              output: 131072,
            }),
          },
        },
        volcengine: {
          models: {
            'glm-5-3-flash-260828': chat('glm-5-3-flash-260828', {
              context: 200000,
              output: 16384,
            }),
          },
        },
      },
      NOW,
    ).models;
    expect(models['glm-5.3-flash']).toEqual({
      context: 1000000,
      output: 131072,
      modalities: {},
    });
    expect(models['glm-5-3-flash']).toEqual({
      context: 200000,
      output: 16384,
      modalities: {},
    });
  });

  it('never aliases onto a key the projection vetoed for disagreement', () => {
    // zai and alibaba disagree on glm-5.2's output limit, so the veto above
    // drops its limits and, the model being text-only, drops the key outright.
    // The key stays reserved all the same: volcengine's dated twin normalizes
    // to `glm-5-2` and respells onto `glm-5.2`, and writing there would assert
    // the very numbers the disagreement rule refused to state.
    //
    // 日本語
    // zai と alibaba は glm-5.2 の出力上限で食い違うため、
    // 上の判定で上限を除外します。テキスト専用のモデルなので、キー自体も除外します。
    // ただし、そのキーは予約済みのままです。volcengine の日付付きの別表記は
    // `glm-5-2` に正規化され、別名の変換で `glm-5.2` になります。そこに書き込むと、
    // 不一致の規則で採用しなかった値を設定することになります。
    const models = trimModelsDevCatalog(
      {
        zai: {
          models: {
            'glm-5.2': chat('glm-5.2', { context: 1000000, output: 131072 }),
          },
        },
        alibaba: {
          models: {
            'glm-5.2': chat('glm-5.2', { context: 1000000, output: 128000 }),
          },
        },
        volcengine: {
          models: {
            'glm-5-2-260617': chat('glm-5-2-260617', {
              context: 1000000,
              output: 131072,
            }),
          },
        },
      },
      NOW,
    ).models;
    expect(models['glm-5-2']).toEqual({
      context: 1000000,
      output: 131072,
      modalities: {},
    });
    expect(models).not.toHaveProperty('glm-5.2');
  });

  it('drops an alias two spellings claim with different numbers', () => {
    // versionSpellingAlias() is not injective once an id carries two version
    // boundaries: both of these respell onto `1.1-x1.1`. Committing either
    // would let provider iteration order choose the context window a user
    // gets, so the alias goes unwritten and each source keeps its own numbers.
    //
    // 日本語
    // ID にバージョンの区切りが2つあると、versionSpellingAlias() は一対一に対応しません。
    // これら2件はどちらも `1.1-x1.1` に変換されます。
    // どちらかを登録すると、プロバイダーの走査順がユーザーに返すコンテキストウィンドウを
    // 決めてしまいます。別名は登録せず、各項目は元の値を保持します。
    const models = trimModelsDevCatalog(
      {
        zai: {
          models: {
            '1.1-x1-1': chat('1.1-x1-1', { context: 111000, output: 1000 }),
          },
        },
        alibaba: {
          models: {
            '1-1-x1.1': chat('1-1-x1.1', { context: 222000, output: 2000 }),
          },
        },
      },
      NOW,
    ).models;
    expect(models).not.toHaveProperty('1.1-x1.1');
    expect(models['1.1-x1-1']).toEqual({
      context: 111000,
      output: 1000,
      modalities: {},
    });
    expect(models['1-1-x1.1']).toEqual({
      context: 222000,
      output: 2000,
      modalities: {},
    });
  });

  it('keeps an alias two spellings claim with the same facts from different providers', () => {
    // The twins agree on limits and on the modality set, but that set arrives
    // from different providers in a different order: `1.1-x1-1` gets pdf from
    // zai then image from alibaba, `1-1-x1.1` gets image from alibaba then pdf
    // from volcengine. Merging in provider order would let sameEntry read the
    // two as a disagreement and drop the alias — the #13209 regex fallback this
    // pass exists to remove, with nothing actually disagreeing.
    //
    // 日本語
    // 同じモデルの両表記で上限とモダリティーの集合は一致しますが、
    // 値を提供するプロバイダーと順序が異なります。`1.1-x1-1` では zai の pdf の後に
    // alibaba の image が届き、`1-1-x1.1` では alibaba の image の後に
    // volcengine の pdf が届きます。プロバイダー順に統合すると sameEntry が
    // 両者を不一致と見なし、別名を落とします。その結果、どの値も食い違っていないのに、
    // この処理が解消するはずの #13209 の正規表現へのフォールバックが発生します。
    const models = trimModelsDevCatalog(
      {
        zai: {
          models: {
            '1.1-x1-1': chat('1.1-x1-1', { context: 111000, output: 1000 }, [
              'text',
              'pdf',
            ]),
          },
        },
        alibaba: {
          models: {
            '1.1-x1-1': chat('1.1-x1-1', { context: 111000, output: 1000 }, [
              'text',
              'image',
            ]),
            '1-1-x1.1': chat('1-1-x1.1', { context: 111000, output: 1000 }, [
              'text',
              'image',
            ]),
          },
        },
        volcengine: {
          models: {
            '1-1-x1.1': chat('1-1-x1.1', { context: 111000, output: 1000 }, [
              'text',
              'pdf',
            ]),
          },
        },
      },
      NOW,
    ).models;
    expect(models['1.1-x1.1']).toEqual({
      context: 111000,
      output: 1000,
      modalities: { image: true, pdf: true },
    });
  });

  it('aliases a limit-less entry, whose whole content is the modality union', () => {
    // The disagreement veto above drops the limits but keeps the union, so the
    // entry reaching the alias pass can carry `modalities` and nothing else.
    // That shape is live in the shipped snapshot — `qwen3.7-plus` and its twin
    // `qwen3-7-plus` are both `{image,video}`-only — and skipping it would drop
    // the twin from the next regeneration, leaving it with no catalog entry to
    // supply modalities. The twin's limits come from the `/^qwen/` regex rows
    // either way, since the entry the alias writes is the limit-less one pinned
    // here — this removes the modality half of the loss #13209 exists to remove.
    //
    // 日本語
    // 上の不一致の判定は上限を除外してもモダリティーの和集合を保持します。
    // そのため別名処理に届く項目に `modalities` しかない場合があります。
    // 同梱スナップショットにもこの形があり、`qwen3.7-plus` とその別表記の
    // `qwen3-7-plus` はどちらも `{image,video}` だけです。処理を省けば次の再生成で
    // 別表記が落ち、そのモダリティーを提供するカタログ項目がなくなります。
    // 別名処理が書き込むのはここで確認する上限なしの項目なので、どちらの場合も
    // 別表記の上限は `/^qwen/` の正規表現の表から得ます。
    // ここでは、#13209 が解消する情報欠落のうち、モダリティー側の欠落を防ぎます。
    const models = trimModelsDevCatalog(
      {
        alibaba: {
          models: {
            'qwen3.7-plus': chat(
              'qwen3.7-plus',
              { context: 1000000, output: 65536 },
              ['text', 'image'],
            ),
          },
        },
        zai: {
          models: {
            'qwen3.7-plus': chat(
              'qwen3.7-plus',
              { context: 1000000, output: 131072 },
              ['text', 'video'],
            ),
          },
        },
      },
      NOW,
    ).models;
    const unionOnly = { modalities: { image: true, video: true } };
    expect(models['qwen3.7-plus']).toEqual(unionOnly);
    expect(models['qwen3-7-plus']).toEqual(unionOnly);
  });

  it('adds no alias for a spelling normalize() already folds', () => {
    // Claude's dotted minor is rewritten to dashes by normalize(), so the
    // dotted key is unreachable by its own spelling and isModelCatalogKey
    // rejects it — committing it would resurrect the dead-key class the
    // fixed-point filter exists for.
    //
    // 日本語
    // normalize() は Claude のドット付きマイナーバージョンをハイフンに変えるため、
    // ドット付きのキーには自身の表記から到達できず、isModelCatalogKey が除外します。
    // 登録すると、正規化後も変わらない値だけを通すフィルターが
    // 防いでいる到達不能なキーを復活させます。
    const models = trimModelsDevCatalog(
      {
        anthropic: {
          models: {
            'claude-opus-4.8': chat('claude-opus-4.8', {
              context: 1000000,
              output: 128000,
            }),
          },
        },
      },
      NOW,
    ).models;
    expect(Object.keys(models)).toEqual(['claude-opus-4-8']);
  });

  it('does not respell a size suffix into a minor version', () => {
    const models = trimModelsDevCatalog(
      {
        google: {
          models: {
            'gemma-4-26b-a4b-it': chat('gemma-4-26b-a4b-it', {
              context: 131072,
            }),
          },
        },
      },
      NOW,
    ).models;
    expect(Object.keys(models)).toEqual(['gemma-4-26b-a4b-it']);
  });
});

describe('refreshModelCatalog', () => {
  let tempDir: string;
  let previousEnv: Record<string, string | undefined>;
  const fetchMock = vi.fn<typeof fetch>();

  function jsonResponse(
    body: unknown,
    headers: Record<string, string> = {},
  ): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json', ...headers },
    });
  }

  function readJson(filePath: string): {
    source: string;
    fetchedAt: string;
    projection: number;
    etag?: string;
    models: unknown;
  } {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  function writeJson(filePath: string, content: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(content));
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-'));
    previousEnv = Object.fromEntries(
      ENV_NAMES.map((name) => [name, process.env[name]]),
    );
    for (const name of ENV_NAMES) {
      delete process.env[name];
    }
    process.env['QWEN_HOME'] = path.join(tempDir, '.qwen');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    invalidateModelCatalog();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    for (const name of ENV_NAMES) {
      const value = previousEnv[name];
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    invalidateModelCatalog();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes the trimmed catalog to the cache', async () => {
    // Pin the clock just ahead of the bundled snapshot's committed stamp: the
    // fresh cache must win loadModelCatalog's `fetchedAt` compare no matter
    // what the runner's wall clock says about a file generated on another host.
    //
    // 日本語
    // 時計を同梱スナップショットの登録時刻の少し後に固定します。
    // 別のホストで生成したファイルに対し、実行環境の時計がどうであれ、
    // loadModelCatalog の `fetchedAt` の比較で新しいキャッシュを選ぶ必要があります。
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(bundled.fetchedAt) + 60_000);
    fetchMock.mockResolvedValue(jsonResponse(api, { etag: '"abc"' }));

    await refreshModelCatalog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(MODELS_DEV_URL);
    const cache = readJson(getModelCatalogCachePath());
    expect(cache.source).toBe(MODELS_DEV_URL);
    expect(cache.etag).toBe('"abc"');
    expect(cache.models).toEqual(trimmed);
    expect(lookupModelCatalog('qwen-x')).toEqual(trimmed['qwen-x']);
  });

  it('keeps the current context and output defaults until the next process', async () => {
    vi.setSystemTime(new Date(Date.parse(bundled.fetchedAt) + 60_000));
    const model = 'seed-oss-catalog-refresh-check';
    expect(lookupModelCatalog(model)).toBeUndefined();
    const contextBefore = tokenLimit(model);
    const outputBefore = defaultOutputCeiling(model);
    const updated = chat(model, { context: 131_072, output: 65_536 });
    fetchMock.mockResolvedValue(
      jsonResponse({
        ...api,
        volcengine: { models: { [model]: updated } },
      }),
    );

    await refreshModelCatalog();

    expect(readJson(getModelCatalogCachePath()).models).toHaveProperty(model, {
      context: 131_072,
      output: 65_536,
      modalities: {},
    });
    expect(tokenLimit(model)).toBe(contextBefore);
    expect(defaultOutputCeiling(model)).toBe(outputBefore);

    // A new process has no memoized catalog.
    //
    // 日本語
    // 新しいプロセスにはメモ化されたカタログがありません。
    invalidateModelCatalog();
    expect(tokenLimit(model)).toBe(131_072);
    expect(defaultOutputCeiling(model)).toBe(64_000);
  });

  it('refetches a cache whose stamp is ahead of the local clock', async () => {
    // A stamp written by a faster clock must not serve indefinitely: the age
    // is negative, which the freshness check treats as "refetch", and the
    // re-stamp uses the local clock so the skew heals on this fetch.
    //
    // 日本語
    // 進んだ時計で記録した時刻を無期限に有効にしてはいけません。経過時間は負になるため、
    // 鮮度の確認で再取得します。取得時刻の更新はローカルの時計を使うので、
    // この取得で時計のずれが解消されます。
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: new Date(Date.now() + 60_000).toISOString(),
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });
    fetchMock.mockResolvedValue(jsonResponse(api));

    await refreshModelCatalog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes a complete multi-megabyte upstream response', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        ...api,
        pad: {
          models: {
            big: {
              id: 'big',
              tool_call: false,
              note: 'x'.repeat(5 * 1024 * 1024),
            },
          },
        },
      }),
    );

    await refreshModelCatalog();

    expect(readJson(getModelCatalogCachePath()).models).toEqual(trimmed);
  });

  it('keeps the cache when a catalog body exceeds the download budget', async () => {
    const previous = {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 128_000 } },
    };
    writeJson(getModelCatalogCachePath(), previous);
    // Valid JSON that would project fine, but larger than the budget: the
    // refresh must refuse it before buffering unboundedly.
    //
    // 日本語
    // 正常に変換できる有効な JSON ですが、サイズの上限を超えています。
    // 更新処理では無制限にバッファーへ取り込む前に拒否します。
    const oversized = {
      ...api,
      pad: {
        models: {
          big: {
            id: 'big',
            tool_call: false,
            note: 'x'.repeat(17 * 1024 * 1024),
          },
        },
      },
    } as ModelsDevApi;
    fetchMock.mockResolvedValue(jsonResponse(oversized));

    await expect(refreshModelCatalog()).resolves.toBeUndefined();

    expect(readJson(getModelCatalogCachePath())).toEqual(previous);
  });

  it('rejects a payload missing an allowlisted provider and keeps the cache', async () => {
    const previous = {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 128_000 } },
    };
    writeJson(getModelCatalogCachePath(), previous);
    // A truncated download or a partial mirror: valid JSON that projects
    // fine, but every allowlisted provider except one is absent. The refresh
    // must treat it as fatal rather than shadow the bundled snapshot with a
    // partial catalog for a day.
    //
    // 日本語
    // 途中で切れたダウンロードか部分的なミラーです。変換できる有効な JSON ですが、
    // 許可リストのプロバイダーが1件しか含まれません。
    // 更新はこの入力を失敗として扱い、1日間、部分的なカタログで
    // 同梱スナップショットを覆ってはいけません。
    fetchMock.mockResolvedValue(
      jsonResponse({
        anthropic: api['anthropic'],
      }),
    );

    await expect(refreshModelCatalog()).resolves.toBeUndefined();

    expect(readJson(getModelCatalogCachePath())).toEqual(previous);
  });

  it('rejects a present-but-non-JSON content type', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(api), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );

    await expect(refreshModelCatalog()).resolves.toBeUndefined();

    expect(fs.existsSync(getModelCatalogCachePath())).toBe(false);
  });

  it('skips the network while the cache is fresh', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: new Date().toISOString(),
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });

    await refreshModelCatalog();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('re-fetches a fresh cache that came from a different URL', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: 'https://old-mirror/api.json',
      fetchedAt: new Date().toISOString(),
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      etag: '"old"',
      // Non-empty, so only the source mismatch can force the re-fetch.
      //
      // 日本語
      // 空ではないため、検証で再取得になる理由は取得元の不一致だけです。
      models: { 'kept-model': { context: 7 } },
    });
    fetchMock.mockResolvedValue(jsonResponse(api));

    await refreshModelCatalog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({});
    expect(readJson(getModelCatalogCachePath()).source).toBe(MODELS_DEV_URL);
  });

  it('revalidates a stale cache with its ETag and keeps the models on 304', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      etag: '"abc"',
      models: { 'kept-model': { context: 7 } },
    });
    fetchMock.mockResolvedValue(new Response(null, { status: 304 }));

    await refreshModelCatalog();

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      'If-None-Match': '"abc"',
    });
    const cache = readJson(getModelCatalogCachePath());
    expect(cache.models).toEqual({ 'kept-model': { context: 7 } });
    expect(cache.etag).toBe('"abc"');
    expect(Date.parse(cache.fetchedAt)).toBeGreaterThan(Date.parse(LONG_AGO));
  });

  it.each([
    undefined,
    0,
    MODEL_CATALOG_PROJECTION_VERSION - 1,
    MODEL_CATALOG_PROJECTION_VERSION + 1,
  ])(
    'does not revalidate a mismatched projection on 304 (%s)',
    async (projection) => {
      writeJson(getModelCatalogCachePath(), {
        source: MODELS_DEV_URL,
        fetchedAt: LONG_AGO,
        projection,
        etag: '"old"',
        models: { 'deepseek-v4-flash': { modalities: { image: true } } },
      });
      fetchMock.mockResolvedValue(new Response(null, { status: 304 }));

      await refreshModelCatalog();

      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({});
      expect(readJson(getModelCatalogCachePath()).fetchedAt).toBe(LONG_AGO);
      invalidateModelCatalog();
      expect(loadModelCatalog().fetchedAt).toBe(bundled.fetchedAt);
      expect(lookupModelCatalog('deepseek-v4-flash')).toBeUndefined();
    },
  );

  it('reprojects an old cache without sending its ETag', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: new Date().toISOString(),
      projection: 0,
      etag: '"old"',
      models: { 'deepseek-v4-flash': { modalities: { image: true } } },
    });
    fetchMock.mockResolvedValue(jsonResponse(api));

    await refreshModelCatalog();

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({});
    expect(readJson(getModelCatalogCachePath())).toMatchObject({
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: trimmed,
    });
  });

  it('leaves the cache untouched when the fetch fails', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });
    fetchMock.mockRejectedValue(new Error('offline'));

    await expect(refreshModelCatalog()).resolves.toBeUndefined();

    expect(readJson(getModelCatalogCachePath()).fetchedAt).toBe(LONG_AGO);
  });

  it('leaves the cache untouched on an HTTP error', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: {},
    });
    fetchMock.mockResolvedValue(new Response('nope', { status: 500 }));

    await refreshModelCatalog();

    expect(readJson(getModelCatalogCachePath()).fetchedAt).toBe(LONG_AGO);
  });

  it('leaves the cache in force when a 200 response projects to nothing', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });
    // Valid JSON with no allowlisted provider, e.g. a gateway error envelope.
    //
    // 日本語
    // 許可リストのプロバイダーが1件もない有効な JSON です。ゲートウェイのエラー応答が一例です。
    fetchMock.mockResolvedValue(jsonResponse({ message: 'rate limited' }));

    await expect(refreshModelCatalog()).resolves.toBeUndefined();

    const cache = readJson(getModelCatalogCachePath());
    expect(cache.fetchedAt).toBe(LONG_AGO);
    expect(cache.models).toEqual({ 'kept-model': { context: 7 } });
    // The stale cache stays on disk but is older than the bundle, so the
    // bundled snapshot is what answers.
    //
    // 日本語
    // 古いキャッシュはディスクに残りますが同梱ファイルより古いので、
    // 同梱スナップショットの値を返します。
    expect(lookupModelCatalog('claude-fable-5')).toEqual(
      bundled.models['claude-fable-5'],
    );
  });

  it('rejects an incomplete 200 response with one valid model', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });
    fetchMock.mockResolvedValue(
      jsonResponse({
        openai: {
          models: {
            'gpt-x': chat('gpt-x', { context: 128000 }, ['text', 'image']),
          },
        },
      }),
    );

    await refreshModelCatalog();

    expect(readJson(getModelCatalogCachePath())).toMatchObject({
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });
  });

  it('rejects a complete provider shape that projects to nothing', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });
    fetchMock.mockResolvedValue(jsonResponse(providerStubs));

    await refreshModelCatalog();

    expect(readJson(getModelCatalogCachePath())).toMatchObject({
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      models: { 'kept-model': { context: 7 } },
    });
  });

  it('does not reuse an empty cache: fetches without the ETag and heals', async () => {
    writeJson(getModelCatalogCachePath(), {
      source: MODELS_DEV_URL,
      fetchedAt: LONG_AGO,
      projection: MODEL_CATALOG_PROJECTION_VERSION,
      etag: '"poisoned"',
      models: {},
    });
    fetchMock.mockResolvedValue(jsonResponse(api, { etag: '"new"' }));

    await refreshModelCatalog();

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({});
    const cache = readJson(getModelCatalogCachePath());
    expect(cache.models).toEqual(trimmed);
    expect(cache.etag).toBe('"new"');
  });

  it('does nothing when the refresh or the whole catalog is switched off', async () => {
    process.env['QWEN_CODE_MODELS_DEV_REFRESH'] = 'off';
    await refreshModelCatalog();
    delete process.env['QWEN_CODE_MODELS_DEV_REFRESH'];
    process.env['QWEN_CODE_MODELS_DEV'] = 'off';
    await refreshModelCatalog();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches from QWEN_CODE_MODELS_DEV_URL when set', async () => {
    process.env['QWEN_CODE_MODELS_DEV_URL'] = 'https://mirror.example/api.json';
    fetchMock.mockResolvedValue(jsonResponse(api));

    await refreshModelCatalog();

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://mirror.example/api.json',
    );
    expect(readJson(getModelCatalogCachePath()).source).toBe(
      'https://mirror.example/api.json',
    );
  });

  it('shares one in-flight fetch between concurrent callers', async () => {
    fetchMock.mockResolvedValue(jsonResponse(api));

    await Promise.all([refreshModelCatalog(), refreshModelCatalog()]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
