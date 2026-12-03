/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SettingsFileSource,
  SettingsService,
} from '@qwen-code/resource';

import stripJsonComments from 'strip-json-comments';
import { Storage } from '../../config/storage.js';
import { runLogger } from '../../utils/runLogger.js';
import type { ModelConfig, ReasoningEffortLevel } from '../model/model.js';
import { mergeModelConfig } from '../model/modelConfig.js';
import { QODER_PROVIDER_ID } from '../modelProvider.js';

// 【補足】このファイルの役割: モデルごとの利用者設定（思考レベル・コンテキスト長・最大出力トークン・temperature 等）を
// settings.json の `model.preferences["<providerId>/<modelKey>"]` に読み書きするストア。
// - 利用者: customModelProvider.ts（getModelConfig / setModelConfig）、Qoder 公式プロバイダー、
//   customModelProviderConfigCommon.ts の persistModelPreference()（静的 persist）。
// - 起動時（start）に settings を一度だけメモリに読み込み（hydration）、以降の load はメモリから返す。
// - save はまずメモリを更新し、persist=true のときだけディスクにも書く。ディスク形式（reasoning ブロック等）と
//   コア側の ModelConfig 型は形が異なるので、このファイル内で相互変換する。
// 例（settings.json）:
//   "model": { "preferences": { "my-openai/gpt-4o": { "maxTokens": 8192, "reasoning": { "effort": "high" } } } }

/** store 绑定的 settings 层级：user 全局档，或 project+local 两档合并。 */
// （上の中国語コメントの訳）ストアが束縛される settings の層: user（全体設定）か、project + local の 2 層をマージしたもの。
export type ModelConfigStoreScope = 'user' | 'project';

export interface CreateModelConfigStoreOptions {
  /** 归属 provider：hydration 时按 key 前缀过滤，只保留本 provider 的偏好。 */
  // （上の中国語コメントの訳）所属 provider。hydration 時に key の接頭辞で絞り込み、この provider の設定だけを残す。
  readonly providerId: string;
  readonly settingsService: SettingsService;
  readonly scope: ModelConfigStoreScope;
  /** scope === 'project' 时必填：决定读哪个工作区目录下的 settings。 */
  // （上の中国語コメントの訳）scope === 'project' のとき必須。どのワークスペースディレクトリの settings を読むかを決める。
  readonly cwd?: string;
}

/** 磁盘 reasoning 块与档位的最小映射：generation-config 旧栈依赖的内联版，只服务本文件。 */
// （上の中国語コメントの訳）ディスク上の reasoning ブロックと段階（effort）の最小限の対応付け。旧スタックの generation-config が
// 依存していたものをインライン化した版で、このファイル専用。
// 【補足】thinking は Anthropic の拡張思考設定に相当: adaptive=モデル任せ、disabled=オフ、enabled=予算トークン数を指定。
type NormalizedReasoning = {
  enabled?: boolean;
  effort?: ReasoningEffortLevel;
  preserve?: boolean;
  thinking?:
    | { type: 'adaptive' | 'disabled' }
    | { type: 'enabled'; budgetTokens: number };
};

const EFFORT_LEVELS: ReadonlySet<string> = new Set([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

// 【補足】文字列を思考レベルに正規化する。大文字小文字・前後空白を無視し、'disabled' / 'off' は 'none' とみなす。
function parseEffortLevel(value: unknown): ReasoningEffortLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase().trim();
  if (normalized === 'disabled' || normalized === 'off') return 'none';
  return EFFORT_LEVELS.has(normalized)
    ? (normalized as ReasoningEffortLevel)
    : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

// 【補足】ディスク上の自由形式な reasoning ブロックを NormalizedReasoning に正規化する。
// 優先順位:
//   1. 有効な thinking オブジェクトがあればそれを採用
//   2. 無ければ enabled=false または effort='none' → 思考オフ、budgetTokens があれば enabled+予算、enabled=true → オン
//   3. effort（'none' 以外）と preserve はそのまま残す
// 何も残らなければ undefined を返す。
function normalizeReasoning(raw: unknown): NormalizedReasoning | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return undefined;
  const record = raw as Record<string, unknown>;
  const result: NormalizedReasoning = {};
  const effort = parseEffortLevel(record['effort']);
  const rawEnabled = record['enabled'];
  const enabled = typeof rawEnabled === 'boolean' ? rawEnabled : undefined;
  const budgetTokens = positiveInt(record['budgetTokens']);
  const rawPreserve = record['preserve'];
  const preserve = typeof rawPreserve === 'boolean' ? rawPreserve : undefined;

  const rawThinking = record['thinking'];
  if (
    typeof rawThinking === 'object' &&
    rawThinking !== null &&
    !Array.isArray(rawThinking)
  ) {
    const thinking = rawThinking as Record<string, unknown>;
    const type = thinking['type'];
    if (type === 'adaptive' || type === 'disabled') {
      result.thinking = { type };
    } else if (type === 'enabled') {
      const budget = positiveInt(thinking['budgetTokens']);
      if (budget !== undefined)
        result.thinking = { type: 'enabled', budgetTokens: budget };
    }
  }
  if (!result.thinking) {
    if (enabled === false || effort === 'none') result.enabled = false;
    else if (budgetTokens !== undefined)
      result.thinking = { type: 'enabled', budgetTokens };
    else if (enabled === true) result.enabled = true;
  }
  if (effort && effort !== 'none') result.effort = effort;
  if (preserve !== undefined) result.preserve = preserve;
  return Object.keys(result).length > 0 ? result : undefined;
}

/** 只取用户显式配置的档位；固定 budget 不参与推导。 */
// （上の中国語コメントの訳）利用者が明示的に設定した段階だけを取り出す。固定の予算トークン数からは段階を推定しない。
// 【補足】思考がオフで effort 未指定なら 'none' を返す。
function explicitEffortOf(
  block: NormalizedReasoning | undefined,
): ReasoningEffortLevel | undefined {
  if (!block) return undefined;
  const disabled =
    block.enabled === false || block.thinking?.type === 'disabled';
  if (disabled && block.effort === undefined) return 'none';
  return block.effort;
}

/** 把档位折进 reasoning 块：'none' 关闭思考，其他档位可重新打开被关闭的思考。 */
// （上の中国語コメントの訳）段階（effort）を reasoning ブロックに畳み込む。'none' なら思考をオフにし、それ以外の段階は
// オフになっていた思考を再びオンにできる。
// 【補足】例: { enabled: false } に effort='high' を適用 → { enabled: true, effort: 'high' }。
// { thinking: { type: 'enabled', budgetTokens: 1000 } } に effort='none' → { enabled: false }（thinking は削除）。
function foldReasoning(
  block: NormalizedReasoning | undefined,
  effort: ReasoningEffortLevel | undefined,
): NormalizedReasoning | undefined {
  const existing = block ?? {};
  const { effort: _dropped, ...rest } = existing;
  if (effort === 'none')
    return normalizeReasoning({ ...rest, thinking: undefined, enabled: false });
  const thinkingWasOff =
    existing.enabled === false ||
    existing.thinking?.type === 'disabled' ||
    (existing.enabled === undefined && existing.thinking === undefined);
  return normalizeReasoning({
    ...rest,
    ...(effort !== undefined ? { effort } : {}),
    ...(effort !== undefined && thinkingWasOff
      ? { thinking: undefined, enabled: true }
      : {}),
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// 【補足】マップ型（mapped type）で ModelConfig の各プロパティから readonly を外した型。
// `-readonly` は修飾子の除去を意味する。組み立て途中で代入・削除するために使う。
type MutableModelConfig = {
  -readonly [K in keyof ModelConfig]: ModelConfig[K];
};

/** reasoning 块 → ModelConfig.reasoning（档位、思考模式、跨轮保留）。 */
// （上の中国語コメントの訳）reasoning ブロックを ModelConfig.reasoning（段階・思考モード・ターンをまたいだ保持）に変換する。
function reasoningFieldsOf(
  block: NormalizedReasoning | undefined,
): Pick<ModelConfig, 'reasoning'> {
  const effort = explicitEffortOf(block);
  const reasoning = {
    ...(effort !== undefined ? { effort } : {}),
    ...(block?.thinking !== undefined ? { thinking: block.thinking } : {}),
    ...(block?.preserve !== undefined ? { preserve: block.preserve } : {}),
  };
  return Object.keys(reasoning).length > 0 ? { reasoning } : {};
}

/** reasoningFieldsOf 的逆映射，供内存态复用 foldReasoning 的档位折叠语义。 */
// （上の中国語コメントの訳）reasoningFieldsOf の逆変換。メモリ上の状態でも foldReasoning と同じ段階の畳み込み規則を使うためのもの。
function reasoningBlockOf(
  config: ModelConfig,
): NormalizedReasoning | undefined {
  const effort = config.reasoning?.effort;
  return normalizeReasoning({
    thinking: config.reasoning?.thinking,
    ...(effort === 'none' ? { enabled: false } : { effort }),
    preserve: config.reasoning?.preserve,
  });
}

/** 磁盘 model.preferences[key]（ModelPreferenceEntry）→ core ModelConfig。 */
// （上の中国語コメントの訳）ディスク上の model.preferences[key]（ModelPreferenceEntry）をコアの ModelConfig に変換する。
// 【補足】ディスク形式とコア形式の主な対応: maxTokens → context.maxOutputTokens、contextWindow → context.contextWindow、
// temperature/topP/topK/stop → sampling.*、reasoning → reasoning。型が合わない値は黙って無視する。
function modelConfigFromPreferenceEntry(entry: unknown): ModelConfig {
  const record = asRecord(entry);
  const config: MutableModelConfig = reasoningFieldsOf(
    normalizeReasoning(record['reasoning']),
  );
  const contextWindow = positiveInt(record['contextWindow']);
  const maxOutputTokens = positiveInt(record['maxTokens']);
  if (contextWindow !== undefined || maxOutputTokens !== undefined) {
    config.context = {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    };
  }
  const sampling: {
    -readonly [K in keyof NonNullable<ModelConfig['sampling']>]: NonNullable<
      ModelConfig['sampling']
    >[K];
  } = {};
  for (const key of ['temperature', 'topP', 'topK'] as const) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      sampling[key] = value;
    }
  }
  if (
    Array.isArray(record['stop']) &&
    record['stop'].every((value) => typeof value === 'string')
  ) {
    sampling['stop'] = [...record['stop']];
  }
  if (Object.keys(sampling).length > 0) config.sampling = sampling;
  return config;
}

/**
 * 每模型偏好（settings 的 model.preferences[key]）对一个 settings scope 的
 * 通用读写器，QoderModelProvider（user 档）与 CustomModelProvider（user /
 * project 档）共用。差异只有"哪份 settings 文件"，由装配点以 scope + cwd
 * 打上，store 自身不感知路径规则。生命周期由持有方驱动：start() 一次性灌
 * 内存此后 load 走内存，stop() 清表；写侧先合并内存再按 persist 落盘（mutate
 * 原子写，只覆盖 patch 显式字段，其余键原样保留）。入参是裸模型 key，store
 * 持有 providerId 自行折算成带前缀的偏好 key（前缀段即归属）。根未绑定或
 * 文件异常退化为空表并 warn，不向调用方抛错。
 *
 * 日本語（上の中国語コメントの訳）
 * モデルごとの設定（settings の model.preferences[key]）を、1 つの settings スコープに対して読み書きする汎用クラス。
 * QoderModelProvider（user 層）と CustomModelProvider（user / project 層）が共用する。違いは「どの settings ファイルか」
 * だけで、それは組み立て側が scope + cwd で指定し、ストア自身はパスの規則を知らない。ライフサイクルは保持側が駆動する:
 * start() で一度だけメモリに読み込み、以降の load はメモリから返し、stop() で表を消す。書き込みは先にメモリへマージし、
 * persist に応じてディスクに書く（mutate によるアトミックな書き込みで、patch で明示されたフィールドだけを上書きし、
 * 他のキーはそのまま残す）。引数は素のモデル key で、ストアは保持する providerId を使って接頭辞付きの設定 key に
 * 変換する（接頭辞部分が所属を表す）。ルートが未束縛、またはファイル異常のときは空の表に退化して警告を出し、
 * 呼び出し側には例外を投げない。
 */
export class ModelConfigStore {
  // 【補足】メモリ上の設定表。キーは "providerId/modelKey" 形式の設定 key。
  private readonly entries = new Map<string, ModelConfig>();
  private started = false;

  constructor(private readonly options: CreateModelConfigStoreOptions) {}

  /** 只落盘、不 hydration 内存表，供会话外的一次性偏好写入。 */
  // （上の中国語コメントの訳）ディスクに書くだけで、メモリ表への読み込みはしない。セッション外での一回限りの設定書き込み用。
  static persist(
    options: CreateModelConfigStoreOptions,
    key: string,
    patch: ModelConfig,
  ): boolean {
    const store = new ModelConfigStore(options);
    return store.persistEntry(store.preferenceKey(key), patch);
  }

  /** 幂等 hydration：把 scope 对应 settings 的 preferences 块整块灌进内存。 */
  // （上の中国語コメントの訳）冪等な hydration: scope に対応する settings の preferences ブロック全体をメモリに読み込む。
  start(): void {
    if (this.started) return;
    this.started = true;
    this.hydrate();
  }

  /** 清空内存表，回到未启动态；下次 start() 重新 hydration。 */
  // （上の中国語コメントの訳）メモリ表を空にして未起動状態に戻す。次の start() で再び読み込む。
  stop(): void {
    this.entries.clear();
    this.started = false;
  }

  /** 逐源容错；只收本 provider 归属的 key，project + local 按序灌入后写覆盖。 */
  // （上の中国語コメントの訳）ファイル（ソース）ごとに失敗を許容する。この provider に属する key だけを取り込み、
  // project → local の順に読み込んで後のものが上書きする。
  // 【補足】1 つのファイルが壊れていても、そのファイルだけ警告してスキップし、他のファイルの読み込みは続ける。
  private hydrate(): void {
    let sources: SettingsFileSource[];
    try {
      sources = this.readSources();
    } catch (error) {
      runLogger.warn(
        `[model-config-store] settings sources unavailable: ${error}`,
      );
      return;
    }
    for (const source of sources) {
      try {
        const text = source.read();
        if (!text) continue;
        const preferences = asRecord(
          asRecord(
            asRecord(
              JSON.parse(stripJsonComments(text.replace(/^\uFEFF/, ''))),
            )['model'],
          )['preferences'],
        );
        const owned = Object.entries(preferences)
          .map(([key, entry]) => ({
            key: this.ownedPreferenceKey(key),
            entry,
            legacy: !key.startsWith(`${this.options.providerId}/`),
          }))
          .filter(
            (item): item is { key: string; entry: unknown; legacy: boolean } =>
              item.key !== undefined,
          );
        // 旧版裸 key 先灌，新前缀 key 后灌：同一字段以新键为准。
        // （上の中国語コメントの訳）旧形式の接頭辞なし key を先に、新形式の接頭辞付き key を後に読み込む。同じフィールドは新しい key の値を優先する。
        owned.sort((left, right) =>
          left.legacy === right.legacy ? 0 : left.legacy ? -1 : 1,
        );
        for (const { key, entry } of owned) {
          this.entries.set(
            key,
            mergeModelConfig(
              this.entries.get(key),
              modelConfigFromPreferenceEntry(entry),
            ),
          );
        }
      } catch (error) {
        runLogger.warn(`[model-config-store] hydration failed: ${error}`);
      }
    }
  }

  /**
   * 磁盘偏好 key → 内存 key。新格式为 `providerId/<key>`；qoder 仍兼容早期
   * 无前缀的裸模型 key（`auto`），映射到 `qoder/auto`，避免升级后已保存的
   * 模型设置被静默丢弃。无前缀 key 只归 qoder，custom provider 的裸 key
   * 不会被误挂到官方模型上。
   *
   * 日本語（上の中国語コメントの訳）
   * ディスク上の設定 key をメモリ上の key に変換する。新形式は `providerId/<key>`。qoder は初期の接頭辞なしの
   * 素のモデル key（`auto`）にも引き続き対応し、`qoder/auto` に対応付ける。これはアップグレード後に保存済みの
   * モデル設定が黙って失われるのを防ぐため。接頭辞なしの key は qoder にだけ属するので、カスタムプロバイダーの
   * 素の key が公式モデルに誤って紐づくことはない。
   * 【補足】この provider に属さない key なら undefined を返す（呼び出し側で除外される）。
   */
  private ownedPreferenceKey(key: string): string | undefined {
    const prefix = `${this.options.providerId}/`;
    if (key.startsWith(prefix)) return key;
    if (this.options.providerId === QODER_PROVIDER_ID && !key.includes('/')) {
      return `${prefix}${key}`;
    }
    return undefined;
  }

  /** 裸模型 key → 磁盘/内存偏好 key。 */
  // （上の中国語コメントの訳）素のモデル key をディスク/メモリ上の設定 key に変換する（既に接頭辞付きならそのまま）。
  private preferenceKey(key: string): string {
    const prefix = `${this.options.providerId}/`;
    return key.startsWith(prefix) ? key : `${prefix}${key}`;
  }

  // 【補足】メモリから読むだけ。start() 前に呼ぶと常に undefined になる点に注意。
  load(key: string): ModelConfig | undefined {
    return this.entries.get(this.preferenceKey(key));
  }

  // 【補足】設定パッチを保存する。手順:
  //   1. 未読み込みなら先に hydration
  //   2. 既存設定と patch をマージ
  //   3. patch で明示的に undefined にされた項目（トップレベル・reasoning/context/sampling 内）を削除＝既定値に戻す
  //   4. effort が変わったら foldReasoning で思考オン/オフも連動させる
  //   5. メモリを更新し、persist=true ならディスクにも書く（戻り値は書き込み成否。persist 不要なら true）
  save(key: string, patch: ModelConfig, persist?: boolean): boolean {
    // 写入可能早于会话 start，先读磁盘，避免后续 hydration 覆盖会话变更。
    // （上の中国語コメントの訳）書き込みがセッションの start より先に来ることがあるので、先にディスクを読む。
    // そうしないと後の hydration がセッション中の変更を上書きしてしまう。
    this.start();
    const preferenceKey = this.preferenceKey(key);
    const existing = this.entries.get(preferenceKey) ?? {};
    const merged: MutableModelConfig = mergeModelConfig(existing, patch);
    // 与请求配置的 merge 不同：偏好 patch 显式 undefined 表示恢复默认。
    // （上の中国語コメントの訳）リクエスト設定のマージとは異なり、設定パッチで明示的に undefined を指定した場合は「既定値に戻す」を意味する。
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) delete merged[field as keyof ModelConfig];
    }
    for (const group of ['reasoning', 'context', 'sampling'] as const) {
      const fields = patch[group];
      if (!fields) continue;
      const value = { ...merged[group] } as Record<string, unknown>;
      for (const [field, next] of Object.entries(fields)) {
        if (next === undefined) delete value[field];
      }
      if (Object.keys(value).length === 0) delete merged[group];
      else Object.assign(merged, { [group]: value });
    }
    const effort = patch.reasoning?.effort;
    const reasoningBeforeFold = merged.reasoning;
    if (effort !== undefined) {
      // 与落盘同一套折叠：改档位会连带重开/关闭思考模式，内存态不与磁盘分叉。
      // （上の中国語コメントの訳）ディスク書き込みと同じ畳み込み規則を使う。段階を変えると思考モードのオン/オフも連動するので、
      // メモリ上の状態がディスクと食い違わないようにする。
      delete merged.reasoning;
      Object.assign(
        merged,
        reasoningFieldsOf(
          foldReasoning(
            reasoningBlockOf({ reasoning: reasoningBeforeFold }),
            effort,
          ),
        ),
      );
    }
    this.entries.set(preferenceKey, merged);
    return persist ? this.persistEntry(preferenceKey, patch) : true;
  }

  private persistEntry(key: string, patch: ModelConfig): boolean {
    try {
      return this.writePreferenceEntry(key, patch);
    } catch (error) {
      runLogger.warn(`[model-config-store] persist ${key} failed: ${error}`);
      return false;
    }
  }

  /** 仅将显式 patch 合并写入目标档，保留其他偏好与 sampling 参数。 */
  // （上の中国語コメントの訳）明示された patch だけを書き込み先の層にマージして書き込み、他の設定や sampling パラメーターは保持する。
  // 【補足】mutate のコールバック内で（ファイルの最新内容に対して）次を行う:
  //   1. patch で undefined のトップレベル項目に対応するディスク上のキーを削除（sampling/context はディスク側の個別キーに展開）
  //   2. reasoning は undefined 指定の項目を消し、thinking/preserve を反映し、effort を foldReasoning で畳み込む
  //   3. sampling / context の値を書き込み（maxOutputTokens はディスク上では maxTokens という名前）
  private writePreferenceEntry(key: string, patch: ModelConfig): boolean {
    const target = this.writeTarget();
    if (!target) {
      runLogger.warn(
        `[model-config-store] persist ${key} skipped: settings source unavailable`,
      );
      return false;
    }
    target.mutate((latest) => {
      const model = asRecord(latest['model']);
      const preferences = asRecord(model['preferences']);
      const entry = asRecord(preferences[key]);
      for (const [field, value] of Object.entries(patch)) {
        if (value !== undefined) continue;
        if (field === 'sampling') {
          for (const key of ['temperature', 'topP', 'topK', 'stop'])
            delete entry[key];
        } else if (field === 'context') {
          delete entry['contextWindow'];
          delete entry['maxTokens'];
        } else delete entry[field];
      }
      if (patch.reasoning) {
        const raw = { ...asRecord(entry['reasoning']) };
        for (const [field, value] of Object.entries(patch.reasoning)) {
          if (value !== undefined) continue;
          delete raw[field];
          if (field === 'effort' || field === 'thinking') {
            delete raw['enabled'];
            delete raw['budgetTokens'];
          }
        }
        const block = normalizeReasoning({
          ...raw,
          ...(patch.reasoning.thinking !== undefined
            ? { thinking: patch.reasoning.thinking, enabled: undefined }
            : {}),
          ...(patch.reasoning.preserve !== undefined
            ? { preserve: patch.reasoning.preserve }
            : {}),
        });
        entry['reasoning'] = foldReasoning(
          block,
          patch.reasoning.effort ?? explicitEffortOf(block),
        );
      }
      for (const [field, value] of Object.entries(patch.sampling ?? {})) {
        if (value === undefined) delete entry[field];
        else entry[field] = value;
      }
      for (const [field, value] of Object.entries(patch.context ?? {})) {
        const key = field === 'maxOutputTokens' ? 'maxTokens' : field;
        if (value === undefined) delete entry[key];
        else entry[key] = value;
      }
      preferences[key] = entry;
      model['preferences'] = preferences;
      latest['model'] = model;
      return true;
    });
    return true;
  }

  /** project 档两份源；workspace-home 目录下无项目上下文返回 undefined。 */
  // （上の中国語コメントの訳）project 層の 2 つのソース。ワークスペースがホームディレクトリの場合はプロジェクトの文脈が無いので undefined を返す。
  private projectSources():
    | {
        all: [SettingsFileSource, SettingsFileSource];
        write: SettingsFileSource;
      }
    | undefined {
    const storage = new Storage(this.options.cwd ?? process.cwd());
    if (storage.isWorkspaceHomeDir()) return undefined;
    const { project, local } =
      this.options.settingsService.getProjectSettingsSources(
        storage.getWorkspaceSettingsPath(),
        storage.getWorkspaceLocalSettingsPath(),
      );
    return { all: [project, local], write: project };
  }

  /** 读源列表：project 档返回 project + local 两份（local 后写覆盖）。 */
  // （上の中国語コメントの訳）読み込み元の一覧。project 層なら project と local の 2 つを返す（local が後から上書き）。
  private readSources(): SettingsFileSource[] {
    if (this.options.scope === 'user') {
      const source = this.userSource();
      return source ? [source] : [];
    }
    return this.projectSources()?.all ?? [];
  }

  /** 写档：user 写 user 档；project 写 project 档（local 留给个人手工覆盖）。 */
  // （上の中国語コメントの訳）書き込み先の層: user なら user 層、project なら project 層に書く（local は個人の手動上書き用に残す）。
  private writeTarget(): SettingsFileSource | undefined {
    if (this.options.scope === 'user') return this.userSource();
    return this.projectSources()?.write;
  }

  /** 不钉根的 user 源读面；根未绑定时返回 undefined。 */
  // （上の中国語コメントの訳）ルートを確定（pin）させずに user ソースを覗き見る読み取り口。ルートが未束縛なら undefined を返す。
  private userSource(): SettingsFileSource | undefined {
    return this.options.settingsService.peekUserSettingsSource(
      Storage.getGlobalSettingsPath(),
    );
  }
}
