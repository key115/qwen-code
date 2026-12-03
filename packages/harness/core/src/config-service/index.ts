/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: プロセス全体で 1 つの ConfigService（設定サービス）をモジュールレベル変数で保持し、
// 導入（installConfigService）・初期化（initializeConfigService）・リクエスト前の準備待ち
// （ensureConfigReadyForRequest）・値の読み取り/購読（getConfigValue / subscribeConfigValue）・停止
// （stopConfigService）の窓口を提供する。Java でいう static なシングルトン管理クラスに相当する。
// 主な呼び出し元: packages/harness/cli/src/framework/*AppFramework.ts（install + initialize）、
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts（ターン送信前に ensureConfigReadyForRequest）、
// features/*.ts と core/src/tools/web-fetch.ts など（getConfigValue / subscribeConfigValue）。
import type {
  ConfigKey,
  ConfigService,
  ConfigReadiness,
  ConfigValue,
  ConfigValueListener,
  ConfigValueUnsubscribe,
} from './config-service.js';
import { EnvConfigService } from './env-config-service.js';
import { registerBuiltInFeatures } from './features/index.js';
import { runLogger } from '../utils/runLogger.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';

// 【補足】モジュールスコープの状態（ESM ではモジュールは 1 度だけ評価されるので事実上のシングルトン）。
// - configService: 導入済みのソース（未導入なら undefined）
// - builtInFeaturesRegistered: 組み込み機能ゲートの購読登録を済ませたか（二重登録防止）
// - startInFlight: 実行中の start() の Promise。同時に複数回呼ばれても start() を 1 回に束ねるため
let configService: ConfigService | undefined;
let builtInFeaturesRegistered = false;
let startInFlight: Promise<void> | undefined;

// 【補足】製品層（CLI の AppFramework）が作った ConfigService を注入する。
// 同じインスタンスの再導入は無視し、別インスタンスで上書きしようとしたら例外（設定ソースの取り違え防止）。
// 既に prepareConfigService() で EnvConfigService が自動生成された後に呼んでも例外になる点に注意。
export function installConfigService(
  nextConfigService: ConfigService,
): void {
  if (configService === nextConfigService) return;
  if (configService !== undefined) {
    throw new Error('Config source has already been installed or created');
  }
  configService = nextConfigService;
}

// 【補足】ソースが未導入なら EnvConfigService を生成し（`??=` は「左辺が null/undefined のときだけ代入」）、
// 初回だけ組み込み機能ゲートを登録（features/index.ts の registerBuiltInFeatures()）する。
// 機能ゲートは subscribeConfigValue() を呼ぶので、ソースが存在する状態で登録する必要がある。
function prepareConfigService(): ConfigService {
  configService ??= new EnvConfigService();

  if (!builtInFeaturesRegistered) {
    registerBuiltInFeatures();
    builtInFeaturesRegistered = true;
  }

  return configService;
}

// 【補足】ソースを準備して start() を呼ぶ。実行中の start() があればその Promise を共有し（重複起動防止）、
// 完了（成功・失敗どちらでも finally）したら startInFlight をクリアして、次回呼び出しで再度 start() できるようにする。
export function initializeConfigService(): Promise<void> {
  const source = prepareConfigService();
  startInFlight ??= source.start().finally(() => {
    startInFlight = undefined;
  });
  return startInFlight;
}

/** Called after authentication and before a turn reads feature policy. （認証後、ターンが機能ポリシーを読む前に呼ばれる） */
// 【補足】処理の流れ:
// 1. 既に中断済みの AbortSignal なら即座に例外（throwIfAborted）。
// 2. ソースが ensureReady() を持てばそれに合流し、持たなければ initializeConfigService() の完了を
//    「local から ready」とみなした ConfigReadiness に変換する。
// 3. raceWithAbortSignal() で「準備完了」と「中断」を競争させ、中断されたらこの呼び出しだけ reject する
//    （共有の初期化処理自体はキャンセルしない）。
// 呼び出し元: packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts（ターン送信前）。
export async function ensureConfigReadyForRequest(
  options: { signal?: AbortSignal } = {},
): Promise<ConfigReadiness> {
  options.signal?.throwIfAborted();
  const source = prepareConfigService();
  const pending = source.ensureReady
    ? source.ensureReady()
    : initializeConfigService().then(
        (): ConfigReadiness => ({
          status: 'ready',
          source: 'local',
          revision: 'local',
        }),
      );
  const result = await raceWithAbortSignal(pending, options.signal);
  runLogger.debug('[config-service] Request configuration ready', result);
  return result;
}

/** The installed source, or undefined before install/initialize has run. （導入済みのソース。install/initialize の前は undefined） */
export function getConfigService(): ConfigService | undefined {
  return configService;
}

/**
 * Read one configuration value.
 * Returns undefined before a source is installed: gates are read from startup
 * paths that run before the config source exists (fetch diagnostics,
 * experiments), and throwing there failed the in-flight request.
 *
 * 日本語
 * 設定値を 1 つ読む。
 * ソース導入前は undefined を返す。機能ゲートは設定ソースが存在する前に動く起動経路
 * （fetch 診断や実験機能など）からも読まれ、そこで例外を投げると実行中のリクエストが失敗していたため。
 */
export function getConfigValue(key: ConfigKey): ConfigValue | undefined {
  return getConfigService()?.getValue(key);
}

/**
 * Subscribe to future changes for one configuration key.
 * Features subscribe from registerBuiltInFeatures(), which
 * initializeConfigService() runs after a source exists, so a missing
 * source here means the wiring is wrong. Warn instead of throwing — callers sit
 * on startup paths — but keep the drop visible: a silently lost subscription
 * means that gate never receives hot updates.
 *
 * 日本語
 * 1 つの設定キーの今後の変更を購読する。
 * 機能ゲートは registerBuiltInFeatures() から購読し、それは initializeConfigService() が
 * ソースの存在後に実行するので、ここでソースが無いのは配線の誤りを意味する。
 * 呼び出し元は起動経路にあるため例外は投げずに警告するが、取りこぼしは見える形で残す。
 * 購読が黙って失われると、そのゲートはホット更新（再起動なしの値変更）を一切受け取れなくなるため。
 */
export function subscribeConfigValue(
  key: ConfigKey,
  listener: ConfigValueListener,
): ConfigValueUnsubscribe {
  const source = getConfigService();
  if (source === undefined) {
    runLogger.warn(
      '[config-service] Dropped subscribeConfigValue before a source was installed',
      { key },
    );
    return () => {};
  }
  return source.onValueChange(key, listener);
}

// 【補足】ソースを停止し、stop() が失敗しても finally でモジュール状態を初期化する。
// これにより次回の install/initialize で新しいソースと機能登録をやり直せる（主にテストやセッション終了時）。
export async function stopConfigService(): Promise<void> {
  if (configService !== undefined) {
    try {
      await configService.stop();
    } finally {
      builtInFeaturesRegistered = false;
      configService = undefined;
      startInFlight = undefined;
    }
  }
}
