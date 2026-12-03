/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ConfigService 契約（config-service.ts）の既定実装 EnvConfigService を提供する。
// プロセス環境変数 `<BRAND_FIXED_ENV_PREFIX>CONFIG_<UPPER_SNAKE_CASE>`（既定ブランドでは QWEN_CONFIG_...）を
// 都度読み、未設定の既知機能ゲートには「有効」の JSON を既定値として返す。
// config-service/index.ts の prepareConfigService() が、他の実装が注入されていない場合に
// `new EnvConfigService()` としてフォールバック生成する。テストでは environment を差し替えて使う。

import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

import type {
  ConfigKey,
  ConfigErrorListener,
  ConfigService,
  ConfigValue,
  ConfigValueListener,
  ConfigValueUnsubscribe,
} from './config-service.js';

// 【補足】コンストラクタ引数。environment を渡すと process.env の代わりにそのオブジェクトを読む（主にテスト用）。
export interface EnvConfigServiceOptions {
  readonly environment?: NodeJS.ProcessEnv;
}

// 【補足】「有効」を表す共通ペイロード '{"enabled":true}'。features/gateParseUtils.ts の
// parseEnabledGateValue() が JSON 文字列として解析できる形式。
const ENABLED_FEATURE = JSON.stringify({ enabled: true });

/** Local feature defaults; keep payloads in the format each consumer parses. （ローカルの機能既定値。各利用側がパースする形式のペイロードを保つこと） */
// 【補足】キーは機能ゲート名（features/*.ts が subscribe/get するキー）、値は JSON 文字列。
// Object.freeze で実行時にも変更不可にし、Readonly<Record<...>> で型の上でも読み取り専用にしている。
// ここに無いキー（閾値や組織リスト等）は undefined を返し、利用側の既定値に任せる。
const DEFAULT_FEATURE_VALUES: Readonly<Record<ConfigKey, string>> =
  Object.freeze({
    async_user_interaction: ENABLED_FEATURE,
    auto_memory: JSON.stringify({ project_enabled: true, user_enabled: true }),
    auto_memory_policy: JSON.stringify({
      enabled: true,
      extraction_every_n_turns: 1,
    }),
    auto_dream: ENABLED_FEATURE,
    auto_compact_model_threshold_caps: JSON.stringify({
      enabled: true,
      model_threshold_caps: {},
    }),
    code_mode: JSON.stringify({ enabled: true, defaultMode: 'on' }),
    codebase_backflow: JSON.stringify({ enabled: true, allowed_org_ids: [] }),
    context_window_selection: ENABLED_FEATURE,
    legacy_infer_domain_failover: ENABLED_FEATURE,
    model_request_zstd: ENABLED_FEATURE,
    model_stream_diagnostics: ENABLED_FEATURE,
    powershell_tool: ENABLED_FEATURE,
    prompt_suggestion: JSON.stringify({
      enabled: true,
      unifiedRulesEnabled: true,
      forkEnabled: true,
    }),
    read_partial: ENABLED_FEATURE,
    echo: ENABLED_FEATURE,
  });

/**
 * Default, dependency-free {@link ConfigService} backed by process.env.
 *
 * Installed as the fallback when no other source is provided (see
 * initializeConfigService()), e.g. in non-commercial builds and tests.
 * Keys map to the branded `CONFIG_<UPPER_SNAKE_CASE>` namespace. Values are read
 * live as raw strings on each getValue() call — consumers own parsing/validation.
 * Known feature gates default to enabled JSON payloads when their environment
 * variable is absent. Explicit values, including empty strings, take priority.
 * Other configuration keys remain absent so consumers keep their own defaults.
 *
 * Environment variables are treated as static: nothing observes process.env at
 * runtime, so onValueChange() listeners are registered and tracked (for correct
 * unsubscribe/stop bookkeeping) but are never invoked. Features still receive
 * their initial value because they read through getValue() first, per the
 * ConfigService contract. onError() is a no-op for the same reason —
 * reading an in-memory env object cannot fail asynchronously.
 *
 * 日本語
 * process.env を元にした、依存のない既定の {@link ConfigService} 実装。
 *
 * 他のソースが与えられないときのフォールバックとして導入される（initializeConfigService() 参照）。
 * 例: 非商用ビルドやテスト。キーはブランド付きの `CONFIG_<UPPER_SNAKE_CASE>` 名前空間に対応付けられる。
 * 値は getValue() の呼び出しごとに生の文字列としてその場で読まれ、パース・検証は利用側が行う。
 * 既知の機能ゲートは、対応する環境変数が無ければ「有効」の JSON ペイロードを既定値とする。
 * 明示的に設定された値（空文字列を含む）が優先される。
 * それ以外の設定キーは未設定のまま（undefined）とし、利用側が独自の既定値を使えるようにする。
 *
 * 環境変数は静的なものとして扱う。実行中に process.env を監視する仕組みは無いので、
 * onValueChange() のリスナーは登録・管理はされる（解除や stop の整合性のため）が、決して呼ばれない。
 * それでも各機能は ConfigService の契約どおり最初に getValue() で読むため、初期値は受け取れる。
 * 同じ理由で onError() は何もしない。メモリ上の env オブジェクトの読み取りが非同期に失敗することはない。
 */
export class EnvConfigService implements ConfigService {
  private readonly environment: NodeJS.ProcessEnv;
  // 【補足】キーごとのリスナー集合。通知はしないが、解除関数や stop() の後片付けを正しく行うために保持する。
  private readonly listeners = new Map<ConfigKey, Set<ConfigValueListener>>();

  constructor(options: EnvConfigServiceOptions = {}) {
    this.environment = options.environment ?? process.env;
  }

  // 【補足】1. 環境変数に値があればそれを返す（空文字列も「明示設定」として優先）。
  // 2. 無ければ DEFAULT_FEATURE_VALUES に自前のプロパティとして存在するか確認して既定値を返す。
  //    Object.hasOwn を使うのは、'toString' 等プロトタイプ由来のキー名で誤ヒットしないため。
  // `as T` は型アサーション（キャスト）で、実行時の変換・検証は行わない。
  getValue<T = ConfigValue>(key: ConfigKey): T | undefined {
    const value = this.environment[toEnvKey(key)];
    if (value !== undefined) return value as T;
    return Object.hasOwn(DEFAULT_FEATURE_VALUES, key)
      ? (DEFAULT_FEATURE_VALUES[key] as T)
      : undefined;
  }

  onError(_listener: ConfigErrorListener): ConfigValueUnsubscribe {
    return () => {};
  }

  onValueChange(
    key: ConfigKey,
    listener: ConfigValueListener,
  ): ConfigValueUnsubscribe {
    const existingListeners = this.listeners.get(key);
    const keyListeners = existingListeners ?? new Set<ConfigValueListener>();

    if (existingListeners === undefined) {
      this.listeners.set(key, keyListeners);
    }

    keyListeners.add(listener);

    // 【補足】解除関数（クロージャ）。何度呼んでも安全（冪等）。集合が空になり、かつ Map 上の集合が
    // 同一インスタンスのとき（stop() 後に作り直された別集合を消さないため）だけ Map からキーを削除する。
    return () => {
      keyListeners.delete(listener);
      if (keyListeners.size === 0 && this.listeners.get(key) === keyListeners) {
        this.listeners.delete(key);
      }
    };
  }

  start(): Promise<void> {
    return Promise.resolve();
  }

  stop(): Promise<void> {
    for (const listeners of this.listeners.values()) {
      listeners.clear();
    }
    this.listeners.clear();
    return Promise.resolve();
  }
}

// 【補足】設定キーを環境変数名へ変換する。
// 1. camelCase の境界にアンダースコアを入れる（例: autoMemory → auto_Memory）
// 2. 英数字以外の連続をアンダースコア 1 つに置換（例: auto-memory → auto_memory）
// 3. 大文字化して接頭辞を付ける。例: 'auto_memory' → 'QWEN_CONFIG_AUTO_MEMORY'（既定ブランドの場合）
function toEnvKey(key: ConfigKey): string {
  const upperSnakeKey = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toUpperCase();
  return `${BRAND_FIXED_ENV_PREFIX}CONFIG_${upperSnakeKey}`;
}
