/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）側で、ワークスペースの音声入力
// （voice transcription / 音声文字起こし）設定を読み込み・検証する。
// - ブラウザ（Web Shell）は音声を PCM で `/voice/stream` に送り、文字起こしはサーバー側で行う。
// - そのため API キー等のプロバイダー認証情報はブラウザに渡らない（セキュリティ上の設計）。
// - 主な呼び出し元: packages/cli/src/serve/voice/voice-ws.ts（loadDaemonVoiceContext）。
// - 実際の文字起こし設定解決は packages/cli/src/services/voice-transcriber.ts を CLI と共用する。
import { ModelsConfig } from '@qwen-code/qwen-code-core';
import { loadSettings } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '../../utils/modelConfigUtils.js';
import { snapshotProcessEnv } from '../env-snapshot.js';
import {
  isStreamingVoiceModel,
  resolveVoiceTranscriptionConfig,
  type VoiceModelLookup,
} from '../../services/voice-transcriber.js';

/**
 * Fully-validated voice context for a daemon workspace. The browser captures
 * audio and streams raw PCM to `/voice/stream`; the daemon resolves the
 * configured voice model here (reusing the CLI voice resolver) and transcribes
 * server-side so provider credentials never reach the client.
 *
 * 日本語
 * デーモンのワークスペース用に完全に検証済みの音声コンテキスト。ブラウザが音声を
 * キャプチャして生の PCM を `/voice/stream` へストリーム送信し、デーモンはここで
 * 設定済みの音声モデルを解決（CLI の音声リゾルバーを再利用）してサーバー側で文字起こしする。
 * これによりプロバイダーの認証情報がクライアントに渡ることはない。
 *
 * 【補足】loadDaemonVoiceContext() の戻り値。voice-ws.ts が WebSocket セッション開始時に使う。
 */
export interface DaemonVoiceContext {
  settings: LoadedSettings;
  /** A `ModelsConfig` — satisfies the resolver's structural `getAllConfiguredModels`. （`ModelsConfig` のインスタンス。リゾルバーが求める構造的型 `getAllConfiguredModels` を満たす） */
  models: VoiceModelLookup;
  // 【補足】env が undefined のときは process.env（現在のプロセス環境変数）を使う扱いになる。
  env?: Readonly<Record<string, string | undefined>>;
  voiceModel: string;
  /** True for realtime models (open an upstream WS); false → batch on stop. （リアルタイムモデルなら true（上流へ WebSocket を開く）。false なら停止時にまとめて一括文字起こし） */
  streaming: boolean;
}

// 【補足】settings.merged（ユーザー/ワークスペース設定をマージした結果）から voiceModel を読む。
// 型上は未定義のプロパティなので unknown として取り出し、文字列かつ空白除去後に非空のときだけ返す。
function readVoiceModel(settings: LoadedSettings): string | undefined {
  const raw = (settings.merged as { voiceModel?: unknown }).voiceModel;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Build a `ModelsConfig` from workspace settings, mirroring
 * `workspace-providers-status.ts` so the daemon resolves the same configured
 * models the CLI would — without constructing a full CLI `Config`.
 *
 * 日本語
 * ワークスペース設定から `ModelsConfig` を構築する。`workspace-providers-status.ts` と
 * 同じ手順にすることで、CLI 全体の `Config` を作らずに、CLI が解決するのと同じ
 * 設定済みモデル群をデーモンでも解決できるようにする。
 *
 * 【補足】処理の流れ:
 * 1. 認証タイプ（authType）を設定値 → 環境変数の順で決める（`??` は null/undefined のときだけ右辺を使う）。
 * 2. resolveCliGenerationConfig() で CLI 引数なし（argv: {}）の生成設定を解決する。
 * 3. その結果とプロバイダー設定から ModelsConfig を生成する。
 */
function buildModelsConfig(
  settings: LoadedSettings,
  env: Readonly<Record<string, string | undefined>>,
): ModelsConfig {
  const merged = settings.merged;
  const selectedAuthType =
    merged.security?.auth?.selectedType ?? getAuthTypeFromEnv(env);
  const resolvedCliConfig = resolveCliGenerationConfig({
    argv: {},
    settings: merged,
    selectedAuthType,
    env,
  });
  return new ModelsConfig({
    initialAuthType: resolvedCliConfig.authType,
    modelProvidersConfig: merged.modelProviders,
    providerProtocolConfig: merged.providerProtocol,
    generationConfig: resolvedCliConfig.generationConfig,
    generationConfigSources: resolvedCliConfig.sources,
  });
}

/**
 * Load and validate the workspace's voice configuration. Throws when voice is
 * not usable (no `voiceModel` configured, model not transcribable, missing
 * baseUrl/apiKey) — the throw message is a safe, user-facing reason.
 *
 * 日本語
 * ワークスペースの音声設定を読み込んで検証する。音声が使えない場合（`voiceModel` 未設定、
 * モデルが文字起こし非対応、baseUrl/apiKey 不足）は例外を投げる。例外メッセージは
 * ユーザーにそのまま見せても安全な理由文である。
 *
 * 【補足】loadSettings() に渡すオプションは三項演算子の入れ子で次のように分岐する:
 * - options.env あり: 呼び出し側の環境変数スナップショットを使うので .env 読み込みをスキップ。
 *   未信頼（workspaceTrusted === false）ならワークスペース設定も読まない。
 * - env なし・未信頼: .env 読込とワークスペース設定をスキップ（信頼されていないフォルダの
 *   設定ファイルで API キーや baseUrl を差し替えられないようにするセキュリティ上の配慮【推測】）。
 * - env なし・信頼済み: workspaceTrusted: true のみ指定。
 * - それ以外（信頼状態不明）: `true` を渡す。これは旧形式の引数で
 *   `{ consumeCorruptionEnvVars: true }` と同じ意味になり、loadSettings の既定動作となる。
 */
export function loadDaemonVoiceContext(
  workspaceCwd: string,
  options: {
    env?: Readonly<Record<string, string | undefined>>;
    workspaceTrusted?: boolean;
  } = {},
): DaemonVoiceContext {
  const settings = loadSettings(
    workspaceCwd,
    options.env
      ? {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: options.workspaceTrusted === false,
          workspaceTrusted: options.workspaceTrusted,
        }
      : options.workspaceTrusted === false
        ? {
            consumeCorruptionEnvVars: true,
            skipLoadEnvironment: true,
            skipWorkspaceSettings: true,
            workspaceTrusted: false,
          }
        : options.workspaceTrusted === true
          ? { workspaceTrusted: true }
          : true,
  );
  const voiceModel = readVoiceModel(settings);
  if (!voiceModel) {
    throw new Error('No voice model is configured for this workspace.');
  }
  const models = buildModelsConfig(
    settings,
    options.env ?? snapshotProcessEnv(),
  );
  // Validates transcribable + baseUrl + apiKey presence (throws otherwise).
  // 文字起こし可能か、baseUrl と apiKey があるかを検証する（なければ例外）。
  // 【補足】戻り値は使わず、検証（例外送出）目的だけで呼んでいる。実際の接続時には
  // voice-ws.ts 側で改めて解決される。
  resolveVoiceTranscriptionConfig({
    config: models,
    settings,
    voiceModel,
    env: options.env,
  });
  // 【補足】`...(cond ? { env } : {})` は条件付きでプロパティを追加するイディオム。
  // env が無いときはキー自体を作らない（undefined 値のキーを残さない）。
  return {
    settings,
    models,
    ...(options.env ? { env: options.env } : {}),
    voiceModel,
    streaming: isStreamingVoiceModel(voiceModel),
  };
}
