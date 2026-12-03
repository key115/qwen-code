/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定サービス（ConfigService）の「契約」（インターフェースと型）だけを定義する。
// 実装は env-config-service.ts の EnvConfigService（環境変数ベースの既定実装）と、
// 製品層（CLI 側の AppFramework から installConfigService() で注入される）リモート実装がある。
// 利用側は config-service/index.ts の getConfigValue() / subscribeConfigValue() 経由で読み、
// features/*.ts の各機能ゲート（feature gate）がこの契約に依存する。
// Java で言えば「interface + 値オブジェクト定義だけを置いたパッケージ」に相当する。

/** Identifier of one configuration value within the service. （サービス内で 1 つの設定値を識別するキー） */
export type ConfigKey = string;

/** Raw configuration payload; each consumer owns its runtime validation. （生の設定ペイロード。実行時の検証は各利用側が責任を持つ） */
// 【補足】unknown は「何が入っているか分からない値」。any と違い、型チェック（typeof 等）で絞り込むまで操作できない。
export type ConfigValue = unknown;

/** Request readiness is distinct from a transport merely having started. （リクエスト単位の準備完了状態。通信路が起動しただけの状態とは区別される） */
// 【補足】判別可能ユニオン型（discriminated union）。status フィールドの値で 3 パターンを区別する。
// - ready: 最新の値が remote（リモート）か local（ローカル）から得られた
// - degraded: 取得に失敗し、cache（キャッシュ）か defaults（既定値）で代替した縮退状態
// - skipped: 初期ロード自体を行わなかった
// Java の sealed interface + record 群に近い。if (r.status === 'ready') と書くとその分岐内で型が絞り込まれる。
export type ConfigReadiness =
  | { status: 'ready'; source: 'remote' | 'local'; revision: string }
  | {
      status: 'degraded';
      source: 'cache' | 'defaults';
      reason: string;
      revision: string;
    }
  | { status: 'skipped'; reason: string };

/**
 * Releases a previously registered listener.
 *
 * Implementations must make this function idempotent: it is safe to call more
 * than once, including after the source has stopped.
 *
 * 日本語
 * 以前に登録したリスナーを解除する関数。
 *
 * 実装はこの関数を冪等（idempotent）にしなければならない。ソースが停止した後を含め、
 * 何度呼んでも安全であること。
 */
export type ConfigValueUnsubscribe = () => void;

/** Receives an update for one exact configuration key. （完全一致する 1 つの設定キーの更新を受け取るリスナー） */
export type ConfigValueListener = (value: ConfigValue | undefined) => void;

/** Receives asynchronous errors raised after a source has started. （ソース起動後に非同期に発生したエラーを受け取るリスナー） */
export type ConfigErrorListener = (error: Error) => void;

/**
 * Configuration value access, subscriptions, readiness, and lifecycle contract.
 *
 * Implementations may read from process environment, local files, or a remote
 * service. This contract does not load or merge user/project settings files.
 * Consumers must not rely on a listener receiving an immediate replay
 * of the current value: read with getValue() first, then observe future changes.
 * stop() invalidates all outstanding subscriptions.
 *
 * 日本語
 * 設定値の取得・購読・準備完了状態（readiness）・ライフサイクルを定める契約。
 *
 * 実装はプロセス環境変数、ローカルファイル、リモートサービスのいずれから読んでもよい。
 * この契約はユーザー/プロジェクトの settings ファイルの読み込みやマージは扱わない
 * （それは既存の settings モジュールの責務）。
 * 利用側は、リスナー登録時に現在値が即座に再送（replay）されることを当てにしてはならない。
 * まず getValue() で読み、その後の変更を購読すること。
 * stop() は未解除のすべての購読を無効化する。
 */
export interface ConfigService {
  /** Prepare the source. Safe to call more than once. （ソースを準備する。複数回呼んでも安全） */
  start(): Promise<void>;

  /**
   * Join the current identity's bounded initial load, or return its settled
   * fallback. Optional for local/custom sources whose start() already suffices.
   * Implementations own the shared operation; cancelling one waiter must not
   * cancel other requests' initialization.
   *
   * 日本語
   * 現在のアイデンティティ（ログインユーザー等）に対する、時間上限付きの初期ロードに合流する。
   * 既に決着していれば、そのフォールバック結果を返す。start() だけで十分なローカル/独自ソースでは
   * 実装しなくてよい（省略可能メソッド）。共有される初期化処理は実装側が管理し、
   * ある待機者がキャンセルしても他のリクエストの初期化をキャンセルしてはならない。
   * 【補足】メソッド名の後ろの `?` は「実装してもしなくてもよいメソッド」。Java の default メソッドとは違い、
   * 呼び出し側は source.ensureReady が存在するかを確認してから呼ぶ（index.ts の ensureConfigReadyForRequest() 参照）。
   */
  ensureReady?(): Promise<ConfigReadiness>;

  /** Releases source-owned resources and invalidates value-change subscriptions. （ソースが持つリソースを解放し、値変更の購読を無効化する） */
  stop(): Promise<void>;

  /** Return the current raw value for one key, or undefined when it is absent. （キーの現在の生の値を返す。無ければ undefined） */
  // 【補足】<T = ConfigValue> はジェネリクスの既定型引数。呼び出し側が getValue<string>(k) のように型を指定できるが、
  // 実行時の検証はしない（単なる型アサーション）ので、利用側で必ずパース・検証する前提。
  getValue<T = ConfigValue>(key: ConfigKey): T | undefined;

  /**
   * Resolve a fresh value using credentials captured for this request, without
   * trusting cached/default values. Optional: sources unable to prove freshness
   * leave this absent. Consumers must verify their identity is still current.
   *
   * 日本語
   * このリクエスト用に取得した認証情報（credentials）を使い、キャッシュ値や既定値を信用せずに
   * 最新の値を解決する。省略可能: 値が最新であることを保証できないソースは実装しない。
   * 利用側は、自分のアイデンティティがまだ現在のものかを確認しなければならない。
   */
  resolveValue?(key: ConfigKey): Promise<ConfigValue | undefined>;

  /**
   * Observe future changes to one exact key.
   *
   * Implementations may report undefined when a value is removed or becomes
   * unavailable. The caller owns the resulting fallback policy.
   *
   * 日本語
   * 完全一致する 1 つのキーについて、今後の変更を監視する。
   *
   * 値が削除された、または利用不能になった場合、実装は undefined を通知してよい。
   * その場合のフォールバック方針は呼び出し側が決める。
   */
  onValueChange(
    key: ConfigKey,
    listener: ConfigValueListener,
  ): ConfigValueUnsubscribe;

  /**
   * Observe non-fatal, source-owned operational errors emitted after start()
   * resolves. This does not replace errors returned by lifecycle operations.
   *
   * 日本語
   * start() 完了後にソースが発する、致命的でない運用上のエラーを監視する。
   * ライフサイクル操作（start/stop 等）が返すエラーの代わりになるものではない。
   */
  onError(listener: ConfigErrorListener): ConfigValueUnsubscribe;
}
