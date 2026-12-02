/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の Live Voice 設定カード（`GET/POST /live/setup` など）の
// ビジネスロジックを担う LiveSetupController を定義する。
// - getStatus(): 現在の設定・キーの有無・エラー理由・ネイティブ Host のインストール状態をまとめて返す
// - update(): 設定変更を検証（必要なら実際に Realtime セッションを開いてキーを検証）し、ユーザー設定に保存
// - retryInstall() / launchHost(): ネイティブ macOS Host（Qwen Live Host）のインストール・起動
// HTTP ルートは packages/cli/src/serve/routes/live-setup.ts、生成は packages/cli/src/serve/server.ts。
// 資格情報の解決ロジックは ./provider-credentials.ts にある。
// 【補足】API キー等の秘密値は status に一切含めず、「設定済みか」「どの環境変数か」だけを返す設計。

import { randomUUID } from 'node:crypto';
import type { Settings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import type { LiveHostCoordinator } from './live-host-coordinator.js';
import type {
  LiveHostInstaller,
  LiveHostInstallStatus,
} from './live-host-installer.js';
import {
  DEFAULT_LIVE_ENDPOINT,
  findLiveRealtimeRoute,
  listLiveRealtimeRoutes,
  LiveProviderConfigError,
  normalizeLiveRealtimeEndpoint,
  readLiveVoiceConfiguration,
  resolveLiveProviderCredential,
  type LiveProviderCredential,
} from './provider-credentials.js';
import { openQwenRealtimeSession } from './qwen-realtime-session.js';
import type { LiveStatus } from './types.js';

// 【補足】設定カードに返す状態（`GET /live/setup` のレスポンス本体）。
// `v: 1` はスキーマバージョンを表すリテラル型（値は常に 1）。
export interface LiveSetupStatus {
  v: 1;
  enabled: boolean;
  /**
   * Whether the selected model has a usable key: its route's `envKey` when
   * `model` names a `realtimeOnly` route, else `liveVoice.apiKey`.
   *
   * 日本語
   * 選択中のモデルに使えるキーがあるか: `model` が `realtimeOnly` ルートを指すならそのルートの
   * `envKey`、そうでなければ `liveVoice.apiKey` を見る。
   */
  keyConfigured: boolean;
  /**
   * Where the selected model's key comes from. `route`: the `envKey` of its
   * `realtimeOnly` route — `liveVoice.apiKey` is unused and cannot be set.
   * `settings`: the free-standing `liveVoice.apiKey`.
   *
   * 日本語
   * 選択中モデルのキーの出どころ。`route`: その `realtimeOnly` ルートの `envKey` —
   * この場合 `liveVoice.apiKey` は使われず、設定もできない。
   * `settings`: 単独の `liveVoice.apiKey`。
   * 【補足】`'route' | 'settings'` は文字列リテラルのユニオン型（Java の enum に近い）。
   */
  keySource: 'route' | 'settings';
  /** The environment variable a `route` key is read from. Never its value. （`route` のキーを読む環境変数名。値は決して含めない） */
  keyEnv?: string;
  /**
   * Why the resolved route cannot produce a credential (rejected `baseUrl`,
   * missing `envKey`). Absent when the credential resolves, and when the
   * only problem is the unset `keyEnv` variable — the card names that one
   * itself. Never carries the key's value.
   *
   * 日本語
   * 解決したルートが資格情報を作れない理由（`baseUrl` が拒否された、`envKey` 未宣言など）。
   * 資格情報が解決できるとき、および唯一の問題が `keyEnv` 変数の未設定であるとき
   * （その場合はカード側が自分で説明する）には存在しない。キーの値は決して含まない。
   */
  keyError?: string;
  /**
   * Whether a clear-text `liveVoice.apiKey` is stored (never its value), so
   * the card can offer `clear` even when the selected model cannot use it.
   *
   * 日本語
   * 平文の `liveVoice.apiKey` が保存されているか（値は含めない）。選択中のモデルがそれを
   * 使えない場合でも、カードが「消去（clear）」を提示できるようにするため。
   */
  storedKey: boolean;
  /**
   * Why `model` cannot be resolved (ambiguous id, provider without such a
   * route). Absent when it resolves, to a route or to the free-standing path.
   *
   * 日本語
   * `model` を解決できない理由（id が曖昧、指定プロバイダーにそのルートがない）。
   * ルートまたは単独設定パスのどちらかに解決できた場合は存在しない。
   */
  modelError?: string;
  model: string;
  voice: string;
  /**
   * The base URL the selected model connects through. Follows `keySource`:
   * a `route` reports its `baseUrl` and it cannot be set; `settings` reports
   * the stored `liveVoice.endpoint`, empty when the default is in use.
   *
   * 日本語
   * 選択中のモデルが接続に使うベース URL。`keySource` に従う: `route` ならその `baseUrl` を
   * 返し設定はできない。`settings` なら保存済みの `liveVoice.endpoint` を返し、既定値使用時は空文字。
   */
  endpoint: string;
  /** Why the stored `endpoint` would be refused at call time. （保存済み `endpoint` が通話開始時に拒否される理由） */
  endpointError?: string;
  /** `realtimeOnly` routes from user-scope `modelProviders`, for a picker. （選択 UI 用の、ユーザースコープ `modelProviders` 中の `realtimeOnly` ルート一覧） */
  models: Array<{ id: string; provider: string; name?: string }>;
  /** Whether the native macOS Host can attach on this daemon. （このデーモンでネイティブ macOS Host が接続可能か） */
  nativeHost: boolean;
  shortcut: string;
  install: LiveHostInstallStatus;
  live: LiveStatus;
}

// 【補足】API キーの変更指示。operation で判別する判別共用体（discriminated union）で、
// 'replace' のときだけ value を持つ。TypeScript は operation を確認した分岐内で value の存在を保証する。
export type LiveSetupApiKeyMutation =
  | { operation: 'replace'; value: string }
  | { operation: 'clear' };

// 【補足】`POST /live/setup` の更新内容。省略したフィールドは「変更しない」を意味する（部分更新）。
export interface LiveSetupUpdate {
  enabled?: boolean;
  shortcut?: string;
  apiKey?: LiveSetupApiKeyMutation;
  /** `modelId` or `provider:modelId`. （`modelId` または `provider:modelId` 形式） */
  model?: string;
  voice?: string;
  /**
   * An OpenAI-compatible base URL (`https://…/compatible-mode/v1`), stored as
   * entered and converted to its Realtime WebSocket URL when a call starts.
   * Empty restores the default.
   *
   * 日本語
   * OpenAI 互換のベース URL（`https://…/compatible-mode/v1`）。入力されたまま保存され、
   * 通話開始時に Realtime の WebSocket URL へ変換される。空文字なら既定値に戻す。
   */
  endpoint?: string;
}

// 【補足】persistSettings に渡す 1 件分の設定書き込み（スコープ・ドット区切りキー・値）。
// value が undefined のときはキーの削除を意味する【推測】。
interface SettingsWrite {
  scope: SettingScope;
  key: string;
  value: unknown;
}

const NATIVE_HOST_UNAVAILABLE =
  'Qwen Live Host is not available on this daemon; Live Voice uses the Web Shell.';

// 【補足】設定操作の失敗を表すエラー。code は機械判別用の識別子、status は HTTP ステータス
// （routes/live-setup.ts がレスポンスに変換する）。
export class LiveSetupError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'LiveSetupError';
  }
}

// 【補足】コントローラーの依存オブジェクト。テストで差し替えられるよう、設定の読み書き・
// Host コーディネーター・インストーラー・有効フラグの取得/変更などを関数として注入する（DI）。
// persistSettings が無い構成では update() は 501 を返す。
export interface LiveSetupControllerDeps {
  loadSettings: () => Settings;
  persistSettings?: (writes: SettingsWrite[]) => Promise<void>;
  coordinator: LiveHostCoordinator;
  installer: LiveHostInstaller;
  getEnabled: () => boolean;
  setEnabled: (enabled: boolean) => Promise<void>;
  validateCredential?: (credential: LiveProviderCredential) => Promise<void>;
  /** Where a realtime route's `envKey` is read from. （realtime ルートの `envKey` を読む環境変数の出どころ） */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to true: the native Host was the only endpoint before. （既定は true: 以前はネイティブ Host が唯一のエンドポイントだったため） */
  nativeHost?: boolean;
}

// 【補足】既定の資格情報検証: 実際に DashScope Realtime セッションを開いて成功すれば有効とみなし、
// 未送信の入力を破棄して即座に閉じる。接続や認証に失敗すると openQwenRealtimeSession が reject する。
// callEpoch はセッション識別用の一意な文字列。
async function validateCredential(
  credential: LiveProviderCredential,
): Promise<void> {
  const session = await openQwenRealtimeSession({
    endpoint: credential.endpoint,
    apiKey: credential.apiKey,
    model: credential.realtimeModel,
    voice: credential.voice,
    callEpoch: `setup-${randomUUID()}`,
  });
  session.close({ discardPendingInput: true });
}

const INVALID_ENDPOINT =
  'The endpoint must be a DashScope or Model Studio (*.maas.aliyuncs.com) base URL, such as https://dashscope.aliyuncs.com/compatible-mode/v1.';

// 【補足】保存済みの liveVoice.endpoint（未設定なら空文字）。
function configuredEndpoint(settings: Settings): string {
  const value = settings.experimental?.liveVoice?.endpoint;
  return typeof value === 'string' ? value.trim() : '';
}

/** The Realtime URL an endpoint setting connects to, or undefined if refused. （エンドポイント設定が実際に接続する Realtime URL。拒否される場合は undefined） */
function effectiveEndpoint(endpoint: string): string | undefined {
  try {
    return normalizeLiveRealtimeEndpoint(endpoint || DEFAULT_LIVE_ENDPOINT);
  } catch {
    return undefined;
  }
}

// 【補足】保存済みの平文 liveVoice.apiKey（未設定なら空文字）。
function configuredKey(settings: Settings): string {
  const value = settings.experimental?.liveVoice?.apiKey;
  return typeof value === 'string' ? value.trim() : '';
}

// 【補足】保存前に「この変更を適用したら」の設定オブジェクトを作る（元の settings は変更しない）。
// スプレッド構文 `...` で浅いコピーを重ねて experimental.liveVoice だけ差し替える。
// これを resolveLiveProviderCredential に渡して、保存前に資格情報が解決できるか検証する。
function candidateSettings(
  settings: Settings,
  enabled: boolean,
  apiKey: string,
  shortcut: string,
  model: string,
  voice: string,
  endpoint: string | undefined,
): Settings {
  return {
    ...settings,
    experimental: {
      ...settings.experimental,
      liveVoice: {
        ...settings.experimental?.liveVoice,
        enabled,
        apiKey,
        shortcut,
        model,
        voice,
        endpoint,
      },
    },
  } as Settings;
}

// 【補足】Live Voice 設定カードの操作を処理するコントローラー。
// mutation: 更新処理を直列化するための Promise チェーン（後述 update() 参照）。
// installerScanned: ネイティブ Host のインストール状態の初回スキャンを 1 度だけ行うためのフラグ。
export class LiveSetupController {
  private mutation: Promise<void> = Promise.resolve();
  private installerScanned = false;

  constructor(private readonly deps: LiveSetupControllerDeps) {}

  // 【補足】現在の状態を組み立てて返す。秘密値は含めず、モデル解決エラー・エンドポイントエラー・
  // キーの有無を個別に報告することで、カードが原因を具体的に表示できるようにする。
  async getStatus(): Promise<LiveSetupStatus> {
    // Without the native Host there is nothing to install, so do not even
    // probe for an installed copy.
    // ネイティブ Host が無ければインストールするものも無いので、インストール済みかどうかの確認すら行わない。
    // 【補足】`void` は Promise を待たずに投げっぱなしにすることを明示する（結果は次回以降の getStatus で反映）。
    if (!this.installerScanned && this.deps.nativeHost !== false) {
      this.installerScanned = true;
      void this.deps.installer.refresh();
    }
    const settings = this.deps.loadSettings();
    const live = readLiveVoiceConfiguration(settings);
    let route: ReturnType<typeof findLiveRealtimeRoute>;
    let modelError: string | undefined;
    try {
      route = findLiveRealtimeRoute(settings, live.model);
    } catch (error) {
      modelError =
        error instanceof LiveProviderConfigError
          ? error.message
          : 'The Live Voice model could not be resolved.';
    }
    // A route's broken baseUrl is already named through keyError.
    // ルートの壊れた baseUrl は keyError で既に報告されるので、ここでは endpointError を出さない。
    const endpoint = route
      ? (route.baseUrl ?? '')
      : configuredEndpoint(settings);
    const endpointError =
      !route && effectiveEndpoint(endpoint) === undefined
        ? INVALID_ENDPOINT
        : undefined;
    let keyConfigured: boolean;
    let keyError: string | undefined;
    if (route) {
      try {
        resolveLiveProviderCredential(settings, {
          allowDisabled: true,
          ...(this.deps.env ? { env: this.deps.env } : {}),
        });
        keyConfigured = true;
      } catch (error) {
        keyConfigured = false;
        // The merely-unset envKey is the one cause the card explains with
        // its own "not set" sentence; anything else must be named, or the
        // card asserts a missing variable that is actually set.
        // 単に envKey が未設定という原因だけは、カードが独自の「未設定」文言で説明する。
        // それ以外の原因は名指しする必要がある。そうしないと、実際には設定されている変数を
        // カードが「未設定」と表示してしまう。
        if (
          error instanceof LiveProviderConfigError &&
          error.reason !== 'env_key_missing'
        ) {
          keyError = error.message;
        }
      }
    } else {
      // An unresolvable model has no usable key; the free-standing path is
      // decided by the stored key alone.
      // 解決できないモデルには使えるキーがない。単独設定パスでは保存済みキーの有無だけで判定する。
      keyConfigured =
        modelError === undefined && configuredKey(settings).length > 0;
    }
    return {
      v: 1,
      enabled: this.deps.getEnabled(),
      keyConfigured,
      keySource: route ? 'route' : 'settings',
      ...(route?.envKey ? { keyEnv: route.envKey } : {}),
      ...(keyError ? { keyError } : {}),
      storedKey: configuredKey(settings).length > 0,
      ...(modelError ? { modelError } : {}),
      model: live.model,
      voice: live.voice,
      endpoint,
      ...(endpointError ? { endpointError } : {}),
      models: listLiveRealtimeRoutes(settings).map((route) => ({
        id: route.id,
        provider: route.provider,
        ...(route.name ? { name: route.name } : {}),
      })),
      nativeHost: this.deps.nativeHost !== false,
      shortcut: live.shortcut,
      install:
        this.deps.nativeHost === false
          ? {
              state: 'error',
              message: NATIVE_HOST_UNAVAILABLE,
              retryable: false,
            }
          : this.deps.installer.getStatus(),
      live: this.deps.coordinator.getStatus(),
    };
  }

  // 【補足】設定更新の入口。並行リクエストで設定の読み書きが交錯しないよう、前の更新の完了を
  // `this.mutation.then(...)` で待ってから applyUpdate を実行する（簡易な直列化キュー）。
  // チェーン側は成功/失敗どちらでも undefined に解決させるので、1 件の失敗が後続を止めない。
  // 呼び出し元には失敗を含む元の operation を返す。
  update(update: LiveSetupUpdate): Promise<LiveSetupStatus> {
    const operation = this.mutation.then(() => this.applyUpdate(update));
    this.mutation = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  // 【補足】ネイティブ Host のインストールを（強制フラグ true で）再試行する。完了は待たずに状態を返す。
  // Live Voice が無効なら 409 Conflict。
  async retryInstall(): Promise<LiveSetupStatus> {
    this.assertNativeHost();
    if (!this.deps.getEnabled()) {
      throw new LiveSetupError(
        'Enable Live Voice before installing Qwen Live Host.',
        'live_setup_disabled',
        409,
      );
    }
    void this.deps.installer.ensureInstalled(true);
    return await this.getStatus();
  }

  // 【補足】インストール済みのネイティブ Host アプリを起動する。こちらは起動完了まで待つ。
  async launchHost(): Promise<LiveSetupStatus> {
    this.assertNativeHost();
    if (!this.deps.getEnabled()) {
      throw new LiveSetupError(
        'Enable Live Voice before launching Qwen Live Host.',
        'live_setup_disabled',
        409,
      );
    }
    await this.deps.installer.launch();
    return await this.getStatus();
  }

  // The card hides the Host controls when `nativeHost` is false; the routes
  // must refuse as well, or a direct call would still download and start it.
  // カードは `nativeHost` が false のとき Host の操作部品を隠すが、ルート側でも拒否する必要がある。
  // そうしないと API を直接呼ばれたときに Host がダウンロード・起動されてしまう。
  private assertNativeHost(): void {
    if (this.deps.nativeHost === false) {
      throw new LiveSetupError(
        NATIVE_HOST_UNAVAILABLE,
        'live_native_host_unavailable',
        409,
      );
    }
  }

  // 【補足】更新の本体。処理の流れ:
  // 1. 現在値と更新値をマージして next* を計算し、形式的な検証（空・長さ・エンドポイント許可リスト）
  // 2. モデルが realtimeOnly ルートに解決されるか確認し、ルート使用時に無意味な apiKey/endpoint 指定を拒否
  // 3. 更新後に有効状態で、かつ有効化・キー差し替え・プロバイダー変更のいずれかがあれば、候補設定で
  //    資格情報を解決し（解決失敗は 400）、実際に Realtime 接続して検証（接続検証の失敗は 409）
  // 4. 更新で指定されたフィールドだけをユーザースコープへ書き込む（ショートカットは先に Host へ反映し、
  //    保存失敗時は元に戻す）
  // 5. enabled が変わったら setEnabled で反映（失敗時は保存値をロールバック）し、
  //    更新後に有効状態ならインストールを開始
  private async applyUpdate(update: LiveSetupUpdate): Promise<LiveSetupStatus> {
    if (!this.deps.persistSettings) {
      throw new LiveSetupError(
        'Live Voice settings persistence is unavailable.',
        'live_setup_persistence_unavailable',
        501,
      );
    }
    const settings = this.deps.loadSettings();
    const current = readLiveVoiceConfiguration(settings);
    const nextEnabled = update.enabled ?? current.enabled;
    const nextShortcut = update.shortcut ?? current.shortcut;
    const nextModel = update.model?.trim() ?? current.model;
    const nextVoice = update.voice?.trim() ?? current.voice;
    if (!nextModel || !nextVoice) {
      throw new LiveSetupError(
        'model and voice cannot be empty.',
        'invalid_live_model',
        400,
      );
    }
    const currentEndpoint = configuredEndpoint(settings);
    const nextEndpoint = update.endpoint?.trim() ?? currentEndpoint;
    if (
      update.endpoint !== undefined &&
      effectiveEndpoint(nextEndpoint) === undefined
    ) {
      throw new LiveSetupError(INVALID_ENDPOINT, 'invalid_live_endpoint', 400);
    }
    const providerChanged =
      nextModel !== current.model ||
      nextVoice !== current.voice ||
      effectiveEndpoint(nextEndpoint) !== effectiveEndpoint(currentEndpoint);
    const currentKey = configuredKey(settings);
    // 【補足】replace なら新しい値、clear なら空文字、指定なしなら現在値（ネストした三項演算子）。
    const nextKey =
      update.apiKey?.operation === 'replace'
        ? update.apiKey.value.trim()
        : update.apiKey?.operation === 'clear'
          ? ''
          : currentKey;

    if (nextShortcut.trim().length > 128) {
      throw new LiveSetupError(
        'The Live shortcut is too long.',
        'invalid_live_shortcut',
        400,
      );
    }
    if (update.apiKey?.operation === 'replace' && !nextKey) {
      throw new LiveSetupError(
        'The DashScope Realtime API key cannot be empty.',
        'invalid_live_api_key',
        400,
      );
    }

    // A broken route configuration (ambiguous id, deleted route) fails only
    // the updates that depend on the provider. Turning Live Voice off,
    // clearing the key or changing the shortcut must keep working, otherwise
    // the only way out is editing settings.json by hand.
    // ルート設定の破損（曖昧な id、削除されたルート）で失敗させるのは、プロバイダーに依存する更新だけ。
    // Live Voice の無効化、キーの消去、ショートカット変更は動き続けなければならない。そうでないと
    // 抜け出す方法が settings.json の手編集しかなくなる。
    const needsProvider =
      (update.enabled === true && !current.enabled) ||
      update.apiKey?.operation === 'replace' ||
      providerChanged;
    let usesRoute = false;
    let routeError: unknown;
    try {
      usesRoute = findLiveRealtimeRoute(settings, nextModel) !== undefined;
    } catch (error) {
      routeError = error;
    }
    if (routeError !== undefined && needsProvider) {
      throw new LiveSetupError(
        routeError instanceof LiveProviderConfigError
          ? routeError.message
          : 'The Live Voice model could not be resolved.',
        'invalid_live_model',
        400,
      );
    }
    // A route reads its key through envKey and ignores liveVoice.apiKey, so a
    // submitted key could never be validated: the check would run against the
    // route's key, pass, and then store the unverified value in clear text.
    // ルートは envKey 経由でキーを読み liveVoice.apiKey を無視するので、送られたキーは検証のしようがない:
    // 検証はルート側のキーに対して走って成功し、未検証の値が平文で保存されてしまう。
    if (usesRoute && update.apiKey?.operation === 'replace') {
      throw new LiveSetupError(
        `Live Voice model '${nextModel}' takes its key from its modelProviders route; experimental.liveVoice.apiKey is not used.`,
        'live_api_key_unused',
        400,
      );
    }
    // Likewise a route connects to the endpoint its baseUrl derives; a stored
    // liveVoice.endpoint would be unused and never validated.
    // 同様にルートは baseUrl から導出したエンドポイントに接続するので、保存された
    // liveVoice.endpoint は使われず、検証もされない。
    if (usesRoute && update.endpoint !== undefined) {
      throw new LiveSetupError(
        `Live Voice model '${nextModel}' takes its endpoint from its modelProviders route baseUrl; experimental.liveVoice.endpoint is not used.`,
        'live_endpoint_unused',
        400,
      );
    }
    // A realtimeOnly route brings its own key through envKey; only the
    // free-standing path needs liveVoice.apiKey.
    // realtimeOnly ルートは envKey 経由で自前のキーを持つ。liveVoice.apiKey が必要なのは単独設定パスだけ。
    if (nextEnabled && !usesRoute && !nextKey && routeError === undefined) {
      throw new LiveSetupError(
        'Configure the DashScope Realtime API key before enabling Live Voice.',
        'live_api_key_required',
        400,
      );
    }

    // 【補足】有効状態になる更新で、かつプロバイダー関連の変更がある場合だけ、実接続による検証を行う。
    // （無効のままの変更や、ショートカットだけの変更ではネットワーク接続しない）
    if (
      nextEnabled &&
      ((update.enabled === true && !current.enabled) ||
        update.apiKey?.operation === 'replace' ||
        providerChanged)
    ) {
      let credential: LiveProviderCredential;
      try {
        credential = resolveLiveProviderCredential(
          candidateSettings(
            settings,
            nextEnabled,
            nextKey,
            nextShortcut,
            nextModel,
            nextVoice,
            nextEndpoint || undefined,
          ),
          {
            apiKey: nextKey,
            allowDisabled: true,
            ...(this.deps.env ? { env: this.deps.env } : {}),
          },
        );
      } catch (error) {
        if (!(error instanceof LiveProviderConfigError)) throw error;
        throw new LiveSetupError(error.message, 'invalid_live_model', 400);
      }
      try {
        await (this.deps.validateCredential ?? validateCredential)(credential);
      } catch (error) {
        throw new LiveSetupError(
          error instanceof Error
            ? error.message
            : 'The DashScope Realtime API key could not be validated.',
          'live_provider_validation_failed',
          409,
        );
      }
    }

    // 【補足】ここから保存処理。更新で指定されたフィールドだけを、常にユーザースコープ（SettingScope.User）
    // に書く。ワークスペース設定には書かない（Live の設定はワークスペーススコープ抜きで読まれるため【推測】）。
    const writes: SettingsWrite[] = [];
    if (update.apiKey) {
      writes.push({
        scope: SettingScope.User,
        key: 'experimental.liveVoice.apiKey',
        value: nextKey || undefined,
      });
    }
    if (update.model !== undefined) {
      writes.push({
        scope: SettingScope.User,
        key: 'experimental.liveVoice.model',
        value: nextModel,
      });
    }
    if (update.endpoint !== undefined) {
      writes.push({
        scope: SettingScope.User,
        key: 'experimental.liveVoice.endpoint',
        // Empty restores the default, which stays implicit.
        // 空文字は既定値に戻す。既定値は明示的に書かず暗黙のままにする（undefined でキー削除）。
        value: nextEndpoint || undefined,
      });
    }
    if (update.voice !== undefined) {
      writes.push({
        scope: SettingScope.User,
        key: 'experimental.liveVoice.voice',
        value: nextVoice,
      });
    }
    if (update.shortcut !== undefined) {
      writes.push({
        scope: SettingScope.User,
        key: 'experimental.liveVoice.shortcut',
        value: nextShortcut,
      });
    }
    if (update.enabled !== undefined) {
      writes.push({
        scope: SettingScope.User,
        key: 'experimental.liveVoice.enabled',
        value: nextEnabled,
      });
    }
    if (writes.length === 0) return await this.getStatus();

    // 【補足】ショートカットは保存より先に反映する。Host 接続中なら Host 側へ設定を送り（await）、
    // 未接続ならコーディネーターの設定値だけ更新する。保存に失敗したら元のショートカットに戻す。
    const previousShortcut = current.shortcut;
    if (update.shortcut !== undefined) {
      const status = this.deps.coordinator.getStatus();
      if (status.host) {
        await this.deps.coordinator.setShortcut(nextShortcut);
      } else {
        this.deps.coordinator.setConfiguredShortcut(nextShortcut);
      }
    }
    try {
      await this.deps.persistSettings(writes);
    } catch (error) {
      if (update.shortcut !== undefined) {
        try {
          if (this.deps.coordinator.getStatus().host) {
            await this.deps.coordinator.setShortcut(previousShortcut);
          } else {
            this.deps.coordinator.setConfiguredShortcut(previousShortcut);
          }
        } catch {
          /* persisted state is unchanged and remains authoritative */
          // 保存済みの状態は変わっておらず、それが正となるので、ここでの失敗は無視する。
        }
      }
      throw error;
    }

    // 【補足】実行時の有効フラグを切り替える（server.ts の setLiveVoiceEnabled）。失敗したら
    // 保存した enabled を反対の値に書き戻し、設定ファイルと実行状態の不一致を防ぐ。
    if (
      update.enabled !== undefined &&
      nextEnabled !== this.deps.getEnabled()
    ) {
      try {
        await this.deps.setEnabled(nextEnabled);
      } catch (error) {
        await this.deps.persistSettings([
          {
            scope: SettingScope.User,
            key: 'experimental.liveVoice.enabled',
            value: !nextEnabled,
          },
        ]);
        throw error;
      }
    }
    // 【補足】更新後に有効状態なら（今回有効化した場合に限らず）ネイティブ Host のインストールを
    // バックグラウンドで開始する（待たない）。
    if (nextEnabled && this.deps.nativeHost !== false) {
      void this.deps.installer.ensureInstalled();
    }
    return await this.getStatus();
  }
}
