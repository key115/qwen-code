/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The auxiliary-model settings (`visionModel`, `imageModel`, `advisorModel`,
 * `fastModel`, `compactionModel`) persist a selector in the form
 * `authType:<modelId>\0<baseUrl>`, where the NUL-separated suffix pins the
 * provider endpoint. A provider baseUrl can embed userinfo
 * (`https://user:sk-...@host/v1`), which is a credential. This module owns
 * how such a selector is published and displayed, so every surface that calls
 * it publishes a credential-free value; egress surfaces call these helpers
 * instead of hand-rolling their own `split('\0')`.
 *
 * The guarantee is per call site, not per key. Surfaces that interpolate the
 * stored value raw are not converted by this module and stay tracked in
 * #12856: the `/model --fast` and `/model --compaction` readbacks
 * (`modelCommand.ts:619`, `:841`) and the startup advisor-validation error,
 * which puts the raw selector into a `FatalConfigError` message
 * (`config.ts` `formatUnavailableAdvisorModelMessage`) that
 * `handleCriticalError` writes to stderr.
 *
 * The persisted value is deliberately not rewritten. That suffix is the
 * routing key: `modelRegistry` copies the configured `baseUrl` verbatim, and
 * every consumer compares it with `===` — vision and image route resolution,
 * `advisor-model.ts`, provider-entry pin clearing, and both dialogs'
 * current-row lookup. Scrubbing it on write makes a pin resolve to nothing
 * for exactly the credential-bearing endpoints this module exists to protect.
 * Keeping the stored form registry-exact is also what the primary-model path
 * already does (`model.baseUrl` is persisted verbatim at the same scope) and
 * what every aux key did before this change, so it adds no exposure. Whether
 * a credential-bearing endpoint may be pinned into the committable
 * workspace-scope file at all is one class-wide decision covering
 * `model.baseUrl` and all five aux keys (#12856), not something to settle by
 * silently rewriting one of them.
 *
 * 日本語
 * 補助モデル設定（`visionModel`、`imageModel`、`advisorModel`、`fastModel`、`compactionModel`）は、
 * `authType:<modelId>\0<baseUrl>` の形式でセレクターを保存する。
 * NUL で区切った接尾部によって、プロバイダーのエンドポイントを固定する。
 * baseUrl に含まれるユーザー情報（`https://user:sk-...@host/v1` など）は認証情報にあたる。
 * このモジュールでセレクターの公開と表示を扱い、呼び出し元は認証情報を含まない値を公開する。
 * 外部に値を出す箇所では、独自に `split('\0')` せず、このヘルパーを使う。
 * 認証情報の除去は、このモジュールを呼び出す箇所ごとに適用される。保存値を直接埋め込む箇所は
 * 対象外で、引き続き #12856 で追跡する。`/model --fast` と `/model --compaction` の値表示
 * （`modelCommand.ts:619` と `:841`）と、起動時のアドバイザーモデル検証エラーが該当する。
 * 後者は生のセレクターを `FatalConfigError` のメッセージに埋め込み（`config.ts` の
 * `formatUnavailableAdvisorModelMessage`）、`handleCriticalError` が標準エラーに書き込む。
 * 保存した値は意図的に書き換えない。この接尾部がルーティングのキーになる。
 * `modelRegistry` は設定にある `baseUrl` をそのままコピーし、
 * 画像入力と画像生成の経路解決、`advisor-model.ts`、プロバイダー項目の固定解除、
 * 両方のダイアログで現在の行を探す処理はいずれも `===` で比較する。
 * 書き込み時に認証情報を除くと、このモジュールが保護すべき認証情報付きの
 * エンドポイントを指定した場合に、かえって固定先を解決できなくなる。
 * 保存値をレジストリの値と完全に一致させるのは、メインモデル（`model.baseUrl` を同じスコープに
 * そのまま保存する）と、変更前のすべての補助モデル設定と同じ動作で、公開範囲は広がらない。
 * 認証情報を含むエンドポイントをコミット可能なワークスペース設定に固定できるかは、
 * `model.baseUrl` と補助モデルの全 5 キーに共通する方針として決める（#12856）。
 * いずれか 1 つだけを黙って書き換えて解決する問題ではない。
 */

/** Settings keys that persist an `authType:id\0baseUrl` aux-model selector. （`authType:id\0baseUrl` 形式で補助モデルのセレクターを保存する設定キー。） */
export const AUX_MODEL_SELECTOR_SETTING_KEYS: ReadonlySet<string> = new Set([
  'visionModel',
  'imageModel',
  'advisorModel',
  'fastModel',
  'compactionModel',
]);

export function isAuxModelSelectorSettingKey(key: string): boolean {
  return AUX_MODEL_SELECTOR_SETTING_KEYS.has(key);
}

/**
 * Characters that make the parsed `URL` fields this module inspects unusable.
 *
 * WHATWG folds every one of them into the pathname — a control character
 * (C0 + DEL + C1) and interior whitespace are percent-encoded, and in a
 * special scheme `\` is treated as `/` — so `username`, `password`, `search`
 * and `hash` all read empty while a second authority joined behind them is
 * still in the string. `\s` with the `u` flag covers the whitespace the C0
 * class does not: NBSP, BOM, U+2028, and the ideographic and figure spaces a
 * baseUrl pasted from a web page, chat client or BOM-producing pipeline
 * carries. Every "already clean" shortcut here compares parsed fields but
 * returns the UNPARSED input, so such a suffix would be served and rendered
 * verbatim. Fail closed on the text instead.
 *
 * 日本語
 * このモジュールが参照する解析後の `URL` フィールドを、公開可否の判定に使えなくする文字。
 * WHATWG URL の解析では、どの文字もパスに取り込まれる。制御文字（C0、DEL、C1）や
 * 文字列内部の空白はパーセントエンコードされ、特別なスキームでは `\` が `/` とみなされる。
 * そのため、これらの文字の後に 2 つ目のオーソリティをつないでも、
 * `username`、`password`、`search`、`hash` は空で、元の文字列には残る。
 * `u` フラグ付きの `\s` は、C0 に含まれない空白も対象にする。
 * NBSP、BOM、U+2028、全角空白や数字幅空白は、Web ページ、チャットクライアント、
 * BOM を生成するパイプラインなどからコピーした baseUrl に混ざり得る。
 * 「除去不要」の早期リターンは解析済みフィールドを確認する一方、元の入力をそのまま返すため、
 * その接尾部が通信と表示にそのまま出てしまう。文字列自体が安全と判断できない場合は拒否する。
 */
function hasFoldedCharacter(baseUrl: string): boolean {
  // `\p{Cc}` matches the repo's existing control-character check in
  // `standalone-session-service.ts` and needs no lint suppression.
  //
  // 日本語
  // `\p{Cc}` は `standalone-session-service.ts` にある既存の制御文字チェックと同じで、
  // lint の抑制は不要。
  return /[\p{Cc}\s"<>`|\\]/u.test(baseUrl);
}

/**
 * Fail-closed publishability decision for a selector's baseUrl suffix:
 * http(s) URLs are publishable once userinfo, query, and hash are stripped;
 * an already-clean URL returns verbatim so republishing never rewrites a
 * clean persisted value. Anything else (scheme-less, non-http(s),
 * unparseable, or carrying a folded character) is not publishable, and the
 * caller must drop the suffix rather than emit it.
 *
 * 日本語
 * セレクターの baseUrl 接尾部が安全に公開できるかを判定する。
 * HTTP または HTTPS の URL は、ユーザー情報、クエリ、フラグメントを取り除けば公開できる。
 * もともと不要な情報を含まない URL はそのまま返し、再公開で保存済みの値が書き換わらないようにする。
 * スキームがない、HTTP(S) 以外、解析できない、変換される文字を含むなど、それ以外の URL は公開できない。
 * 呼び出し元は接尾部を出力せず取り除く。
 */
function publishableSelectorBaseUrl(baseUrl: string): string | undefined {
  if (hasFoldedCharacter(baseUrl)) return undefined;
  // No `.trim()` here: the guard above already rejects every character
  // `String.prototype.trim` strips, so normalizing on this line could not
  // change any outcome — and this module's contract is that it does not
  // normalize.
  //
  // 日本語
  // ここでは `.trim()` を呼ばない。上のチェックは `String.prototype.trim` が
  // 除去する文字をすでにすべて拒否するので、ここで正規化しても
  // 結果は変わらない。また、このモジュールは
  // 正規化を行わないことを契約としている。
  if (!/^https?:\/\//i.test(baseUrl)) return undefined;
  try {
    const url = new URL(baseUrl);
    // Both returns below hand back text that was never re-derived from the
    // parsed fields this gate inspects, so those fields cannot certify it: a
    // second authority folded into the pathname
    // (`…/v1/https://user:sk@other.example/v1`) reads empty on all four while
    // the credential is still in the emitted string, and enumerating the
    // characters that can hide it does not converge — a plain `/` join needs
    // no folding at all. Validate the text being emitted instead. Stripping
    // userinfo, query and hash does not change the pathname, so one check
    // covers both branches.
    //
    // 日本語
    // 下の 2 つの return は、この判定で参照する解析済みフィールドから再構成していない文字列を返す。
    // そのため解析済みフィールドだけでは、返す文字列の安全性を保証できない。
    // パスに 2 つ目のオーソリティが入り込む場合、
    // たとえば `…/v1/https://user:sk@other.example/v1` では、4 つのフィールドは空だが、
    // 出力する文字列に認証情報が残る。その情報を隠し得る文字を
    // 列挙しても対処しきれない。単なる `/` で連結する場合は
    // 変換が一切不要なため、出力する文字列そのものを検証する。
    // ユーザー情報、クエリ、フラグメントを削除してもパスは変わらないので、
    // 両方の分岐に同じチェックを適用できる。
    if (/:\/\//.test(url.pathname)) return undefined;
    if (!url.username && !url.password && !url.search && !url.hash) {
      return baseUrl;
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * Wire form of an aux-model selector that is safe to publish to external
 * surfaces (daemon API payloads, ACP status, change broadcasts): userinfo,
 * query, and hash are stripped from the baseUrl suffix, and an unpublishable
 * suffix is dropped outright. Values without a credential-bearing suffix
 * pass through unchanged.
 *
 * Accepts `unknown` because the persisted setting is not type-validated on
 * load — a workspace-scope `settings.json` can carry `fastModel: 42`. A
 * non-string is not a selector, so it keeps the legacy `String(value)`
 * rendering rather than throwing inside the scrub.
 *
 * 日本語
 * 外部向け（デーモン API のペイロード、ACP の状態、変更の通知）に安全に公開できる
 * 補助モデルセレクターの通信形式。baseUrl の接尾部からユーザー情報、クエリ、
 * フラグメントを取り除く。接尾部を安全に公開できない場合は丸ごと取り除く。
 * 認証情報入りの接尾部を持たない値はそのまま返す。
 * 保存済み設定は読み込み時に型を検証せず、ワークスペースの `settings.json` に
 * `fastModel: 42` が入ることもあるため、`unknown` を受け付ける。
 * 文字列でない値はセレクターではない。認証情報の除去で例外を投げず、
 * 従来の `String(value)` で文字列化する。
 */
export function publicAuxModelSelectorValue(value: unknown): string {
  if (typeof value !== 'string') return String(value ?? '');
  const nul = value.indexOf('\0');
  if (nul < 0) return value;
  const selector = value.slice(0, nul);
  const baseUrl = value.slice(nul + 1);
  if (!baseUrl) return value;
  const publishable = publishableSelectorBaseUrl(baseUrl);
  if (!publishable) return selector;
  return publishable === baseUrl ? value : `${selector}\0${publishable}`;
}

/**
 * Human display form of an aux-model selector for TUI surfaces
 * (`/model --vision` readback, `/settings` rows, `/system` info):
 * `selector (baseUrl)` with the publishable baseUrl, or just the selector
 * when the suffix is absent or unpublishable. Values that don't parse as a
 * selector keep the legacy NUL-escaped rendering.
 *
 * Accepts `unknown` for the same reason as `publicAuxModelSelectorValue`: the
 * display callers gate on truthiness only, and `getExtendedSystemInfo` has no
 * enclosing try, so a non-string setting must render rather than reject.
 *
 * 日本語
 * 補助モデルセレクターを TUI に表示する形式（`/model --vision` の値表示、
 * `/settings` の行、`/system` のシステム情報）。
 * 公開できる baseUrl があれば `selector (baseUrl)`、接尾部がないか公開できなければセレクターだけを表示する。
 * セレクターとして解析できない値は、従来どおり NUL をエスケープして表示する。
 * `publicAuxModelSelectorValue` と同じ理由で `unknown` を受け付ける。表示側は真とみなされる値か
 * だけを確認し、`getExtendedSystemInfo` は try で囲んでいないため、文字列以外でもエラーにせず表示する。
 */
export function formatAuxModelSelectorForDisplay(setting: unknown): string {
  if (typeof setting !== 'string') return String(setting ?? '');
  const nul = setting.indexOf('\0');
  if (nul < 0) return setting;
  const selector = setting.slice(0, nul);
  if (!selector) {
    // Fail closed: a malformed value with no selector must not echo the
    // credential-bearing suffix either. Route it through the same scrubbing
    // rule the wire path uses, then keep the NUL escaped so no raw NUL byte
    // reaches the terminal. An unpublishable suffix is dropped, exactly as
    // `publicAuxModelSelectorValue` drops it on the wire.
    //
    // 日本語
    // セレクターがなく形式が不正な値でも、認証情報入りの接尾部を表示してはいけない。
    // 通信時と同じ除去規則を適用し、
    // 生の NUL バイトが端末に届かないよう、NUL はエスケープしたままにする。
    // 公開できない接尾部は、通信時の
    // `publicAuxModelSelectorValue` と同様に取り除く。
    return publicAuxModelSelectorValue(setting).replace(/\0/g, '\\0');
  }
  const baseUrl = setting.slice(nul + 1);
  if (!baseUrl) return selector;
  const publishable = publishableSelectorBaseUrl(baseUrl);
  return publishable ? `${selector} (${publishable})` : selector;
}

/**
 * Row value for an inline number/string `/settings` row. Shared by the ink
 * SettingsDialog and the OpenTUI settings dialog so the credential-scrub rule
 * has one owner: aux-model selectors persist as `authType:id\0baseUrl` and
 * that suffix can embed userinfo, so those rows render the scrubbed display
 * form; every other row keeps the legacy `String(value)` rendering.
 *
 * 日本語
 * `/settings` の数値または文字列のインライン行に表示する値。Ink の SettingsDialog と
 * OpenTUI の設定ダイアログで、認証情報を除去する規則を共有する。
 * 補助モデルのセレクターは `authType:id\0baseUrl` の形式で保存され、接尾部に
 * ユーザー情報が含まれる可能性があるため、その行は認証情報を除いた表示形式を使う。
 * ほかの行は従来どおり `String(value)` で表示する。
 */
export function formatSettingRowValue(key: string, value: unknown): string {
  return typeof value === 'string' && isAuxModelSelectorSettingKey(key)
    ? formatAuxModelSelectorForDisplay(value)
    : String(value);
}
