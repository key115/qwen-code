/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Device-flow authorization registry for `qwen serve`. The registry
 * brokers an OAuth 2.0 Device Authorization Grant (RFC 8628) initiated
 * through `POST /workspace/auth/device-flow` so a remote SDK client can
 * ask the daemon to log in. Tokens land on the **daemon** filesystem,
 * not the client — the client only displays the verification URL + user
 * code.
 *
 * Key contracts:
 *   - per-`providerId` singleton (idempotent take-over for repeat POSTs)
 *   - workspace-wide cap of 4 active flows (abuse defense)
 *   - terminal entries kept for `TERMINAL_GRACE_MS` so SDK reconnects can
 *     still observe the result via GET
 *   - secrets (`device_code`, PKCE verifier) never appear in HTTP bodies,
 *     events, or logs — wrapped in a `BrandedSecret` whose `toJSON` returns
 *     `'[redacted]'`
 *   - polling state is owned by the daemon; SDK liveness is irrelevant
 *
 * 日本語
 * `qwen serve` 用のデバイスフロー認可レジストリ。`POST /workspace/auth/device-flow`
 * で開始される OAuth 2.0 デバイス認可グラント（Device Authorization Grant, RFC 8628）を
 * 仲介し、リモートの SDK クライアントがデーモンにログインを依頼できるようにする。
 * トークンはクライアントではなく **デーモン側** のファイルシステムに保存される。
 * クライアントは検証 URL とユーザーコードを表示するだけ。
 *
 * 主な契約:
 *   - `providerId` ごとにシングルトン（同じ POST の繰り返しは冪等に既存フローを引き継ぐ）
 *   - ワークスペース全体で同時に有効なフローは最大 4 件（濫用対策）
 *   - 終了状態のエントリーは `TERMINAL_GRACE_MS` の間保持し、SDK が再接続しても
 *     GET で結果を確認できるようにする
 *   - 秘密情報（`device_code`, PKCE verifier）は HTTP ボディ・イベント・ログに決して
 *     出さない。`toJSON` が `'[redacted]'` を返す `BrandedSecret` で包む
 *   - ポーリング状態はデーモンが所有し、SDK 側が生きているかどうかは関係ない
 */

// 【補足】このファイルの役割: `qwen serve`（HTTP デーモン）でのリモートログイン用
// デバイスフロー（RFC 8628）の状態管理を一手に担う DeviceFlowRegistry と、
// プロバイダー実装が満たすべきインターフェース（DeviceFlowProvider）を定義する。
// - プロバイダー実装: packages/cli/src/serve/auth/qwen-device-flow-provider.ts
// - 生成: packages/cli/src/serve/server/device-flow-registry.ts
// - HTTP ルートからの利用: packages/cli/src/serve/routes/workspace-auth.ts と
//   packages/cli/src/serve/acp-http/dispatch.ts が start()/get()/cancel() を呼ぶ
// - 破棄: packages/cli/src/serve/server.ts のシャットダウン処理で dispose()
// - イベントは DeviceFlowEventSink 経由でワークスペースの SSE に配信される
// Java でいえば「状態機械 + タイマー駆動のポーリングスケジューラ」を 1 クラスに
// まとめたものに近い。

import { randomUUID } from 'node:crypto';

/**
 * Strip / replace bytes that could forge log lines or inject terminal
 * control sequences when interpolated into a stderr / audit breadcrumb.
 *
 * Covers ASCII C0/C1 + DEL plus Unicode lookalike controls a malicious
 * IdP could use to bypass an ASCII-only filter:
 *   - U+200B–U+200F: zero-width characters + LRM/RLM
 *   - U+2028–U+2029: LINE / PARAGRAPH SEPARATOR (terminal newline equivalents)
 *   - U+202A–U+202E: bidirectional EMBEDDING / OVERRIDE controls
 *   - U+2066–U+2069: bidirectional ISOLATE controls (CVE-2021-42574)
 *   - U+FEFF: BYTE ORDER MARK / zero-width no-break space
 *
 * Replaces each with `?` so the operator can still see SOMETHING was
 * present at that index (length-preserving) instead of silently dropping.
 *
 * 日本語
 * stderr や監査ログ（audit breadcrumb）に値を埋め込んだときに、ログ行の偽装や
 * 端末制御シーケンスの注入に使われうるバイトを置き換える。
 *
 * ASCII の C0/C1 制御文字と DEL に加え、ASCII だけを見るフィルタを悪意ある IdP
 * （ID プロバイダー）がすり抜けるのに使える Unicode の紛らわしい制御文字も対象:
 *   - U+200B–U+200F: ゼロ幅文字 + LRM/RLM
 *   - U+2028–U+2029: 行区切り / 段落区切り（端末上では改行と同等）
 *   - U+202A–U+202E: 双方向テキストの EMBEDDING / OVERRIDE 制御
 *   - U+2066–U+2069: 双方向テキストの ISOLATE 制御（CVE-2021-42574）
 *   - U+FEFF: BOM / ゼロ幅ノーブレークスペース
 *
 * 黙って削除するのではなく各文字を `?` に置き換える（長さを保つ）ので、
 * 運用者はその位置に「何かがあった」ことを確認できる。
 */
const SANITIZE_FOR_STDERR_RE = new RegExp(
  // ASCII C0 (0x00–0x1f), DEL (0x7f), C1 (0x80–0x9f), plus Unicode
  // lookalike controls:
  //   \u200b–\u200f: zero-width chars + LRM/RLM
  //   \u2028–\u2029: LINE / PARAGRAPH SEPARATOR (terminal newline equivalents)
  //   \u202a–\u202e: bidirectional EMBEDDING / OVERRIDE controls
  //   \u2066–\u2069: bidirectional ISOLATE controls (CVE-2021-42574)
  //   \ufeff:         BOM / ZWNBSP
  //
  // 日本語
  // ASCII C0（0x00–0x1f）、DEL（0x7f）、C1（0x80–0x9f）と、上記の Unicode
  // 紛らわしい制御文字を 1 つの文字クラスにまとめた正規表現。
  // 【補足】String.raw を使うのは `\x00` などをテンプレートリテラル側で解釈させず、
  // そのまま RegExp のエスケープ表記として渡すため。
  String.raw`[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]`,
  'g',
);

// 【補足】IdP から返ってきた文字列（ヒントや URL など）を stderr に書く前に必ず通す
// サニタイズ関数。qwen-device-flow-provider.ts からも import されて使われる。
export function sanitizeForStderr(value: string): string {
  return value.replace(SANITIZE_FOR_STDERR_RE, '?');
}

// 【補足】以下はデバイスフローのタイミング・上限に関する定数群。
// - DEFAULT_INTERVAL_MS: IdP が interval を返さないときのポーリング間隔（RFC 8628 の既定 5 秒）
// - TERMINAL_GRACE_MS: 終了状態のエントリーを保持する猶予（5 分）。SDK 再接続時の GET 用
// - SWEEP_INTERVAL_MS: 期限切れ・猶予切れエントリーを掃除するスイーパーの周期
// - MAX_CONCURRENT: ワークスペース全体で同時に pending にできるフロー数の上限
// - SLOW_DOWN_BUMP_MS: IdP が `slow_down` を返したときに間隔へ加算する量（RFC 8628 §3.5 の 5 秒）
export const DEVICE_FLOW_DEFAULT_INTERVAL_MS = 5_000;
export const DEVICE_FLOW_TERMINAL_GRACE_MS = 5 * 60_000;
export const DEVICE_FLOW_SWEEP_INTERVAL_MS = 30_000;
export const DEVICE_FLOW_MAX_CONCURRENT = 4;
export const DEVICE_FLOW_SLOW_DOWN_BUMP_MS = 5_000;
/**
 * Hard ceiling on `provider.persist()`. A wedged disk I/O (NFS stall,
 * encrypted-volume contention) without this would leave a flow stuck
 * in `pending` until the sweeper catches the upstream `expires_in` —
 * potentially minutes. 30s is generous for a normal local FS write
 * but short enough that operators see disk problems quickly.
 *
 * 日本語
 * `provider.persist()` の処理時間の上限。ディスク I/O が固まった場合（NFS の停止、
 * 暗号化ボリュームの競合など）、これが無いとスイーパーが上流の `expires_in` を
 * 検出するまで（数分かかりうる）フローが `pending` のまま止まってしまう。
 * 30 秒は通常のローカル FS 書き込みには十分な余裕があり、かつ運用者がディスクの
 * 問題にすぐ気づける程度に短い。
 */
export const DEVICE_FLOW_PERSIST_TIMEOUT_MS = 30_000;
/**
 * Hard ceiling on `provider.start()`. A hung IdP (network partition,
 * unresponsive `requestDeviceAuthorization` endpoint) without this
 * would leave the per-`providerId` slot in `inFlightStarts` occupied
 * forever, blocking ALL subsequent `POST /workspace/auth/device-flow`
 * requests for the same provider until daemon restart. 30s matches
 * `DEVICE_FLOW_PERSIST_TIMEOUT_MS` and is well over typical IdP
 * round-trip times for `device/code` (sub-second on a healthy IdP).
 *
 * 日本語
 * `provider.start()` の処理時間の上限。IdP が応答しない場合（ネットワーク分断、
 * `requestDeviceAuthorization` エンドポイントの無応答）、これが無いと `inFlightStarts`
 * 内のその `providerId` 用スロットが永久に埋まったままになり、デーモンを再起動するまで
 * 同じプロバイダーへの後続の `POST /workspace/auth/device-flow` がすべてブロックされる。
 * 30 秒は `DEVICE_FLOW_PERSIST_TIMEOUT_MS` と揃えた値で、`device/code` の通常の往復時間
 * （健全な IdP なら 1 秒未満）より十分長い。
 */
export const DEVICE_FLOW_START_TIMEOUT_MS = 30_000;
/**
 * Hard ceiling on a single `provider.poll()` tick. Symmetric with
 * `DEVICE_FLOW_START_TIMEOUT_MS` and `DEVICE_FLOW_PERSIST_TIMEOUT_MS`.
 * A hung IdP token endpoint (TCP established, no response) without
 * this would block the registry's poll-tick promise indefinitely. The
 * entry's `cancelController.signal` is the cooperative path; this race
 * makes the timeout authoritative regardless of provider cooperation.
 * 30s is the same generosity the start/persist phases use and is well
 * over a healthy IdP's polling round-trip.
 *
 * 日本語
 * 1 回の `provider.poll()` 呼び出しの上限時間。`DEVICE_FLOW_START_TIMEOUT_MS` や
 * `DEVICE_FLOW_PERSIST_TIMEOUT_MS` と対称な設定。IdP のトークンエンドポイントが
 * ハングした場合（TCP 接続は確立したが応答が無い）、これが無いとレジストリの
 * ポーリング処理の Promise が無期限に止まる。エントリーの `cancelController.signal`
 * は協調的な（プロバイダーが従えば効く）中断経路で、このタイムアウトとの競争
 * （Promise.race）はプロバイダーが協力しなくても確実に打ち切るためのもの。
 * 30 秒は start/persist と同じ余裕で、健全な IdP の往復時間より十分長い。
 */
export const DEVICE_FLOW_POLL_TIMEOUT_MS = 30_000;
/**
 * Operator-safe upper bound on the IdP-provided `expires_in`. RFC
 * 8628 §6.1 calls 5–30 minutes "reasonable"; 1 hour is the practical
 * ceiling for any well-behaved IdP. A malicious or buggy IdP returning
 * `1e12` would otherwise pin the per-provider singleton for years.
 * Clamping silently bounds the worst case to 1 hour.
 *
 * 日本語
 * IdP が返す `expires_in` の、運用上安全な上限値。RFC 8628 §6.1 は 5〜30 分を
 * 「妥当」としており、まともな IdP なら実用上 1 時間が上限。悪意ある・バグのある
 * IdP が `1e12` を返すと、プロバイダーごとのシングルトン枠が何年も占有されてしまう。
 * 黙って切り詰める（clamp）ことで最悪ケースを 1 時間に抑える。
 */
export const DEVICE_FLOW_MAX_EXPIRES_IN_SEC = 60 * 60;
/**
 * Operator-safe lower bound on the IdP-provided `expires_in`.
 * Symmetric with `DEVICE_FLOW_MAX_EXPIRES_IN_SEC`. A misbehaving IdP
 * returning `expires_in: 0.5` would produce `expiresAt = now() + 500ms`
 * — the very first poll would fire AFTER `expiresAt` and the entry
 * would expire before any user could authorize. Floor lifts those
 * pathological values to 30s so the user gets at least one chance to
 * complete the IdP page.
 *
 * 日本語
 * IdP が返す `expires_in` の、運用上安全な下限値。`DEVICE_FLOW_MAX_EXPIRES_IN_SEC`
 * と対称。挙動のおかしい IdP が `expires_in: 0.5` を返すと `expiresAt = now() + 500ms`
 * となり、最初のポーリングが `expiresAt` より後に発火して、ユーザーが認可する前に
 * エントリーが期限切れになる。下限によってそうした異常値を 30 秒に引き上げ、
 * ユーザーが IdP のページで操作を完了する機会を最低 1 回は確保する。
 */
export const DEVICE_FLOW_MIN_EXPIRES_IN_SEC = 30;
/**
 * Upper bound on the polling interval. RFC 8628's normal `interval`
 * + `slow_down` bumps live in the 5–30s range; values past 60s
 * indicate an IdP misbehaving. Capping keeps `setTimeout` from being
 * scheduled with a value that Node's scheduler clamps to
 * `TIMEOUT_MAX` (~24.8d) — at which point the poll never fires
 * within the entry's `expiresAt` window.
 *
 * 日本語
 * ポーリング間隔の上限。RFC 8628 の通常の `interval` と `slow_down` による加算は
 * 5〜30 秒の範囲に収まり、60 秒を超えるのは IdP の異常を示す。上限を設けることで、
 * Node のスケジューラが `TIMEOUT_MAX`（約 24.8 日）に丸めてしまうような値で
 * `setTimeout` が予約されるのを防ぐ（そうなるとエントリーの `expiresAt` までに
 * ポーリングが一度も発火しない）。
 */
export const DEVICE_FLOW_MAX_INTERVAL_MS = 60_000;

// Derive the type from the supported-providers tuple so
// adding/removing a provider id requires touching exactly ONE site.
//
// 日本語
// 対応プロバイダーのタプルから型を導出するので、プロバイダー ID の追加・削除は
// ちょうど 1 か所を直すだけで済む。
// 【補足】`as const` で配列を読み取り専用タプル `readonly ['qwen-oauth']` にし、
// `(typeof X)[number]` で要素のリテラル型ユニオン（ここでは `'qwen-oauth'`）を得る
// TypeScript の定番パターン。Java の enum に近い役割を型レベルで実現している。
export const DEVICE_FLOW_SUPPORTED_PROVIDERS = ['qwen-oauth'] as const;
export type DeviceFlowProviderId =
  (typeof DEVICE_FLOW_SUPPORTED_PROVIDERS)[number];

// 【補足】フローの状態。'pending' だけが進行中で、残り 4 つは終了状態（terminal）。
// 状態遷移: pending → authorized / expired / error / cancelled（終了状態からは戻らない）。
export type DeviceFlowStatus =
  | 'pending'
  | 'authorized'
  | 'expired'
  | 'error'
  | 'cancelled';

/**
 * Terminal error classifications surfaced on `auth_device_flow_failed`.
 *
 * RFC 8628 §3.5 defines the upstream error codes for the polling
 * endpoint; the daemon adds one daemon-internal kind (`persist_failed`)
 * for the disk-write phase. Keep these mutually exclusive — a
 * mis-classification (e.g. routing a network error into
 * `invalid_grant`) drives operators toward the wrong remediation.
 *
 * 日本語
 * `auth_device_flow_failed` イベントで通知される終了時エラーの分類。
 *
 * RFC 8628 §3.5 がポーリングエンドポイントの上流エラーコードを定義しており、
 * デーモンはディスク書き込みフェーズ用に独自の種別（`persist_failed`）を 1 つ追加する。
 * 各種別は互いに排他的に保つこと。誤分類（例: ネットワークエラーを `invalid_grant`
 * に振り分ける）は運用者を誤った対処に導く。
 */
export type DeviceFlowErrorKind =
  /** RFC 8628: device_code has aged out (`expires_in` elapsed
   *  upstream) before user authorization. Recovery: re-issue
   *  `client.auth.start`; daemon also surfaces this kind on its own
   *  time-based sweep when the entry's `expiresAt` passes.
   *
   *  日本語
   *  RFC 8628: ユーザーが認可する前に device_code が失効した（上流で `expires_in`
   *  が経過した）。復旧: `client.auth.start` を再実行する。エントリーの `expiresAt`
   *  を過ぎたとき、デーモン自身の時間ベースのスイープでもこの種別を通知する。 */
  | 'expired_token'
  /** RFC 8628: user explicitly rejected the authorization at the
   *  IdP page. Recovery: re-issue with consent, or surface the
   *  refusal back to the human.
   *
   *  日本語
   *  RFC 8628: ユーザーが IdP のページで認可を明示的に拒否した。復旧: 同意を得て
   *  再実行するか、拒否された旨を人間に伝える。 */
  | 'access_denied'
  /** RFC 8628: protocol-level violation — `device_code` /
   *  `client_id` / PKCE verifier didn't validate. Treat as a
   *  programmer error in the daemon's flow construction (the user
   *  can't fix this themselves).
   *
   *  日本語
   *  RFC 8628: プロトコルレベルの違反（`device_code` / `client_id` / PKCE verifier
   *  の検証失敗）。デーモン側のフロー構築のプログラムミスとして扱う
   *  （ユーザー自身では直せない）。 */
  | 'invalid_grant'
  /** Catch-all for IdP-side failures that don't map to an RFC 8628
   *  code: network errors, malformed JSON, 5xx responses, unknown
   *  error codes. Distinguished from `persist_failed` by the LOCATION
   *  of the failure (upstream HTTP vs daemon-local disk).
   *
   *  日本語
   *  RFC 8628 のコードに対応しない IdP 側の失敗をまとめて受ける分類: ネットワーク
   *  エラー、不正な JSON、5xx 応答、未知のエラーコードなど。`persist_failed` とは
   *  失敗した「場所」（上流 HTTP か、デーモンのローカルディスクか）で区別する。 */
  | 'upstream_error'
  /** Daemon-local: the IdP exchange succeeded, but the daemon could
   *  not durably store the credentials (EACCES, EROFS, ENOSPC, etc.).
   *  Distinct from `upstream_error` so operators can route remediation
   *  to disk / permissions rather than chasing an IdP outage. The
   *  `device_code` was consumed upstream, so the user must
   *  `client.auth.start` again after fixing the underlying disk
   *  condition.
   *
   *  @remarks
   *  **Lost-success / retry-after-persist-failed UX caveat.** When
   *  `provider.persist()` ignores the registry's signal AND the
   *  underlying disk write later succeeds, the daemon emits
   *  `auth_device_flow_failed`/`persist_failed` to SSE while the
   *  credentials are silently on disk.
   *
   *  Mitigations for SDK consumers writing retry logic:
   *  - Call `client.auth.getStatus()` (`GET /workspace/auth/status`)
   *    before re-prompting on `persist_failed`. If the daemon
   *    reports an active credential for the provider, the previous
   *    persist committed and a retry would be redundant.
   *  - Operators can grep daemon stderr / audit log for
   *    `lost_success_after_timeout` to detect occurrences of the
   *    inconsistency window.
   *
   *  日本語
   *  デーモン内部: IdP とのやり取りは成功したが、デーモンが認証情報を永続化できな
   *  かった（EACCES, EROFS, ENOSPC など）。運用者が IdP 障害を追いかけるのではなく
   *  ディスクや権限の問題として対処できるよう `upstream_error` と分けている。
   *  `device_code` は上流で消費済みなので、ディスクの問題を直した後にユーザーは
   *  `client.auth.start` をやり直す必要がある。
   *
   *  注意（成功の取りこぼし / persist_failed 後の再試行の UX）: `provider.persist()`
   *  がレジストリの中断シグナルを無視し、かつ後からディスク書き込みが成功した場合、
   *  認証情報は黙ってディスクに保存されているのに、デーモンは SSE に
   *  `auth_device_flow_failed`/`persist_failed` を出してしまう。
   *
   *  再試行ロジックを書く SDK 利用者向けの緩和策:
   *  - `persist_failed` で再度ユーザーに促す前に `client.auth.getStatus()`
   *    （`GET /workspace/auth/status`）を呼ぶ。プロバイダーの有効な認証情報があると
   *    報告されれば、前回の persist は実際には完了しており再試行は不要。
   *  - 運用者はデーモンの stderr / 監査ログを `lost_success_after_timeout` で grep
   *    すれば、この不整合期間の発生を検出できる。 */
  | 'persist_failed';

/**
 * Phantom-branded opaque container for material that must never escape the
 * registry boundary into HTTP responses, audit logs, or daemon events.
 *
 * **Why a frozen plain object, not `new String(value)`:** an earlier draft
 * used a `String` wrapper with `toJSON` / `toString` overrides. Empirical
 * test (and code-review pass): `"x=" + new String("foo")` evaluates to
 * `"x=foo"` because `+` coerces via `Symbol.toPrimitive` → `valueOf` (which
 * the `String` wrapper inherits and returns the raw primitive), NOT
 * `toString`. Template literals (`${secret}`) take the same path. So a
 * future commit that templated a `BrandedSecret<string>` into a log line
 * would silently leak the upstream device_code into stderr / journald.
 *
 * The current shape is a frozen plain object whose only string-coercion
 * paths (`toString`, `toJSON`, `Symbol.toPrimitive`) all return
 * `'[redacted]'`. The actual primitive is held in a module-level
 * `WeakMap`, retrievable only via `unsafeRevealSecret`. Brand uses a `unique
 * symbol` so other modules can't structurally satisfy it.
 *
 * Misuse paths and what they produce:
 *   `JSON.stringify({s: secret})` → `'{"s":"[redacted]"}'`
 *   `String(secret)`              → `'[redacted]'`
 *   `'x=' + secret`               → `'x=[redacted]'`
 *   `` `s=${secret}` ``           → `'s=[redacted]'`
 *   `secret.length`               → undefined (no String prototype)
 *   `+secret`                     → NaN
 *   `unsafeRevealSecret(secret)`        → the original primitive (only path)
 *
 * 日本語
 * レジストリの境界を越えて HTTP 応答・監査ログ・デーモンイベントに漏れてはならない
 * 値を入れる、ファントムブランド付きの不透明（opaque）なコンテナ。
 *
 * **なぜ `new String(value)` ではなく凍結した素のオブジェクトなのか:** 以前の案は
 * `toJSON` / `toString` を上書きした `String` ラッパーだった。しかし実験（とコード
 * レビュー）で、`"x=" + new String("foo")` は `"x=foo"` になると判明した。`+` は
 * `Symbol.toPrimitive` → `valueOf` の順で変換し（`String` ラッパーは `valueOf` を継承して
 * 生の値を返す）、`toString` は使われないため。テンプレートリテラル（`${secret}`）も
 * 同じ経路を通る。そのため将来 `BrandedSecret<string>` をログ行にテンプレート展開する
 * コミットがあると、上流の device_code が stderr / journald に黙って漏れてしまう。
 *
 * 現在の形は凍結（freeze）した素のオブジェクトで、文字列化の経路（`toString`,
 * `toJSON`, `Symbol.toPrimitive`）がすべて `'[redacted]'` を返す。実際の値は
 * モジュールレベルの `WeakMap` に保持し、`unsafeRevealSecret` からしか取り出せない。
 * ブランドには `unique symbol` を使うので、他モジュールが構造的に（同じ形のオブジェクトを
 * 作って）この型を満たすことはできない。
 *
 * 誤用したときの結果は上の一覧のとおり（`unsafeRevealSecret` だけが元の値を返す唯一の経路）。
 *
 * 【補足】TypeScript は構造的型付け（structural typing）なので、Java のように
 * クラス名で型を区別できない。`unique symbol` をキーにした「ブランド」プロパティを
 * 持たせることで、名前的型付けに近い区別を実現している。
 */
const SECRET_BRAND: unique symbol = Symbol('DeviceFlowSecret');

export interface BrandedSecret<T extends string = string> {
  readonly [SECRET_BRAND]: true;
  /** All four string-coercion hooks return `'[redacted]'` so accidental
   *  serialization / interpolation cannot leak the underlying primitive.
   *  （4 つの文字列化フックはすべて `'[redacted]'` を返すので、うっかりシリアライズや
   *  文字列埋め込みをしても元の値は漏れない） */
  toString(): '[redacted]';
  toJSON(): '[redacted]';
  [Symbol.toPrimitive](): '[redacted]';
  /** Phantom marker preserving the literal type at the type level so
   *  `BrandedSecret<'qwen-oauth'>` is distinguishable from
   *  `BrandedSecret<string>` when a caller wants a narrower brand.
   *  （型レベルでリテラル型を保持するためのファントム印。呼び出し側がより狭い
   *  ブランドを望むとき `BrandedSecret<'qwen-oauth'>` と `BrandedSecret<string>` を
   *  区別できるようにする。実行時には存在しない） */
  readonly _phantom?: T;
}

// 【補足】秘密の実体を保持する WeakMap。キー（ラッパーオブジェクト）が参照されなく
// なれば GC で自動的にエントリーも消えるので、手動の後始末が不要。
const SECRETS = new WeakMap<BrandedSecret<string>, string>();

// 【補足】生の文字列を BrandedSecret で包む。provider.start() が device_code や
// PKCE verifier を返すときに使う（qwen-device-flow-provider.ts 参照）。
export function brandSecret<T extends string>(value: T): BrandedSecret<T> {
  const wrapper: BrandedSecret<T> = Object.freeze({
    [SECRET_BRAND]: true as const,
    toString: () => '[redacted]' as const,
    toJSON: () => '[redacted]' as const,
    [Symbol.toPrimitive]: () => '[redacted]' as const,
  });
  SECRETS.set(wrapper, value);
  return wrapper;
}

/**
 * Reveal a branded secret. Callers must NOT pass the result back to event
 * emitters, response bodies, or stderr without explicit redaction. The
 * `unsafe`-prefixed name is intentional: greppable in code review, easy
 * to allowlist in lint rules, and hard to invoke by accident.
 *
 * 日本語
 * ブランド付き秘密の中身を取り出す。呼び出し側は、明示的に伏せ字化せずに結果を
 * イベント送出・応答ボディ・stderr に渡してはならない。`unsafe` という接頭辞は
 * 意図的なもので、コードレビューで grep しやすく、lint ルールの許可リストに載せやすく、
 * うっかり呼んでしまいにくい。
 */
export function unsafeRevealSecret<T extends string>(
  secret: BrandedSecret<T>,
): T {
  const value = SECRETS.get(secret);
  if (value === undefined) {
    // The earlier message claimed "secret has been GC-evicted", but a
    // `WeakMap` only evicts entries when the KEY object becomes
    // unreachable — and if that happened, the caller couldn't hold a
    // reference to pass in here. So the only path to `undefined` is
    // an argument that was never registered (e.g. forged structural
    // shape, mistakenly serialized + reparsed object that retained
    // the public surface but lost the WeakMap binding).
    //
    // 日本語
    // 以前のメッセージは「秘密が GC で追い出された」としていたが、`WeakMap` が
    // エントリーを追い出すのはキーのオブジェクトが到達不能になったときだけで、
    // その場合は呼び出し側がここに渡す参照を持てるはずがない。したがって `undefined`
    // になる唯一の経路は、一度も登録されていない引数（構造だけ偽造したもの、
    // シリアライズ→再パースで公開プロパティは残ったが WeakMap との結びつきを
    // 失ったオブジェクトなど）が渡された場合である。
    throw new Error(
      'unsafeRevealSecret: argument is not a BrandedSecret (was never registered, or its WeakMap binding was lost via serialization)',
    );
  }
  return value as T;
}

// 【補足】provider.start() の戻り値。IdP の device authorization 応答（RFC 8628 §3.2）を
// キャメルケースに写したもの。deviceCode / pkceVerifier は秘密なので BrandedSecret。
// userCode / verificationUri はユーザーに見せる値なので素の文字列。
export interface DeviceFlowStartResult {
  deviceCode: BrandedSecret<string>;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  /** RFC 8628 §3.2 `expires_in` (seconds). （RFC 8628 §3.2 の `expires_in`、単位は秒） */
  expiresIn: number;
  /** Initial polling interval in seconds. RFC 8628 default = 5. （初期ポーリング間隔、単位は秒。RFC 8628 の既定値は 5） */
  interval?: number;
  pkceVerifier?: BrandedSecret<string>;
}

// 【補足】provider.poll() の戻り値。`kind` で判別する判別共用体（discriminated union）で、
// Java の sealed interface + record に近い。switch (result.kind) で各ケースに型が絞り込まれる。
//   - pending: まだユーザーが認可していない → 次回ポーリングを予約
//   - slow_down: IdP からポーリングが速すぎると言われた → 間隔を広げる
//   - success: 認可された → persist() で認証情報を保存してから authorized に遷移
//   - error: 終了時エラー → errorKind 付きで error 状態へ
export type DeviceFlowPollResult =
  | { kind: 'pending' }
  | { kind: 'slow_down' }
  | {
      kind: 'success';
      /** The provider persists credentials and returns metadata for the
       *  `auth_device_flow_authorized` event. The registry passes its
       *  per-entry `cancelController.signal` so a slow disk I/O
       *  (NFS, encrypted volumes) honors `cancel()` / `dispose()`.
       *
       *  When `persist()` succeeds AND a cancel/dispose transitioned
       *  the entry mid-await, the registry FORCES the entry to
       *  `authorized` and keeps the on-disk credentials — the user
       *  already approved on the IdP page (RFC 8628 device_code is
       *  single-use), so the cancel race shouldn't waste their approval.
       *
       *  @remarks
       *  **Provider-author contract — `signal` MUST be honored.** The
       *  registry races this promise against `DEVICE_FLOW_PERSIST_TIMEOUT_MS`
       *  (currently 30s). A non-cooperative provider that ignores
       *  `signal` and later commits credentials anyway leaves the daemon
       *  in a split-brain state. The contract is: every fs / network
       *  call inside `persist` MUST take `signal` as input AND propagate
       *  it down to abortable primitives (`fs.writeFile`, `fetch`,
       *  etc.). `cacheQwenCredentials({signal})` in
       *  `qwenDeviceFlowProvider` is the canonical example.
       *
       *  日本語
       *  プロバイダーは認証情報を永続化し、`auth_device_flow_authorized` イベント用の
       *  メタデータを返す。レジストリはエントリーごとの `cancelController.signal` を渡すので、
       *  遅いディスク I/O（NFS、暗号化ボリューム）でも `cancel()` / `dispose()` に従える。
       *
       *  `persist()` が成功し、かつ await 中に cancel/dispose がエントリーの状態を変えた
       *  場合、レジストリはエントリーを強制的に `authorized` にし、ディスク上の認証情報を
       *  残す。ユーザーは既に IdP のページで承認しており（RFC 8628 の device_code は
       *  1 回限り）、キャンセルとの競合でその承認を無駄にすべきではないため。
       *
       *  注意（プロバイダー実装者への契約 — `signal` は必ず尊重すること）: レジストリは
       *  この Promise を `DEVICE_FLOW_PERSIST_TIMEOUT_MS`（現在 30 秒）と競争させる。
       *  `signal` を無視して後から認証情報を書き込むような非協調的なプロバイダーは、
       *  デーモンを分断状態（split-brain: 失敗と通知したのに実は保存済み）にする。
       *  契約: `persist` 内のすべての fs / ネットワーク呼び出しは `signal` を受け取り、
       *  中断可能な下位の処理（`fs.writeFile`, `fetch` など）まで伝播させること。
       *  `qwenDeviceFlowProvider` の `cacheQwenCredentials({signal})` が模範例。 */
      persist(opts: { signal: AbortSignal }): Promise<{
        expiresAt?: number;
        accountAlias?: string;
      }>;
    }
  | {
      kind: 'error';
      errorKind: DeviceFlowErrorKind;
      hint?: string;
    };

// 【補足】IdP ごとのデバイスフロー実装が満たすインターフェース（Strategy パターン）。
// レジストリはこれを通じてのみ IdP と通信し、HTTP の詳細は知らない。
// 現在の実装は qwen-device-flow-provider.ts の QwenOAuthDeviceFlowProvider クラスのみ。
export interface DeviceFlowProvider {
  readonly providerId: DeviceFlowProviderId;
  /**
   * Begin a device-authorization grant against the IdP. Same SSE-leak
   * sanitization rule as `poll()` applies to thrown error messages —
   * see `poll()` `@remarks` below.
   *
   * 日本語
   * IdP に対してデバイス認可グラントを開始する。投げるエラーメッセージには
   * `poll()` と同じ SSE 漏洩対策のサニタイズ規則が適用される（下の `poll()` の
   * `@remarks` を参照）。
   */
  start(opts: { signal: AbortSignal }): Promise<DeviceFlowStartResult>;
  /**
   * Poll the upstream IdP for the user's authorization decision. The
   * `signal` lets the registry abort an in-flight poll on `cancel()`
   * or `dispose()` so the daemon doesn't keep consuming `device_code`
   * quota after it's logically given up. Providers that pass `signal`
   * to their `fetch` get cleanest tear-down; those that ignore it
   * still see the post-`await` guard suppress the resolved frame.
   *
   * 日本語
   * ユーザーの認可結果を上流の IdP にポーリングで問い合わせる。`signal` により、
   * レジストリは `cancel()` や `dispose()` の際に実行中のポーリングを中断でき、
   * 論理的に諦めた後も `device_code` の割り当て（quota）を消費し続けることを防ぐ。
   * `signal` を `fetch` に渡すプロバイダーが最もきれいに後始末できる。無視する
   * プロバイダーでも、`await` 後のガードが解決済みの結果を握りつぶす。
   *
   * 注意（プロバイダー実装者への契約 — throw する前にサニタイズすること）:
   * レジストリの `runPollTick` の catch ブロックは `err.message` をそのまま
   * `auth_device_flow_failed` イベントの `hint` フィールドに転送し、それは SSE で
   * ワークスペースの全購読者に配信される（レジストリの終了エントリーにも保存される）。
   * `fetch` の失敗や上流のペイロードを素直に再 throw する素朴なプロバイダーは、
   * (a) IdP の応答ボディ全体（リバースプロキシや WAF の HTML エラーページは数百 KB に
   * なりうる）、(b) インフラの詳細（内部ホスト名、プロキシのバナー）、(c) 上流が
   * うっかり返した秘密情報、を漏らしてしまう。
   *
   * 新しいプロバイダーにとって同等に正しい 2 つの方法:
   *   1. **型付きの `error` 結果を返す** — `{ kind: 'error', errorKind, hint }` を、
   *      長さが限られた固定またはパターン化された hint で返す。構造化エラーの情報を
   *      失わないので、こちらが推奨。
   *   2. **throw するが、`Error.message` はサニタイズ済みにする** — throw する方が
   *      自然なら、IdP のボディ・バナー・秘密を含まない短い文で `Error` を作る。
   *      生の詳細は運用者の監査用に `writeStderrLine` で出し、throw する `message`
   *      は SSE に見える面として扱う。
   *
   * `qwenDeviceFlowProvider` が模範例。
   *
   * @remarks
   * **Provider-author contract — sanitize before throwing.** The
   * registry's `runPollTick` catch block forwards `err.message`
   * verbatim into the `auth_device_flow_failed` event's `hint`
   * field, which is workspace-broadcast over SSE to every subscriber
   * (and durably stored in the registry's terminal entry). A naive
   * provider that re-throws a `fetch` failure or upstream payload
   * untouched will leak: (a) full IdP response bodies (HTML error
   * pages from a reverse proxy / WAF can run into hundreds of
   * kilobytes), (b) infrastructure detail (internal hostnames, proxy
   * banners), (c) ANY embedded secret material the upstream
   * accidentally echoed.
   *
   * Two equally-correct paths for new providers:
   *   1. **Resolve to a typed `error` result** — return
   *      `{ kind: 'error', errorKind, hint }` with a *bounded
   *      static-or-pattern hint*. This is the preferred path; it
   *      keeps full structured-error fidelity and drops nothing.
   *   2. **Throw, but only with a sanitized `Error.message`** — if
   *      the implementation finds it more natural to throw,
   *      construct the thrown `Error` with a *short bounded sentence
   *      that contains no IdP body / banner / secret*. Send the raw
   *      detail through `writeStderrLine` for operator audit; the
   *      thrown `message` is the SSE-visible surface.
   *
   * `qwenDeviceFlowProvider` is the canonical example.
   */
  poll(
    state: {
      deviceCode: BrandedSecret<string>;
      pkceVerifier?: BrandedSecret<string>;
    },
    opts: { signal: AbortSignal },
  ): Promise<DeviceFlowPollResult>;
}

/** Public, redacted view of a flow returned by GET /workspace/auth/device-flow/:id. （GET /workspace/auth/device-flow/:id が返す、秘密を除いた公開ビュー） */
export interface DeviceFlowPublicView {
  deviceFlowId: string;
  providerId: DeviceFlowProviderId;
  status: DeviceFlowStatus;
  errorKind?: DeviceFlowErrorKind;
  hint?: string;
  /** Pending only: redisplayed on reconnect so the SDK can re-render the
   *  user_code prompt without persisting it client-side. Terminal entries
   *  drop these.
   *  （pending のときのみ: 再接続時に再表示し、SDK がクライアント側に保存しなくても
   *  user_code の案内を描き直せるようにする。終了状態のエントリーではこれらを省く） */
  userCode?: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  expiresAt?: number;
  intervalMs?: number;
  lastPolledAt?: number;
  createdAt: number;
  initiatorClientId?: string;
}

/** Outbound event-payload shapes (mirrors SDK `DaemonAuth*` data types). （外向きイベントのペイロード形状。SDK の `DaemonAuth*` データ型と対応する） */
export type DeviceFlowEventEmission =
  | {
      type: 'started';
      data: {
        deviceFlowId: string;
        providerId: DeviceFlowProviderId;
        expiresAt: number;
      };
    }
  | { type: 'throttled'; data: { deviceFlowId: string; intervalMs: number } }
  | {
      type: 'authorized';
      data: {
        deviceFlowId: string;
        providerId: DeviceFlowProviderId;
        expiresAt?: number;
        accountAlias?: string;
      };
    }
  | {
      type: 'failed';
      data: {
        deviceFlowId: string;
        errorKind: DeviceFlowErrorKind;
        hint?: string;
      };
    }
  | { type: 'cancelled'; data: { deviceFlowId: string } };

// 【補足】レジストリからイベントを外へ流すための出口。実装は
// packages/cli/src/serve/server/device-flow-registry.ts で、ワークスペースの
// イベントバス（SSE）に `auth_device_flow_*` イベントとして配信する【推測】。
export interface DeviceFlowEventSink {
  /** Best-effort fan-out. The sink swallows its own internal errors so a
   *  misbehaving subscriber can't poison the registry's state machine.
   *  （ベストエフォートの一斉配信。シンクは自身の内部エラーを握りつぶすので、
   *  行儀の悪い購読者がレジストリの状態機械を壊すことはない） */
  publish(emission: DeviceFlowEventEmission, originatorClientId?: string): void;
}

// 【補足】運用者向けの監査ログ（stderr）の出口。省略可能で、未指定なら監査記録はしない。
export interface DeviceFlowAuditSink {
  /** Structured stderr audit breadcrumb for operator visibility. （運用者が確認できるよう stderr に出す構造化された監査記録） */
  record(line: {
    deviceFlowId: string;
    providerId: DeviceFlowProviderId;
    clientId?: string;
    status: 'started' | 'authorized' | 'failed' | 'cancelled' | 'expired';
    errorKind?: DeviceFlowErrorKind;
    expiresInMs?: number;
    /** Free-form audit detail. Used by the C4 lost-success rollback
     *  path to capture rollback failures without polluting the
     *  user-facing event hint.
     *  （自由形式の監査詳細。C4 の「成功の取りこぼし」ロールバック経路で、
     *  ユーザー向けイベントの hint を汚さずにロールバック失敗を記録するのに使う） */
    hint?: string;
  }): void;
}

// 【補足】レジストリ内部で保持するフロー 1 件分の状態（外部には toPublicView() で
// 秘密を除いた形だけを出す）。byId と byProvider の 2 つの Map から同じオブジェクトを参照する。
interface DeviceFlowEntry {
  deviceFlowId: string;
  providerId: DeviceFlowProviderId;
  deviceCode?: BrandedSecret<string>;
  pkceVerifier?: BrandedSecret<string>;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  intervalMs: number;
  expiresAt: number;
  status: DeviceFlowStatus;
  errorKind?: DeviceFlowErrorKind;
  hint?: string;
  initiatorClientId?: string;
  /**
   * Most-recent client id observed on a take-over POST (per-provider
   * singleton). Initially `undefined`; populated only when a second
   * caller's `initiatorClientId` differs from `entry.initiatorClientId`.
   * Surfaced through the audit trail so incident response can see
   * "client A started this flow, client B took it over at 12:34".
   * Event-routing still uses the original `initiatorClientId` (events
   * are workspace-broadcast; changing it mid-flow would break SDK
   * reducers that key on it).
   *
   * 日本語
   * 引き継ぎ（take-over）の POST で最後に観測したクライアント ID（プロバイダーごとの
   * シングルトン）。初期値は `undefined` で、2 人目の呼び出し元の `initiatorClientId`
   * が `entry.initiatorClientId` と異なる場合にのみ設定される。監査ログに出すことで、
   * インシデント対応時に「クライアント A がこのフローを開始し、12:34 にクライアント B
   * が引き継いだ」と分かる。イベントの宛先決定には元の `initiatorClientId` を使い続ける
   * （イベントはワークスペース全体に配信され、途中で変えるとそれをキーにする SDK の
   * reducer が壊れるため）。
   */
  lastOriginatorClientId?: string;
  lastPolledAt?: number;
  createdAt: number;
  terminalAt?: number;
  pollHandle?: ReturnType<typeof setTimeout>;
  cancelController: AbortController;
  /**
   * `true` while `provider.persist()` is awaiting on disk I/O. While
   * set, `cancel()` and the sweeper SKIP transitioning + emitting —
   * only the persist resolution finalizes the terminal state. This
   * prevents the UX trap where subscribers would see
   * `auth_device_flow_cancelled` followed by
   * `auth_device_flow_authorized` for the same flow.
   *
   * 日本語
   * `provider.persist()` がディスク I/O を待っている間は `true`。この間 `cancel()` と
   * スイーパーは状態遷移とイベント送出を行わず、persist の完了処理だけが終了状態を
   * 確定させる。同じフローについて購読者が `auth_device_flow_cancelled` の後に
   * `auth_device_flow_authorized` を受け取ってしまう、という UX 上の罠を防ぐ。
   */
  persistInFlight?: boolean;
  /**
   * Set by `cancel()` if it ran while `persistInFlight === true`. The
   * persist resolution branch reads this to decide which terminal
   * event to emit:
   *   - persist succeeded → `authorized` (IdP approval wins)
   *   - persist failed (incl. abort fired by `cancel()`) → `cancelled`
   *     (the cancel got its way; no credentials on disk)
   *
   * 日本語
   * `persistInFlight === true` の間に `cancel()` が呼ばれたら設定される。persist の
   * 完了処理はこれを見て、どの終了イベントを出すかを決める:
   *   - persist 成功 → `authorized`（IdP での承認を優先）
   *   - persist 失敗（`cancel()` による中断も含む）→ `cancelled`
   *     （キャンセルが通った。ディスクに認証情報は無い）
   */
  cancelRequestedDuringPersist?: boolean;
  /**
   * Client id of the SDK caller that invoked `cancel()` (via
   * `DELETE /workspace/auth/device-flow/:id`'s `X-Qwen-Client-Id`).
   * Stamped only on the persist-defer path so the persist resolution
   * branch can attribute the cancel back to the actual canceller,
   * not the original initiator.
   *
   * 日本語
   * `cancel()` を呼んだ SDK 呼び出し元のクライアント ID（`DELETE
   * /workspace/auth/device-flow/:id` の `X-Qwen-Client-Id` ヘッダー由来）。
   * persist 待ちで遅延する経路でのみ記録され、persist 完了時に「元の開始者」では
   * なく「実際にキャンセルした人」にキャンセルを帰属させるために使う。
   */
  cancellerClientId?: string;
  /**
   * First-writer-wins flag. Set the moment ANY `cancel()` call drives
   * this entry into `cancelRequestedDuringPersist` — including the
   * anonymous case where `cancellerClientId` stays `undefined`. The
   * flag is decoupled from `cancellerClientId` because the latter
   * being `undefined` means both "no canceller yet" AND "anonymous
   * canceller" — using it as the gate would let a later identified
   * canceller silently overwrite an earlier anonymous one.
   *
   * 日本語
   * 「最初に書いた者が勝つ」ためのフラグ。いずれかの `cancel()` 呼び出しがこの
   * エントリーを `cancelRequestedDuringPersist` 状態にした瞬間に設定される
   * （`cancellerClientId` が `undefined` のままの匿名ケースも含む）。
   * `cancellerClientId` とは分けてある。`undefined` が「まだキャンセルした人がいない」
   * と「匿名でキャンセルされた」の両方を意味してしまうため、それを判定に使うと、
   * 後から来た身元の分かるキャンセル者が先の匿名キャンセル者を黙って上書きしてしまう。
   */
  cancellerRecorded?: boolean;
}

// 【補足】DeviceFlowRegistry のコンストラクタに渡す依存関係（DI）。時計やタイマーを
// 差し替えられるようにしてあり、テストでは vi.useFakeTimers() を使わずに
// 決定的に時間を進められる。Java のコンストラクタインジェクションと同じ考え方。
export interface DeviceFlowRegistryDeps {
  events: DeviceFlowEventSink;
  audit?: DeviceFlowAuditSink;
  /** Provider lookup. Tests stub a fake provider; production wires the
   *  Qwen-OAuth implementation.
   *  （プロバイダーの検索。テストでは偽のプロバイダーを差し込み、本番では
   *  Qwen-OAuth 実装を接続する） */
  resolveProvider(
    providerId: DeviceFlowProviderId,
  ): DeviceFlowProvider | undefined;
  /** Inject a clock for deterministic tests. Defaults to `Date.now`. （決定的なテストのために時計を注入する。既定は `Date.now`） */
  now?: () => number;
  /** Inject a scheduler. Defaults to `setTimeout`. （スケジューラを注入する。既定は `setTimeout`） */
  schedule?: (ms: number, cb: () => void) => ReturnType<typeof setTimeout>;
  /** Inject a sweeper interval. Defaults to `setInterval`. （スイーパー用の周期タイマーを注入する。既定は `setInterval`） */
  scheduleInterval?: (
    ms: number,
    cb: () => void,
  ) => ReturnType<typeof setInterval>;
  clearScheduled?: (handle: ReturnType<typeof setTimeout>) => void;
  clearScheduledInterval?: (handle: ReturnType<typeof setInterval>) => void;
}

export interface DeviceFlowStartParams {
  providerId: DeviceFlowProviderId;
  initiatorClientId?: string;
}

/**
 * Thrown when `DeviceFlowRegistry.start()` cannot resolve a
 * `DeviceFlowProvider` for the supplied `providerId`.
 *
 * **Reachability:** the route layer (`server.ts`) already screens
 * unknown ids against the runtime provider map and returns
 * `400 invalid_request` BEFORE reaching the registry — so this error
 * is reachable only on a daemon-internal invariant violation (declared
 * but not registered provider).
 *
 * 日本語
 * `DeviceFlowRegistry.start()` が、指定された `providerId` に対応する
 * `DeviceFlowProvider` を解決できなかったときに投げられる。
 *
 * **到達可能性:** ルート層（`server.ts`）は既に未知の ID を実行時のプロバイダー
 * マップと照合し、レジストリに届く前に `400 invalid_request` を返す。そのため
 * このエラーに到達するのは、デーモン内部の不変条件違反（宣言はされているが
 * 登録されていないプロバイダー）の場合だけ。
 */
export class UnsupportedDeviceFlowProviderError extends Error {
  readonly code = 'unsupported_provider';
  constructor(providerId: string) {
    super(
      `Unsupported device-flow provider (internal: declared but not registered): ${providerId}`,
    );
    this.name = 'UnsupportedDeviceFlowProviderError';
  }
}

// 【補足】以下 2 つのエラークラスは `code` プロパティを持ち、ルート層
// （routes/workspace-auth.ts など）が HTTP ステータスへ写像するのに使う。
// - TooManyActiveDeviceFlowsError: 同時実行上限（MAX_CONCURRENT）超過
// - UpstreamDeviceFlowError: IdP 側の失敗（start のタイムアウトなど）→ 502 upstream_error
export class TooManyActiveDeviceFlowsError extends Error {
  readonly code = 'too_many_active_flows';
  constructor() {
    super(
      `Too many active device-flow attempts. Cancel one of the existing ` +
        `flows or wait for them to expire.`,
    );
    this.name = 'TooManyActiveDeviceFlowsError';
  }
}

export class UpstreamDeviceFlowError extends Error {
  readonly code = 'upstream_error';
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamDeviceFlowError';
  }
}

/**
 * Sentinel error raised by `runPollTick`'s own `Promise.race` timer when
 * `provider.poll()` exceeds `DEVICE_FLOW_POLL_TIMEOUT_MS`. Lets the
 * catch block differentiate a registry-side timeout from a real provider
 * throw so the audit trail is accurate.
 *
 * Exported only because the test file needs to construct it. Providers
 * MUST NOT throw this type — the registry uses the `_isRegistryTimeout`
 * runtime brand (NOT `instanceof`) to gate `pollTimedOut`, so a
 * provider-thrown instance routes through the generic provider-throw
 * audit path.
 *
 * 日本語
 * `provider.poll()` が `DEVICE_FLOW_POLL_TIMEOUT_MS` を超えたときに、`runPollTick`
 * 自身の `Promise.race` タイマーが投げる番兵（sentinel）エラー。catch ブロックが
 * 「レジストリ側のタイムアウト」と「プロバイダーが本当に投げた例外」を区別できるので、
 * 監査ログが正確になる。
 *
 * export しているのはテストファイルが生成する必要があるためだけ。プロバイダーは
 * この型を投げてはならない。レジストリは `pollTimedOut` の判定に `instanceof` ではなく
 * 実行時ブランド `_isRegistryTimeout` を使うので、プロバイダーが投げたインスタンスは
 * 通常の「プロバイダー例外」の監査経路に流れる。
 */
export class DeviceFlowPollTimeoutError extends Error {
  readonly code = 'poll_timeout';
  readonly timeoutMs: number;
  /**
   * Runtime brand the registry sets ONLY on instances it constructed
   * inside its own timer callback. Default `false` for any
   * `new DeviceFlowPollTimeoutError(...)` call from outside the registry
   * — prevents a provider from spoofing the timeout signal.
   *
   * 日本語
   * レジストリが自分のタイマーコールバック内で生成したインスタンスにだけ設定する
   * 実行時ブランド。レジストリ外からの `new DeviceFlowPollTimeoutError(...)` では
   * 既定の `false` のままなので、プロバイダーがタイムアウト信号を偽装できない。
   */
  readonly _isRegistryTimeout: boolean = false;
  constructor(timeoutMs: number) {
    super(`device-flow poll timeout after ${timeoutMs}ms`);
    this.name = 'DeviceFlowPollTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Internal-only constructor: build a `DeviceFlowPollTimeoutError` whose
 * `_isRegistryTimeout` brand is `true`. The only call site is the
 * registry's own race-timer callback. Keeping this as a separate
 * unexported function (vs. a constructor flag) makes it grep-easy to
 * audit "every place we mint a real timeout error" while the public
 * `new DeviceFlowPollTimeoutError(ms)` path stays brand-`false`.
 *
 * 日本語
 * 内部専用のコンストラクタ: `_isRegistryTimeout` ブランドが `true` の
 * `DeviceFlowPollTimeoutError` を作る。呼び出し元はレジストリ自身の race タイマーの
 * コールバックだけ。コンストラクタのフラグにせず export しない別関数にしてあるのは、
 * 「本物のタイムアウトエラーを作る全箇所」を grep で監査しやすくするため。公開の
 * `new DeviceFlowPollTimeoutError(ms)` 経路はブランドが `false` のまま。
 */
function makeRegistryPollTimeoutError(
  timeoutMs: number,
): DeviceFlowPollTimeoutError {
  const err = new DeviceFlowPollTimeoutError(timeoutMs);
  // The brand is declared `readonly` for callers; this assignment is
  // the registry's privileged construction site.
  // （ブランドは呼び出し側には `readonly` と宣言されているが、ここはレジストリの
  // 特権的な生成箇所なので、型アサーションで readonly を外して代入している）
  (err as { _isRegistryTimeout: boolean })._isRegistryTimeout = true;
  return err;
}

/**
 * Typed accessors for parking the `DeviceFlowRegistry` on
 * `express.Application['locals']`. Without typed setter/getter,
 * a typo in either site would compile cleanly and the dispose call
 * would silently no-op, leaving polling timers hanging.
 *
 * 日本語
 * `DeviceFlowRegistry` を `express.Application['locals']` に置いておくための型付き
 * アクセサ。型付きの setter/getter が無いと、どちらかのキー名を打ち間違えても
 * コンパイルが通ってしまい、dispose 呼び出しが黙って何もしなくなり、ポーリング
 * タイマーが残り続ける。
 */
const DEVICE_FLOW_REGISTRY_LOCAL = 'deviceFlowRegistry' as const;

interface DeviceFlowAppLocals {
  [DEVICE_FLOW_REGISTRY_LOCAL]?: DeviceFlowRegistry;
}

export function setDeviceFlowRegistry(
  app: { locals: Record<string, unknown> },
  registry: DeviceFlowRegistry,
): void {
  (app.locals as DeviceFlowAppLocals)[DEVICE_FLOW_REGISTRY_LOCAL] = registry;
}

export function getDeviceFlowRegistry(app: {
  locals: Record<string, unknown>;
}): DeviceFlowRegistry | undefined {
  return (app.locals as DeviceFlowAppLocals)[DEVICE_FLOW_REGISTRY_LOCAL];
}

/**
 * In-memory device-flow state holder. Single instance per daemon.
 *
 * Lifecycle: `runQwenServe` constructs one, hands it to `createServeApp`,
 * and calls `dispose()` during shutdown drain so every pending poll timer
 * is cancelled before the process exits.
 *
 * 日本語
 * デバイスフローの状態をメモリ上に保持するクラス。デーモンごとに 1 インスタンス。
 *
 * ライフサイクル: `runQwenServe` が 1 つ生成して `createServeApp` に渡し、
 * シャットダウン時のドレイン（後始末）中に `dispose()` を呼んで、プロセス終了前に
 * 保留中のポーリングタイマーをすべて取り消す。
 *
 * 【補足】処理の流れ:
 *   1. start(): provider.start() で IdP からユーザーコード等を取得 → エントリー作成
 *      → `started` イベント → 最初のポーリングを schedule
 *   2. タイマー発火ごとに runPollTick(): provider.poll() を呼び、結果に応じて
 *      再スケジュール / slow_down で間隔拡大 / 成功なら persist() / エラーなら終了
 *   3. cancel() や sweep()（期限切れ検出）でも終了状態に遷移
 *   4. 終了状態のエントリーは TERMINAL_GRACE_MS 経過後に sweep() が削除
 * Node.js はシングルスレッドなのでロックは不要だが、await をまたぐと他の処理が
 * 割り込むため、await の後で「状態がまだ pending か」等を再確認するガードが随所にある。
 */
export class DeviceFlowRegistry {
  // 【補足】フロー ID → エントリー と、プロバイダー ID → エントリー の 2 つの索引。
  // byProvider は「プロバイダーごとに 1 フロー」というシングルトン制約の実現に使う。
  private readonly byId = new Map<string, DeviceFlowEntry>();
  private readonly byProvider = new Map<
    DeviceFlowProviderId,
    DeviceFlowEntry
  >();
  /**
   * Coalesces concurrent `start()` calls for the same `providerId`. Two
   * SDK clients posting `POST /workspace/auth/device-flow` in parallel
   * would otherwise both pass the "no existing pending entry" check,
   * each call `provider.start()` (a real IdP round-trip), and one's
   * write to `byProvider` would clobber the other — leaving an orphan
   * `byId` entry with a still-running poll timer that consumes IdP
   * quota for nothing. Mirrors `SharedTokenManager`'s in-flight refresh
   * coalescing pattern.
   *
   * 日本語
   * 同じ `providerId` に対する並行した `start()` 呼び出しを 1 つにまとめる
   * （coalesce）。2 つの SDK クライアントが同時に `POST /workspace/auth/device-flow`
   * を送ると、どちらも「pending のエントリーは無い」チェックを通過し、それぞれ
   * `provider.start()`（実際の IdP との往復）を呼び、一方の `byProvider` への書き込みが
   * 他方を上書きしてしまう。その結果、ポーリングタイマーが動き続ける孤立した `byId`
   * エントリーが残り、無駄に IdP の割り当てを消費する。`SharedTokenManager` の
   * 「実行中のリフレッシュをまとめる」パターンと同じ。
   */
  private readonly inFlightStarts = new Map<
    DeviceFlowProviderId,
    Promise<{ view: DeviceFlowPublicView; attached: boolean }>
  >();
  private sweeperHandle?: ReturnType<typeof setInterval>;
  private disposed = false;
  private readonly now: () => number;
  private readonly schedule: (
    ms: number,
    cb: () => void,
  ) => ReturnType<typeof setTimeout>;
  private readonly scheduleInterval: (
    ms: number,
    cb: () => void,
  ) => ReturnType<typeof setInterval>;
  private readonly clearScheduled: (
    handle: ReturnType<typeof setTimeout>,
  ) => void;
  private readonly clearScheduledInterval: (
    handle: ReturnType<typeof setInterval>,
  ) => void;

  constructor(private readonly deps: DeviceFlowRegistryDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.schedule = deps.schedule ?? ((ms, cb) => setTimeout(cb, ms));
    this.scheduleInterval =
      deps.scheduleInterval ?? ((ms, cb) => setInterval(cb, ms));
    this.clearScheduled = deps.clearScheduled ?? ((h) => clearTimeout(h));
    this.clearScheduledInterval =
      deps.clearScheduledInterval ?? ((h) => clearInterval(h));
    // Sweeper is best-effort GC; never block process exit waiting for it.
    // （スイーパーはベストエフォートのガベージコレクション。これを待って
    // プロセス終了が妨げられてはならない）
    // 【補足】タイマーの unref() は「このタイマーだけが残っているならイベントループを
    // 生かし続けない」という Node.js の機能。テスト用の注入タイマーには unref が
    // 無い可能性があるので typeof で存在確認してから呼んでいる。
    this.sweeperHandle = this.scheduleInterval(
      DEVICE_FLOW_SWEEP_INTERVAL_MS,
      () => this.sweep(),
    );
    if (
      this.sweeperHandle &&
      typeof (this.sweeperHandle as { unref?: () => void }).unref === 'function'
    ) {
      (this.sweeperHandle as unknown as { unref(): void }).unref();
    }
  }

  /**
   * Start a new device flow OR — under per-provider singleton semantics —
   * return the existing pending entry (`attached: true`). The take-over
   * branch deliberately does NOT re-call `provider.start()`; making the
   * second POST a no-op (rather than a fresh IdP request) is the property
   * that lets a reconnecting SDK pick up an in-flight login without
   * burning IdP quota.
   *
   * 日本語
   * 新しいデバイスフローを開始する。あるいは（プロバイダーごとのシングルトンの
   * 意味論に従い）既存の pending エントリーを返す（`attached: true`）。引き継ぎの分岐では
   * 意図的に `provider.start()` を再度呼ばない。2 回目の POST を新しい IdP リクエストでは
   * なく何もしない操作にすることで、再接続した SDK が IdP の割り当てを消費せずに
   * 進行中のログインを引き継げる。
   *
   * 【補足】呼び出し元: routes/workspace-auth.ts の POST ハンドラと acp-http/dispatch.ts。
   * 戻り値の view は秘密を含まない公開ビュー、attached は「既存フローに相乗りしたか」。
   */
  async start(
    params: DeviceFlowStartParams,
  ): Promise<{ view: DeviceFlowPublicView; attached: boolean }> {
    if (this.disposed) {
      throw new Error('DeviceFlowRegistry disposed');
    }
    const provider = this.deps.resolveProvider(params.providerId);
    if (!provider) {
      throw new UnsupportedDeviceFlowProviderError(params.providerId);
    }
    // Fast-path: an existing pending entry → idempotent take-over.
    // （高速経路: 既存の pending エントリーがあれば冪等に引き継ぐ）
    const existing = this.byProvider.get(params.providerId);
    if (existing && existing.status === 'pending') {
      this.recordTakeover(existing, params.initiatorClientId);
      return { view: toPublicView(existing), attached: true };
    }
    // Coalesce concurrent fresh starts for the same providerId.
    // （同じ providerId に対する並行した新規開始を 1 つにまとめる）
    const inFlight = this.inFlightStarts.get(params.providerId);
    if (inFlight) {
      const result = await inFlight;
      // The first start created an entry; this caller is a take-over of
      // the just-created flow (NOT a fresh IdP request). Recompute the
      // shape so the second caller's `attached: true` is honest, and
      // stamp the take-over on `lastOriginatorClientId` for audit.
      //
      // 日本語
      // 最初の start がエントリーを作成済み。この呼び出し元は作られたばかりのフローの
      // 引き継ぎ（新しい IdP リクエストではない）。2 番目の呼び出し元に返す
      // `attached: true` が正しくなるよう結果を組み立て直し、監査用に引き継ぎを
      // `lastOriginatorClientId` に記録する。
      const justCreated = this.byProvider.get(params.providerId);
      if (justCreated) {
        this.recordTakeover(justCreated, params.initiatorClientId);
      }
      return { view: result.view, attached: true };
    }
    if (this.countActive() >= DEVICE_FLOW_MAX_CONCURRENT) {
      throw new TooManyActiveDeviceFlowsError();
    }
    const promise = this.doStart(params, provider);
    this.inFlightStarts.set(params.providerId, promise);
    try {
      return await promise;
    } finally {
      // Whether `doStart` resolved or rejected, the in-flight slot
      // releases so a follow-up caller observes the freshly-installed
      // entry (or, on reject, can try again from scratch).
      // （`doStart` が成功しても失敗しても実行中スロットを解放する。これにより
      // 後続の呼び出し元は新しく登録されたエントリーを見られる。失敗時は最初から
      // やり直せる）
      if (this.inFlightStarts.get(params.providerId) === promise) {
        this.inFlightStarts.delete(params.providerId);
      }
    }
  }

  private async doStart(
    params: DeviceFlowStartParams,
    provider: DeviceFlowProvider,
  ): Promise<{ view: DeviceFlowPublicView; attached: boolean }> {
    const cancelController = new AbortController();
    // Bound `provider.start()` with an authoritative registry-side
    // timeout via `Promise.race`. A provider that ignores the signal
    // would otherwise leave the `await` hanging forever, pinning the
    // `inFlightStarts` slot until daemon restart. The abort still lets
    // cooperative providers tear down their in-flight `fetch`.
    //
    // 日本語
    // `provider.start()` を、`Promise.race` 相当のレジストリ側の確実なタイムアウトで
    // 制限する。シグナルを無視するプロバイダーだと `await` が永遠に止まり、デーモン
    // 再起動まで `inFlightStarts` のスロットが占有されてしまう。abort（中断）は、
    // 協調的なプロバイダーが実行中の `fetch` を後始末できるようにするためのもの。
    // 【補足】ここでは Promise.race の代わりに、resolve/reject を
    // 「タイマー」と「provider.start()」の両方に渡す new Promise を使っている。
    // 先に呼ばれた方が勝ち、後から呼ばれた resolve/reject は無視される。
    let startResult: DeviceFlowStartResult;
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      startResult = await new Promise<DeviceFlowStartResult>(
        (resolve, reject) => {
          startTimer = this.schedule(DEVICE_FLOW_START_TIMEOUT_MS, () => {
            try {
              cancelController.abort(new Error('device-flow start timeout'));
            } catch {
              // best-effort
              // （ベストエフォート）
            }
            // Reject with `UpstreamDeviceFlowError` so the route
            // layer maps to `502 upstream_error`.
            // （`UpstreamDeviceFlowError` で reject し、ルート層が
            // `502 upstream_error` に写像できるようにする）
            reject(
              new UpstreamDeviceFlowError(
                'device-flow start timeout (upstream IdP unresponsive)',
              ),
            );
          });
          provider
            .start({ signal: cancelController.signal })
            .then(resolve, reject);
        },
      );
    } finally {
      if (startTimer !== undefined) this.clearScheduled(startTimer);
    }
    // dispose() may have run while we awaited `provider.start()`.
    // Bail out to avoid leaving an orphan entry that never transitions.
    // （`provider.start()` を待っている間に dispose() が走った可能性がある。
    // 状態遷移しない孤立エントリーを残さないよう、ここで中断する）
    if (this.disposed) {
      throw new Error('DeviceFlowRegistry disposed during start');
    }
    // Validate `expiresIn`: reject non-finite-positive values and
    // fall back to 600s. Clamp to [MIN, MAX] so a malformed IdP
    // can't pin the singleton indefinitely or expire before the
    // first poll fires.
    //
    // 日本語
    // `expiresIn` を検証する: 有限の正数でなければ 600 秒にフォールバックする。
    // [MIN, MAX] に切り詰めて、不正な IdP がシングルトンを無期限に占有したり、
    // 最初のポーリング前に期限切れになったりしないようにする。
    const expiresInSec =
      Number.isFinite(startResult.expiresIn) && startResult.expiresIn > 0
        ? Math.min(
            DEVICE_FLOW_MAX_EXPIRES_IN_SEC,
            Math.max(DEVICE_FLOW_MIN_EXPIRES_IN_SEC, startResult.expiresIn),
          )
        : 600;
    const expiresAt = this.now() + expiresInSec * 1000;
    // Same defense for `interval`: reject non-finite-positive values
    // (default 5s per RFC 8628). Clamp upper bound at
    // `DEVICE_FLOW_MAX_INTERVAL_MS` so the poll fires within a
    // reasonable window regardless of upstream input.
    //
    // 日本語
    // `interval` にも同じ防御: 有限の正数でなければ拒否する（RFC 8628 に従い既定 5 秒）。
    // 上限を `DEVICE_FLOW_MAX_INTERVAL_MS` で切り詰め、上流の入力に関係なく妥当な
    // 時間内にポーリングが発火するようにする（下限は 1 秒）。
    const intervalSec =
      Number.isFinite(startResult.interval) &&
      (startResult.interval as number) > 0
        ? (startResult.interval as number)
        : DEVICE_FLOW_DEFAULT_INTERVAL_MS / 1000;
    const intervalMs = Math.min(
      DEVICE_FLOW_MAX_INTERVAL_MS,
      Math.max(1_000, intervalSec * 1000),
    );
    const entry: DeviceFlowEntry = {
      deviceFlowId: randomUUID(),
      providerId: params.providerId,
      deviceCode: startResult.deviceCode,
      pkceVerifier: startResult.pkceVerifier,
      userCode: startResult.userCode,
      verificationUri: startResult.verificationUri,
      verificationUriComplete: startResult.verificationUriComplete,
      intervalMs,
      expiresAt,
      status: 'pending',
      initiatorClientId: params.initiatorClientId,
      createdAt: this.now(),
      cancelController,
    };
    // 【補足】両方の索引に登録 → `started` イベント配信 → 監査記録 → 最初のポーリング予約。
    // 以降は schedulePoll()/runPollTick() のタイマー駆動ループで状態が進む。
    this.byId.set(entry.deviceFlowId, entry);
    this.byProvider.set(entry.providerId, entry);
    this.deps.events.publish(
      {
        type: 'started',
        data: {
          deviceFlowId: entry.deviceFlowId,
          providerId: entry.providerId,
          expiresAt: entry.expiresAt,
        },
      },
      entry.initiatorClientId,
    );
    this.deps.audit?.record({
      deviceFlowId: entry.deviceFlowId,
      providerId: entry.providerId,
      clientId: entry.initiatorClientId,
      status: 'started',
      expiresInMs: entry.expiresAt - this.now(),
    });
    this.schedulePoll(entry, provider);
    return { view: toPublicView(entry), attached: false };
  }

  // 【補足】GET /workspace/auth/device-flow/:id 用。未知の ID なら undefined（ルート層で 404）。
  get(deviceFlowId: string): DeviceFlowPublicView | undefined {
    const entry = this.byId.get(deviceFlowId);
    if (!entry) return undefined;
    return toPublicView(entry);
  }

  /**
   * Cancel a pending flow. Idempotent on terminal entries (returns
   * `{ alreadyTerminal: true }` and does NOT re-emit `cancelled` —
   * RFC 7231 §4.3.5: DELETE may still be a 204 even when nothing was
   * removed). Returns `undefined` for unknown ids so the route layer
   * can map it to 404.
   *
   * 日本語
   * pending のフローをキャンセルする。終了状態のエントリーに対しては冪等
   * （`{ alreadyTerminal: true }` を返し、`cancelled` を再送しない。RFC 7231 §4.3.5:
   * 何も削除しなくても DELETE は 204 でよい）。未知の ID には `undefined` を返し、
   * ルート層が 404 に写像できるようにする。
   */
  cancel(
    deviceFlowId: string,
    cancellerClientId?: string,
  ): { alreadyTerminal: boolean } | undefined {
    const entry = this.byId.get(deviceFlowId);
    if (!entry) return undefined;
    // If `provider.persist()` is currently in flight, DEFER the
    // transition + event emission to the persist resolution branch.
    // Aborting the signal still gives `fs.writeFile` a chance to
    // short-circuit; the persist resolution reads
    // `cancelRequestedDuringPersist` to decide the terminal state.
    //
    // 日本語
    // `provider.persist()` の実行中なら、状態遷移とイベント送出は persist の完了処理に
    // 先送りする。シグナルを abort すれば `fs.writeFile` が途中で打ち切られる可能性は
    // あり、persist の完了処理が `cancelRequestedDuringPersist` を見て終了状態を決める。
    if (entry.persistInFlight) {
      entry.cancelRequestedDuringPersist = true;
      // Stash the canceller's client id so the persist resolution
      // branch can attribute the cancel correctly. First-writer-wins:
      // the gate is `cancellerRecorded` (not `cancellerClientId ===
      // undefined`) so an anonymous first canceller still blocks later
      // writers.
      //
      // 日本語
      // persist の完了処理がキャンセルを正しく帰属できるよう、キャンセルした人の
      // クライアント ID を退避しておく。最初に書いた者が勝つ: 判定には
      // `cancellerClientId === undefined` ではなく `cancellerRecorded` を使うので、
      // 最初のキャンセル者が匿名でも後続の書き込みを防げる。
      if (!entry.cancellerRecorded) {
        entry.cancellerRecorded = true;
        if (cancellerClientId) {
          entry.cancellerClientId = cancellerClientId;
        }
      }
      try {
        entry.cancelController.abort(new Error('cancel during persist'));
      } catch {
        // best-effort
        // （ベストエフォート）
      }
      // Audit the deferred cancel so operators can correlate.
      // （先送りしたキャンセルも監査ログに残し、運用者が後で突き合わせられるようにする）
      this.deps.audit?.record({
        deviceFlowId: entry.deviceFlowId,
        providerId: entry.providerId,
        clientId: cancellerClientId,
        status: 'cancelled',
        hint: 'deferred (persist in flight; final state decided by persist resolution)',
      });
      return { alreadyTerminal: false };
    }
    if (!this.transitionTerminal(entry, 'cancelled')) {
      return { alreadyTerminal: true };
    }
    this.deps.events.publish(
      {
        type: 'cancelled',
        data: { deviceFlowId: entry.deviceFlowId },
      },
      cancellerClientId,
    );
    this.deps.audit?.record({
      deviceFlowId: entry.deviceFlowId,
      providerId: entry.providerId,
      clientId: cancellerClientId,
      status: 'cancelled',
    });
    return { alreadyTerminal: false };
  }

  /**
   * Active = pending entries already installed in `byProvider` PLUS
   * in-flight starts that haven't yet completed `provider.start()`.
   * Terminal entries in grace don't count toward the cap. Including
   * `inFlightStarts.size` prevents concurrent starts for distinct
   * providers from bypassing the workspace-wide cap.
   *
   * 日本語
   * 「有効な」フロー = `byProvider` に登録済みの pending エントリー + まだ
   * `provider.start()` が完了していない実行中の開始処理。猶予期間中の終了エントリーは
   * 上限に数えない。`inFlightStarts.size` を含めることで、異なるプロバイダーへの
   * 並行開始がワークスペース全体の上限をすり抜けるのを防ぐ。
   */
  private countActive(): number {
    let n = 0;
    for (const entry of this.byProvider.values()) {
      if (entry.status === 'pending') n += 1;
    }
    return n + this.inFlightStarts.size;
  }

  // 【補足】次のポーリングを intervalMs 後に予約する。pending でない・device_code が
  // 既に破棄済み・dispose 済みのいずれかなら何もしない（ループの終了条件）。
  private schedulePoll(entry: DeviceFlowEntry, provider: DeviceFlowProvider) {
    if (entry.status !== 'pending') return;
    if (entry.deviceCode === undefined) return;
    if (this.disposed) return;
    entry.pollHandle = this.schedule(entry.intervalMs, () => {
      // Fire-and-forget; the poll handler does its own error containment.
      // （投げっぱなし。ポーリング処理は自分でエラーを封じ込める）
      // 【補足】`void` は戻り値の Promise を意図的に無視することを示す
      // （no-floating-promises lint 対策）。
      void this.runPollTick(entry, provider);
    });
    if (
      entry.pollHandle &&
      typeof (entry.pollHandle as { unref?: () => void }).unref === 'function'
    ) {
      (entry.pollHandle as unknown as { unref(): void }).unref();
    }
  }

  // 【補足】ポーリング 1 回分の処理。手順:
  //   1. 前提確認（pending か、dispose されていないか、期限切れでないか）
  //   2. provider.poll() をタイムアウト付きで呼ぶ（例外・タイムアウトは error 結果に変換）
  //   3. タイムアウトした場合は、後から来た結果を監査ログにだけ記録する観測者を付ける
  //   4. await 後に再度状態を確認し、結果の kind ごとに分岐
  //      （pending → 再予約、slow_down → 間隔拡大して再予約、success → persist、error → 終了）
  private async runPollTick(
    entry: DeviceFlowEntry,
    provider: DeviceFlowProvider,
  ): Promise<void> {
    if (entry.status !== 'pending') return;
    if (this.disposed) return;
    if (entry.deviceCode === undefined) return;
    const now = this.now();
    if (now >= entry.expiresAt) {
      this.expireEntry(entry);
      return;
    }
    entry.lastPolledAt = now;
    let result: DeviceFlowPollResult;
    let rawProviderError: string | undefined;
    let pollTimedOut = false;
    // Bound `provider.poll()` with `Promise.race` so the timeout is
    // authoritative even when a provider ignores `signal`. Keep a
    // reference to the original promise so we can detect a late
    // success/error after the race timer settled the wrapper (audit
    // breadcrumb for flaky-but-responsive IdPs).
    //
    // 日本語
    // `provider.poll()` を `Promise.race` 相当の仕組みで制限し、プロバイダーが `signal`
    // を無視してもタイムアウトが確実に効くようにする。元の Promise への参照も保持して
    // おき、race のタイマーがラッパーを確定させた後に遅れて成功・失敗が来たことを
    // 検出できるようにする（「不安定だが応答はある」IdP を見分けるための監査記録）。
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let providerPollPromise: Promise<DeviceFlowPollResult> | undefined;
    try {
      result = await new Promise<DeviceFlowPollResult>((resolve, reject) => {
        pollTimer = this.schedule(DEVICE_FLOW_POLL_TIMEOUT_MS, () => {
          // Build the sentinel ONCE so `signal.reason.stack` and the
          // caught rejection point to the same throw site.
          // （番兵エラーは 1 回だけ生成し、`signal.reason.stack` と catch した
          // reject が同じ発生箇所を指すようにする）
          const timeoutError = makeRegistryPollTimeoutError(
            DEVICE_FLOW_POLL_TIMEOUT_MS,
          );
          try {
            entry.cancelController.abort(timeoutError);
          } catch {
            // best-effort
            // （ベストエフォート）
          }
          reject(timeoutError);
          // Do NOT set `pollTimedOut = true` here — the timer callback
          // can fire even after the provider settles the wrapper. The
          // catch block is the canonical place to set the flag.
          // （ここで `pollTimedOut = true` にしてはいけない。プロバイダーが先に
          // ラッパーを確定させた後でもタイマーのコールバックは発火しうるため。
          // フラグを立てる正規の場所は catch ブロック）
        });
        providerPollPromise = provider.poll(
          {
            deviceCode: entry.deviceCode!,
            pkceVerifier: entry.pkceVerifier,
          },
          { signal: entry.cancelController.signal },
        );
        providerPollPromise.then(resolve, reject);
      });
    } catch (err: unknown) {
      // A non-conforming provider that throws raw IdP detail must NOT
      // leak it to SSE subscribers. Use a STATIC bounded hint; the full
      // raw message flows through the audit channel. Branch on the
      // runtime brand `_isRegistryTimeout` (not bare `instanceof`) to
      // differentiate registry-side timeouts from provider throws.
      //
      // 日本語
      // 規約に従わないプロバイダーが IdP の生の詳細を含む例外を投げても、それを
      // SSE 購読者に漏らしてはならない。hint には長さの決まった固定文言を使い、
      // 生のメッセージ全体は監査チャネルに流す。レジストリ側のタイムアウトと
      // プロバイダーの例外を区別するには、素の `instanceof` ではなく実行時ブランド
      // `_isRegistryTimeout` で分岐する。
      if (
        err instanceof DeviceFlowPollTimeoutError &&
        err._isRegistryTimeout === true
      ) {
        // Set `pollTimedOut` here (not in the timer callback) to
        // confirm the wrapper settled because of our timer.
        // （タイマーのコールバックではなくここで `pollTimedOut` を立てることで、
        // ラッパーが確定したのは自分たちのタイマーのせいだと確認できる）
        pollTimedOut = true;
        result = {
          kind: 'error',
          errorKind: 'upstream_error',
          hint: `provider.poll() timed out after ${err.timeoutMs}ms; check IdP connectivity`,
        };
        // rawProviderError stays undefined — the audit branch reads
        // that to decide whether to emit the misleading "threw (raw)"
        // line. Timeout is not a provider throw.
        // （rawProviderError は undefined のまま。監査の分岐はこれを見て、誤解を招く
        // 「プロバイダーが throw した（生メッセージ）」行を出すかどうかを決める。
        // タイムアウトはプロバイダーの throw ではない）
      } else {
        rawProviderError = err instanceof Error ? err.message : String(err);
        result = {
          kind: 'error',
          errorKind: 'upstream_error',
          hint: 'provider.poll() failed; see daemon audit log for details',
        };
      }
    } finally {
      if (pollTimer !== undefined) this.clearScheduled(pollTimer);
    }
    // If the race timer settled as a timeout, attach a passive observer
    // on the original `provider.poll()` promise so a late resolution
    // leaves an operator audit breadcrumb (distinguishes flaky-but-
    // responsive IdP from a fully unresponsive one).
    //
    // 日本語
    // race のタイマーがタイムアウトとして確定させた場合、元の `provider.poll()` の
    // Promise に受動的な観測者を付け、遅れて解決したら運用者向けの監査記録を残す
    // （「不安定だが応答はある IdP」と「完全に無応答の IdP」を区別するため）。
    if (pollTimedOut && providerPollPromise !== undefined) {
      const tracked = providerPollPromise;
      // Destructure the few entry fields we need so the observer
      // closure does NOT capture `entry` by reference (avoids memory
      // leak + indefinite secret retention if the promise never settles).
      //
      // 日本語
      // 必要な数個のフィールドだけを取り出しておき、観測者のクロージャが `entry`
      // 自体を参照で捕捉しないようにする（Promise が永遠に確定しない場合の
      // メモリリークと、秘密を無期限に保持してしまうことを避ける）。
      const auditDeviceFlowId = entry.deviceFlowId;
      const auditProviderId = entry.providerId;
      const auditClientId = entry.initiatorClientId;
      const audit = this.deps.audit;
      // Detached on purpose; the catch on the ORIGINAL promise has
      // already happened (via the wrapper) — the observer below
      // sees the eventual settlement of the same promise. Both
      // success and error branches go through audit only.
      //
      // 日本語
      // 意図的に切り離している（await しない）。元の Promise に対する catch は
      // （ラッパー経由で）既に済んでおり、下の観測者は同じ Promise の最終的な確定を
      // 見るだけ。成功・失敗どちらの分岐も監査ログにだけ記録する。
      void tracked
        .then(
          (latePollResult) => {
            audit?.record({
              deviceFlowId: auditDeviceFlowId,
              providerId: auditProviderId,
              clientId: auditClientId,
              status: 'failed',
              errorKind: 'upstream_error',
              // Distinguish "real late response" (pending/slow_down/
              // success) from "provider's abort cooperation" (error).
              // `latePollResult.kind` is provider-controlled — sanitize
              // before interpolation to prevent log injection.
              // （「本当に遅れて届いた応答」（pending/slow_down/success）と「プロバイダーが
              // abort に協調した結果」（error）を区別する。`latePollResult.kind` は
              // プロバイダーが制御する値なので、ログ注入を防ぐため埋め込む前にサニタイズする）
              hint:
                latePollResult.kind === 'error'
                  ? `lost_late_poll_after_timeout: provider.poll() resolved kind=error after ${DEVICE_FLOW_POLL_TIMEOUT_MS}ms ceiling — likely abort-driven cooperation; IdP responsiveness unknown`
                  : `lost_late_poll_after_timeout: provider.poll() resolved kind=${sanitizeForStderr(latePollResult.kind)} after ${DEVICE_FLOW_POLL_TIMEOUT_MS}ms ceiling — IdP is responsive but slow; consider raising the operator-side IdP latency alert threshold`,
            });
          },
          (lateErr: unknown) => {
            // Late rejection from the same provider promise. Self-filter
            // the registry's own timeout sentinel (by runtime brand, not
            // bare `instanceof`, so provider-thrown instances still audit).
            // （同じプロバイダー Promise からの遅れた reject。レジストリ自身の
            // タイムアウト番兵は除外する（素の `instanceof` ではなく実行時ブランドで
            // 判定するので、プロバイダーが投げたインスタンスは監査される））
            if (
              lateErr instanceof DeviceFlowPollTimeoutError &&
              lateErr._isRegistryTimeout === true
            )
              return;
            // Use `name + length` redaction (not raw message) to avoid
            // leaking WAF-echoed secrets. Sanitize `Error.name` too
            // since it's freely assignable.
            // （WAF がエコーした秘密を漏らさないよう、生メッセージではなく
            // 「名前 + 長さ」だけを記録する伏せ字化を使う。`Error.name` も自由に
            // 代入できる値なのでサニタイズする）
            const safeDetail =
              lateErr instanceof Error
                ? `${sanitizeForStderr(lateErr.name)} (message ${lateErr.message.length} bytes; raw suppressed)`
                : `<non-Error throw: ${typeof lateErr}>`;
            audit?.record({
              deviceFlowId: auditDeviceFlowId,
              providerId: auditProviderId,
              clientId: auditClientId,
              status: 'failed',
              errorKind: 'upstream_error',
              hint: `lost_late_poll_after_timeout: provider.poll() rejected after ${DEVICE_FLOW_POLL_TIMEOUT_MS}ms ceiling: ${safeDetail}`,
            });
          },
          // Terminal `.catch` so a throw inside either handler doesn't
          // surface as an unhandled rejection (audit is best-effort).
          // （末尾の `.catch` により、どちらのハンドラ内で例外が起きても未処理の
          // reject（unhandled rejection）として表に出ない。監査はベストエフォート）
        )
        .catch(() => {});
    }
    // Re-check `this.disposed` after the await to prevent committing
    // credentials on a shutting-down daemon.
    // （await の後で `this.disposed` を再確認し、シャットダウン中のデーモンで
    // 認証情報を書き込んでしまうのを防ぐ）
    // 【補足】await 中に cancel()/sweep() で終了状態になった可能性もあるので status も再確認する。
    if (this.disposed) return;
    if (entry.status !== 'pending') return;
    switch (result.kind) {
      case 'pending':
        this.schedulePoll(entry, provider);
        return;
      case 'slow_down':
        // Re-clamp against `DEVICE_FLOW_MAX_INTERVAL_MS` so repeated
        // `slow_down` responses can't push the interval past the bound.
        // （`DEVICE_FLOW_MAX_INTERVAL_MS` で切り詰め直し、`slow_down` が繰り返されても
        // 間隔が上限を超えないようにする）
        entry.intervalMs = Math.min(
          DEVICE_FLOW_MAX_INTERVAL_MS,
          entry.intervalMs + DEVICE_FLOW_SLOW_DOWN_BUMP_MS,
        );
        this.deps.events.publish(
          {
            type: 'throttled',
            data: {
              deviceFlowId: entry.deviceFlowId,
              intervalMs: entry.intervalMs,
            },
          },
          entry.initiatorClientId,
        );
        this.schedulePoll(entry, provider);
        return;
      case 'success': {
        // Bound persist() with both the entry's cancelController signal
        // AND an authoritative registry-side timeout via `Promise.race`.
        // Set `entry.persistInFlight` so `cancel()` and the sweeper
        // SKIP transition+emit during this window — the persist
        // resolution decides the terminal state.
        //
        // 日本語
        // persist() をエントリーの cancelController のシグナルと、`Promise.race` 相当の
        // レジストリ側の確実なタイムアウトの両方で制限する。`entry.persistInFlight` を
        // 立て、この間は `cancel()` とスイーパーが状態遷移・送出を行わないようにする
        // （終了状態は persist の完了処理が決める）。
        let metadata: { expiresAt?: number; accountAlias?: string } = {};
        let persistError: unknown;
        let persistTimer: ReturnType<typeof setTimeout> | undefined;
        let persistTimedOut = false;
        entry.persistInFlight = true;
        // Track the original `result.persist(...)` promise independently
        // of the race wrapper so a non-cooperative provider that ignores
        // `signal` can't silently commit credentials after the registry
        // already published `persist_failed`. The tracker emits a
        // `lost_success_after_timeout` audit breadcrumb on violation.
        // Defensively wrap in try/catch so a synchronous throw doesn't
        // escape as an unhandled rejection.
        //
        // 日本語
        // 元の `result.persist(...)` の Promise を race のラッパーとは別に追跡する。
        // `signal` を無視する非協調的なプロバイダーが、レジストリが既に
        // `persist_failed` を公開した後で黙って認証情報を書き込んだ場合に、
        // 追跡側が `lost_success_after_timeout` の監査記録を出す。同期的な throw が
        // 未処理の reject として漏れないよう、念のため try/catch で包む。
        let persistTracker: Promise<{
          expiresAt?: number;
          accountAlias?: string;
        }>;
        try {
          persistTracker = result.persist({
            signal: entry.cancelController.signal,
          });
        } catch (syncErr) {
          persistError = syncErr;
          persistTracker = Promise.reject(syncErr);
          // Suppress the unhandled-rejection warning on the
          // synthetic rejected promise — we own the recovery via
          // `persistError` and the lost_success branch below
          // explicitly catches its rejection too.
          // （人工的に作った reject 済み Promise に対する未処理 reject 警告を抑止する。
          // 復旧は `persistError` で自分たちが担い、下の lost_success 分岐でも
          // この reject を明示的に catch している）
          persistTracker.catch(() => {});
        }
        persistTracker.then(
          (lateMeta) => {
            // Only fire when the race was timed out AND the underlying
            // persist later succeeded — that's the inconsistency
            // window. Happy-path resolution (race accepted the value)
            // leaves `persistTimedOut === false`.
            // （race がタイムアウトし、かつ下層の persist が後から成功した場合だけ
            // 記録する。これが不整合の期間。正常系（race が値を受け取った）では
            // `persistTimedOut === false` のまま）
            if (!persistTimedOut) return;
            this.deps.audit?.record({
              deviceFlowId: entry.deviceFlowId,
              providerId: entry.providerId,
              clientId: entry.initiatorClientId,
              status: 'authorized',
              hint: `lost_success_after_timeout (provider.persist ignored timeout signal; credentials on disk but registry already published persist_failed; expiresAt=${lateMeta.expiresAt ?? 'unknown'})`,
            });
          },
          () => {
            // Late rejection after the race already drove the
            // terminal — no-op (persistError carries the original
            // failure, the registry already published it).
            // （race が既に終了状態にした後の遅れた reject。何もしない。元の失敗は
            // persistError が保持しており、レジストリは既にそれを公開済み）
          },
        );
        if (persistError === undefined) {
          try {
            metadata = await new Promise<{
              expiresAt?: number;
              accountAlias?: string;
            }>((resolve, reject) => {
              persistTimer = this.schedule(
                DEVICE_FLOW_PERSIST_TIMEOUT_MS,
                () => {
                  persistTimedOut = true;
                  try {
                    entry.cancelController.abort(new Error('persist timeout'));
                  } catch {
                    // best-effort
                    // （ベストエフォート）
                  }
                  reject(new Error('persist timeout'));
                },
              );
              persistTracker.then(resolve, reject);
            });
          } catch (err: unknown) {
            persistError = err;
          } finally {
            if (persistTimer !== undefined) this.clearScheduled(persistTimer);
            entry.persistInFlight = false;
          }
        } else {
          // Sync-throw branch: skip the race entirely (we already
          // have persistError) but reset persistInFlight so the
          // sweeper / cancel can resume their normal posture.
          // （同期 throw の分岐: persistError は既にあるので race 自体を飛ばすが、
          // スイーパーや cancel が通常の動作に戻れるよう persistInFlight は解除する）
          entry.persistInFlight = false;
        }
        if (this.disposed) return;
        const cancelDuringPersist = entry.cancelRequestedDuringPersist === true;
        if (persistError) {
          // Persist failed (abort triggered by cancel/timeout, or a
          // genuine fs error). Two terminal mappings:
          //   1. cancelDuringPersist → `cancelled` (user cancel won)
          //   2. otherwise → `error`/`persist_failed` (genuine disk
          //                  fault — even if now >= expiresAt)
          //
          // 日本語
          // persist が失敗した（cancel/タイムアウトによる abort、または本物の fs エラー）。
          // 終了状態への写像は 2 通り:
          //   1. persist 中にキャンセルされていた → `cancelled`（ユーザーのキャンセルが勝つ）
          //   2. それ以外 → `error`/`persist_failed`（本物のディスク障害。
          //      now >= expiresAt であってもこちら）
          if (cancelDuringPersist) {
            if (this.transitionTerminal(entry, 'cancelled')) {
              // Emit on the canceller's client id, falling back to the
              // initiator when no canceller id was supplied.
              // （キャンセルした人のクライアント ID で送出する。ID が無ければ
              // 開始者の ID にフォールバックする）
              this.deps.events.publish(
                {
                  type: 'cancelled',
                  data: { deviceFlowId: entry.deviceFlowId },
                },
                entry.cancellerClientId ?? entry.initiatorClientId,
              );
            }
          } else if (
            this.transitionTerminal(entry, 'error', 'persist_failed')
          ) {
            // S1 sanitize: full err detail goes through stderr audit
            // (debugLogger inside cacheQwenCredentials); only a
            // bounded sentence flows to SSE subscribers.
            // （S1 サニタイズ: エラーの詳細はすべて stderr の監査ログ
            // （cacheQwenCredentials 内の debugLogger）に出し、SSE 購読者には
            // 長さの限られた定型文だけを流す）
            const pastExpiry = this.now() >= entry.expiresAt;
            this.deps.events.publish(
              {
                type: 'failed',
                data: {
                  deviceFlowId: entry.deviceFlowId,
                  errorKind: 'persist_failed',
                  hint: 'credentials could not be written to the daemon filesystem — check disk space and permissions',
                },
              },
              entry.initiatorClientId,
            );
            this.deps.audit?.record({
              deviceFlowId: entry.deviceFlowId,
              providerId: entry.providerId,
              clientId: entry.initiatorClientId,
              status: 'failed',
              errorKind: 'persist_failed',
              ...(pastExpiry
                ? {
                    hint: 'persist_also_failed_past_expiry (root cause is disk I/O; entry was past expiresAt by the time persist resolved)',
                  }
                : {}),
            });
          }
          return;
        }
        // Persist succeeded — IdP approval wins. Whether or not cancel
        // was requested during persist, the disk write committed.
        // （persist 成功 — IdP での承認が優先される。persist 中にキャンセルが
        // 要求されていたかどうかに関係なく、ディスクへの書き込みは確定している）
        if (this.transitionTerminal(entry, 'authorized')) {
          this.deps.events.publish(
            {
              type: 'authorized',
              data: {
                deviceFlowId: entry.deviceFlowId,
                providerId: entry.providerId,
                expiresAt: metadata.expiresAt,
                accountAlias: metadata.accountAlias,
              },
            },
            entry.initiatorClientId,
          );
          this.deps.audit?.record({
            deviceFlowId: entry.deviceFlowId,
            providerId: entry.providerId,
            clientId: entry.initiatorClientId,
            status: 'authorized',
            ...(cancelDuringPersist
              ? {
                  hint: 'lost_success_kept (cancel during persist; credentials kept per IdP approval)',
                }
              : {}),
          });
        }
        return;
      }
      case 'error':
        entry.hint = result.hint;
        if (this.transitionTerminal(entry, 'error', result.errorKind)) {
          this.deps.events.publish(
            {
              type: 'failed',
              data: {
                deviceFlowId: entry.deviceFlowId,
                errorKind: result.errorKind,
                hint: result.hint,
              },
            },
            entry.initiatorClientId,
          );
          this.deps.audit?.record({
            deviceFlowId: entry.deviceFlowId,
            providerId: entry.providerId,
            clientId: entry.initiatorClientId,
            status: 'failed',
            errorKind: result.errorKind,
            // When a provider threw, include the full raw message in
            // the audit hint. When `rawProviderError` is undefined,
            // use the structured `result.hint` so the audit trail
            // matches the SSE event.
            // （プロバイダーが throw した場合は、生メッセージ全体を監査用 hint に
            // 含める（サニタイズ済み）。`rawProviderError` が undefined なら構造化された
            // `result.hint` を使い、監査ログと SSE イベントの内容を一致させる）
            ...(rawProviderError !== undefined
              ? {
                  hint: `provider.poll() threw (raw): ${sanitizeForStderr(rawProviderError)}`,
                }
              : result.hint !== undefined
                ? { hint: result.hint }
                : {}),
          });
        }
        return;
      default: {
        // 【補足】網羅性チェック（exhaustiveness check）。全ケースを処理していれば
        // result はここで never 型になる。新しい kind を追加して case を書き忘れると
        // コンパイルエラーになる。Java の sealed 型の switch 網羅チェックに相当。
        const _exhaustive: never = result;
        void _exhaustive;
      }
    }
  }

  /**
   * Record a take-over: a second SDK client posted for a provider that
   * already has a pending entry. When the caller differs from the
   * entry's initiator, stamp it on `lastOriginatorClientId` and emit
   * an audit breadcrumb. No event publish — the `attached: true` HTTP
   * response is the second caller's signal.
   *
   * 日本語
   * 引き継ぎを記録する: 既に pending エントリーがあるプロバイダーに対して、2 つ目の
   * SDK クライアントが POST した場合。呼び出し元が開始者と異なれば
   * `lastOriginatorClientId` に記録し、監査記録を出す。イベントは送出しない。
   * 2 番目の呼び出し元には HTTP 応答の `attached: true` がその合図になる。
   */
  private recordTakeover(
    entry: DeviceFlowEntry,
    takeoverClientId: string | undefined,
  ): void {
    if (!takeoverClientId) return;
    if (takeoverClientId === entry.initiatorClientId) return;
    if (takeoverClientId === entry.lastOriginatorClientId) return;
    entry.lastOriginatorClientId = takeoverClientId;
    this.deps.audit?.record({
      deviceFlowId: entry.deviceFlowId,
      providerId: entry.providerId,
      clientId: takeoverClientId,
      status: 'started',
      hint: `take-over (per-provider singleton; original initiator=${entry.initiatorClientId ?? '(none)'})`,
    });
  }

  /**
   * Drive a pending entry to the time-based `expired` terminal.
   * Extracted so the poll-tick and sweeper share a single event shape.
   * No-op if the entry has already transitioned.
   *
   * 日本語
   * pending のエントリーを時間切れによる `expired` 終了状態にする。ポーリング処理と
   * スイーパーが同じイベント形状を共有できるよう関数に切り出してある。エントリーが
   * 既に遷移済みなら何もしない。
   */
  private expireEntry(entry: DeviceFlowEntry): void {
    if (!this.transitionTerminal(entry, 'expired', 'expired_token')) return;
    this.deps.events.publish(
      {
        type: 'failed',
        data: {
          deviceFlowId: entry.deviceFlowId,
          errorKind: 'expired_token',
          hint: 'device-flow expired without authorization',
        },
      },
      entry.initiatorClientId,
    );
    this.deps.audit?.record({
      deviceFlowId: entry.deviceFlowId,
      providerId: entry.providerId,
      clientId: entry.initiatorClientId,
      status: 'expired',
      errorKind: 'expired_token',
    });
  }

  /**
   * Move a pending entry to terminal state. Returns **`true` exactly once**
   * — the call site that successfully drove the transition. Subsequent
   * calls (sweeper × poll-tick race, double cancel, etc.) return `false`
   * so the caller can suppress duplicate event publish + audit log.
   *
   * On a successful transition:
   *   1. clears any pending poll timer
   *   2. wipes the secret material from `entry.deviceCode` /
   *      `entry.pkceVerifier`. The PRIMARY guard against secret leaks
   *      is the `entry.status !== 'pending'` check at the top of
   *      `runPollTick` — a stale timer that managed to fire post-clear
   *      bails out before touching the entry. Secret-clearing here is
   *      DEFENSE IN DEPTH: even if a future refactor weakens the
   *      status guard, the registry's in-memory state can no longer
   *      hand out the upstream `device_code` to a late-arriving
   *      logger / serializer.
   *   3. records `terminalAt` for the sweeper to evict after grace
   *   4. removes the per-provider singleton index so a new POST creates
   *      a fresh flow instead of taking over the terminal one
   *
   * 日本語
   * pending のエントリーを終了状態に移す。**ちょうど 1 回だけ `true` を返す** —
   * つまり遷移を実際に行った呼び出し箇所だけ。以降の呼び出し（スイーパーと
   * ポーリングの競合、二重キャンセルなど）は `false` を返すので、呼び出し側は
   * 重複したイベント送出や監査ログを抑止できる。
   *
   * 遷移に成功したとき:
   *   1. 保留中のポーリングタイマーを解除する
   *   2. `entry.deviceCode` / `entry.pkceVerifier` から秘密を消去する。秘密漏洩に
   *      対する「主な」防御は `runPollTick` 冒頭の `entry.status !== 'pending'` の
   *      チェックで、解除後に発火してしまった古いタイマーもエントリーに触れる前に
   *      抜ける。ここでの消去は多層防御（defense in depth）: 将来のリファクタリングで
   *      状態ガードが弱まっても、レジストリのメモリ上の状態から上流の `device_code`
   *      が遅れてきたロガーやシリアライザに渡ることはもう無い。
   *   3. スイーパーが猶予期間後に削除できるよう `terminalAt` を記録する
   *   4. プロバイダーごとのシングルトン索引から外し、新しい POST が終了済みの
   *      フローを引き継ぐのではなく新規フローを作るようにする
   *
   * 【補足】`Exclude<DeviceFlowStatus, 'pending'>` はユニオン型から 'pending' を
   * 除いた型で、「終了状態のどれか」しか渡せないことを型で保証している。
   */
  private transitionTerminal(
    entry: DeviceFlowEntry,
    status: Exclude<DeviceFlowStatus, 'pending'>,
    errorKind?: DeviceFlowErrorKind,
  ): boolean {
    if (entry.status !== 'pending') return false;
    entry.status = status;
    if (errorKind) entry.errorKind = errorKind;
    entry.terminalAt = this.now();
    if (entry.pollHandle) {
      this.clearScheduled(entry.pollHandle);
      entry.pollHandle = undefined;
    }
    entry.deviceCode = undefined;
    entry.pkceVerifier = undefined;
    try {
      entry.cancelController.abort();
    } catch {
      // best-effort
      // （ベストエフォート）
    }
    if (this.byProvider.get(entry.providerId) === entry) {
      this.byProvider.delete(entry.providerId);
    }
    return true;
  }

  /**
   * Periodic sweeper:
   *   (a) pending entries past `expiresAt` get a synthetic timeout event
   *       (the polling loop also handles this on its next tick, but a
   *       wedged poll path should not block expiry)
   *   (b) terminal entries past their grace window get evicted entirely
   *
   * 日本語
   * 定期実行のスイーパー:
   *   (a) `expiresAt` を過ぎた pending エントリーには時間切れイベントを合成して送る
   *       （ポーリングループも次の実行時にこれを処理するが、ポーリング経路が固まっても
   *       期限切れ処理が止まらないようにする）
   *   (b) 猶予期間を過ぎた終了エントリーは完全に削除する
   */
  private sweep() {
    if (this.disposed) return;
    const now = this.now();
    // 【補足】ループ中に byId.delete() するので、スプレッドで配列にコピーしてから反復する。
    for (const entry of [...this.byId.values()]) {
      // Skip entries with persist in flight — the persist resolution
      // branch handles the terminal transition.
      // （persist 実行中のエントリーは飛ばす。終了状態への遷移は persist の完了処理が担う）
      if (entry.persistInFlight) continue;
      if (entry.status === 'pending' && now >= entry.expiresAt) {
        this.expireEntry(entry);
        continue;
      }
      if (
        entry.status !== 'pending' &&
        entry.terminalAt !== undefined &&
        now - entry.terminalAt >= DEVICE_FLOW_TERMINAL_GRACE_MS
      ) {
        this.byId.delete(entry.deviceFlowId);
        // byProvider was cleared at terminal transition; nothing else to do.
        // （byProvider は終了状態への遷移時に既に外してあるので、他にすることは無い）
      }
    }
  }

  /**
   * For diagnostics / GET /workspace/auth/status: report only pending
   * flows. Terminal entries are an implementation detail of the SDK
   * reconnect path and shouldn't be enumerated to all authorized status
   * callers.
   *
   * 日本語
   * 診断用 / GET /workspace/auth/status 用: pending のフローだけを報告する。
   * 終了エントリーは SDK の再接続経路のための実装詳細であり、認可された全ての
   * ステータス問い合わせ元に列挙すべきではない。
   */
  listPending(): DeviceFlowPublicView[] {
    const out: DeviceFlowPublicView[] = [];
    for (const entry of this.byId.values()) {
      if (entry.status === 'pending') out.push(toPublicView(entry));
    }
    return out;
  }

  // 【補足】デーモン終了時の後始末（server.ts / run-qwen-serve.ts から呼ばれる）。
  // スイーパーと全ポーリングタイマーを止め、実行中の IdP 通信を abort し、秘密を消去して
  // 索引を空にする。イベントは送出しない。2 回目以降の呼び出しは何もしない（冪等）。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sweeperHandle) {
      this.clearScheduledInterval(this.sweeperHandle);
      this.sweeperHandle = undefined;
    }
    for (const entry of this.byId.values()) {
      if (entry.pollHandle) {
        this.clearScheduled(entry.pollHandle);
        entry.pollHandle = undefined;
      }
      try {
        entry.cancelController.abort();
      } catch {
        // best-effort
        // （ベストエフォート）
      }
      entry.deviceCode = undefined;
      entry.pkceVerifier = undefined;
    }
    this.byId.clear();
    this.byProvider.clear();
  }
}

// 【補足】内部エントリーを外部公開用のビューに変換する。秘密（deviceCode, pkceVerifier）
// は含めず、ユーザーコードや検証 URL などは pending のときだけ含める
// （終了後に表示しても意味がなく、露出を最小限にするため）。
function toPublicView(entry: DeviceFlowEntry): DeviceFlowPublicView {
  const base: DeviceFlowPublicView = {
    deviceFlowId: entry.deviceFlowId,
    providerId: entry.providerId,
    status: entry.status,
    createdAt: entry.createdAt,
    initiatorClientId: entry.initiatorClientId,
  };
  if (entry.errorKind) base.errorKind = entry.errorKind;
  if (entry.hint) base.hint = entry.hint;
  if (entry.lastPolledAt !== undefined) base.lastPolledAt = entry.lastPolledAt;
  if (entry.status === 'pending') {
    base.userCode = entry.userCode;
    base.verificationUri = entry.verificationUri;
    base.verificationUriComplete = entry.verificationUriComplete;
    base.expiresAt = entry.expiresAt;
    base.intervalMs = entry.intervalMs;
  }
  return base;
}
