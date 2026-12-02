/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import equal from 'fast-deep-equal';
import {
  createDebugLogger,
  ApprovalMode,
  type Config,
  getMCPServerStatus,
  type MCPServerConfig,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from './settings.js';
import type { SettingsWatcher } from './settingsWatcher.js';
import { assembleMcpServers } from './mcpServers.js';
import {
  getPendingGatedMcpServers,
  getPromptableMcpServers,
} from './mcpApprovals.js';
import { appEvents, AppEvent } from '../utils/events.js';

const debugLogger = createDebugLogger('MCP_HOT_RELOAD');
const modelProvidersDebugLogger = createDebugLogger(
  'MODEL_PROVIDERS_HOT_RELOAD',
);

/**
 * The three connection-admission lists discovery consults to decide whether a
 * given MCP server may connect. Distinct from the `mcpServers` config map:
 * these govern *whether* to connect, the map governs *which servers and how*.
 *
 * 日本語
 * MCP サーバーの接続可否を判定するため、探索処理が参照する 3 種類のリスト。
 * これらが接続するかどうかを決め、`mcpServers` の設定マップはサーバーと接続方法を決める。
 */
export interface McpGating {
  excluded?: string[];
  allowed?: string[];
  pending?: string[];
}

/**
 * Whether two `mcpServers` maps are equivalent. `fast-deep-equal` is
 * insensitive to object key order (so reordering servers / fields in
 * settings.json is not a false positive) but sensitive to array order (so
 * `args` order — which is semantically meaningful — is). `undefined` ≡ `{}`.
 *
 * 日本語
 * 2 つの `mcpServers` マップが同じ内容か判定する。`fast-deep-equal` はオブジェクトのキー順を
 * 無視するため、settings.json でサーバーやフィールドを並べ替えても誤検出しない。
 * 配列の順序は区別するので、意味のある `args` の並び順の違いを検出できる。`undefined` ≡ `{}`。
 */
export function mcpServersEqual(
  a: Record<string, MCPServerConfig> | undefined,
  b: Record<string, MCPServerConfig> | undefined,
): boolean {
  return equal(a ?? {}, b ?? {});
}

/**
 * Whether two admission-list snapshots are equivalent. `excluded` / `pending`
 * are sets (order-irrelevant) where `undefined` ≡ `[]` (both mean "no entries").
 * `allowed` is different: an absent allow-list (`undefined`) means "allow all",
 * but an explicit empty allow-list (`[]`) means "deny all" — so for `allowed`,
 * absent and empty are NOT equal (otherwise editing `mcp.allowed` to `[]` would
 * be treated as a no-op and the deny-all never reconciles). `fast-deep-equal`
 * is array-order-sensitive, so sort copies before comparing.
 *
 * 日本語
 * 接続許可リストの 2 つのスナップショットが同じ内容か判定する。`excluded` と `pending` は
 * 順序を問わない集合で、`undefined` と `[]` はどちらも項目なしを表す。`allowed` では、
 * 未指定（`undefined`）はすべて許可、明示的に空（`[]`）はすべて拒否なので、両者を区別する。
 * 区別しないと、`mcp.allowed` を `[]` に変えても変更なしとみなされ、すべて拒否する設定が反映されない。
 * `fast-deep-equal` は配列の順序を区別するため、コピーを並べ替えてから比較する。
 */
export function mcpGatingEqual(a: McpGating, b: McpGating): boolean {
  const norm = (xs: string[] | undefined) => [...(xs ?? [])].sort();
  const allowedEqual =
    (a.allowed === undefined) === (b.allowed === undefined) &&
    equal(norm(a.allowed), norm(b.allowed));
  return (
    equal(norm(a.excluded), norm(b.excluded)) &&
    allowedEqual &&
    equal(norm(a.pending), norm(b.pending))
  );
}

/**
 * Recompute the connection-admission lists from the *current* settings. Runtime
 * edits to `mcp.allowed` / `mcp.excluded` take effect immediately, with two
 * deliberate rules:
 *
 * - **`allowed` empty vs absent**: an absent `mcp.allowed` means "allow all"
 *   (`undefined`); an explicit `mcp.allowed: []` means "deny all" (`[]` is
 *   preserved, NOT collapsed to `undefined`), matching the boot-time semantics
 *   of `getMcpServers()` (an empty allow-list filters everything out).
 * - **CLI allow-list is an upper bound (K)**: if launched with
 *   `--allowed-mcp-server-names`, `bootAllowed` is that flag value and the
 *   settings-derived allow-list is intersected with it — a settings edit may
 *   narrow within the launch bound but never widen beyond it. With no settings
 *   allow-list, the boot bound applies in full. Without the flag (`bootAllowed`
 *   undefined), settings fully drive admission.
 *
 * The pending list is always recomputed per #4615 so a hot-reload never
 * connects an unapproved gated server.
 *
 * 日本語
 * 現在の設定から接続許可リストを計算し直す。`mcp.allowed` と `mcp.excluded` の実行中の編集は
 * 次の規則で直ちに反映する。
 * - **`allowed` の未指定と空を区別する**。`mcp.allowed` の未指定は全許可（`undefined`）、
 *   明示的な `mcp.allowed: []` は全拒否を表す。`[]` は `undefined` に変換せず保持する。
 *   空の許可リストがすべてを除外する、起動時の `getMcpServers()` と同じ。
 * - **CLI の許可リストを範囲の上限にする（K）**。`--allowed-mcp-server-names` で起動した場合、
 *   `bootAllowed` はフラグの値になる。設定由来の許可リストと共通する項目だけを許可する。
 *   設定の編集で起動時の範囲より狭めることはできるが、広げることはできない。
 *   設定の許可リストがなければ起動時の範囲をそのまま使い、フラグがなければ
 *   （`bootAllowed` が undefined）、設定だけで接続可否を決める。
 * #4615 に従って承認待ちのリストも毎回計算し、ホットリロードで未承認のサーバーに接続しない。
 */
export function recomputeMcpGating(
  settings: LoadedSettings,
  assembled: Record<string, MCPServerConfig>,
  cwd: string,
  bootAllowed: readonly string[] | undefined,
  isYolo: boolean,
): McpGating {
  // Preserve `[]` (deny-all); only an absent key yields `undefined` (allow-all).
  //
  // 日本語
  // `[]`（全拒否）は保持し、キーがない場合だけ `undefined`（全許可）にする。
  const settingsAllowed = settings.merged.mcp?.allowed?.filter(Boolean);
  const excluded = settings.merged.mcp?.excluded?.filter(Boolean);
  let allowed = settingsAllowed;
  if (bootAllowed) {
    allowed = settingsAllowed
      ? settingsAllowed.filter((n) => bootAllowed.includes(n))
      : [...bootAllowed];
  }
  return {
    allowed,
    excluded: excluded && excluded.length > 0 ? excluded : undefined,
    pending: isYolo ? undefined : getPendingGatedMcpServers(assembled, cwd),
  };
}

/**
 * Subscribe the running {@link Config} to settings changes so MCP servers
 * reconnect / disconnect / restart without a session restart (issue #3696
 * sub-task 3). Called once at startup, after `settingsWatcher.startWatching()`;
 * returns a disposer that unsubscribes.
 *
 * On each settings change the callback rebuilds the assembled MCP map the same
 * way Config boot did (so top-tier CLI/session servers and `.mcp.json` gating
 * stay correct), recomputes the admission lists, and only reconciles when the
 * servers or the admission lists actually changed — unrelated edits (theme,
 * skills, …) are ignored. The watcher already debounces (300ms) and serializes
 * its listeners; re-entrancy during an in-flight reconcile is coalesced inside
 * `Config.reinitializeMcpServers`.
 *
 * 日本語
 * 稼働中の {@link Config} を設定変更に登録し、セッションを再起動せずに MCP サーバーを
 * 再接続、切断、再起動できるようにする（issue #3696 のサブタスク 3）。
 * 起動時の `settingsWatcher.startWatching()` の後で 1 回呼び、購読を解除する関数を返す。
 * 設定が変更されるたび、コールバックは起動時と同じように MCP マップを再構築し、
 * 最優先の CLI やセッションのサーバーと `.mcp.json` の承認条件を正しく適用する。
 * 接続許可リストも再計算し、サーバーかリストに実際の変更がある場合だけ反映する。
 * テーマやスキルなどの無関係な編集は無視する。監視側はすでに 300 ms のデバウンスを行い、
 * リスナーを直列化している。反映中の再度の呼び出しは `Config.reinitializeMcpServers` の中でまとめる。
 */
export function registerMcpHotReload(
  watcher: SettingsWatcher,
  settings: LoadedSettings,
  config: Config,
  topTierMcpServers: Record<string, MCPServerConfig> | undefined,
): () => void {
  debugLogger.debug('registered MCP hot-reload listener on SettingsWatcher');
  return watcher.addChangeListener(async (events) => {
    debugLogger.debug(
      `settings change fired (${events.length} event(s)): ${events
        .map((e) => `${e.scope}:${e.changeType}`)
        .join(', ')}`,
    );
    const cwd = config.getTargetDir();
    // Rebuild exactly the way Config boot did — including top-tier
    // (CLI / session-injected) servers layered above settings + `.mcp.json`.
    // Bare/safe mode: mirror loadCliConfig's own guard (config.ts) — a live
    // settings.json edit must not smuggle local/ambient MCP servers into an
    // already-running bare/safe-mode session; only the top-tier servers this
    // session started with (explicit, per-invocation, not ambient state)
    // survive.
    //
    // 日本語
    // Config の起動時と同じ手順で再構築する。CLI またはセッションから渡した
    // 最優先サーバーを、設定と `.mcp.json` のサーバーより上位に重ねる。
    // ベアモードと安全モードでは loadCliConfig（config.ts）と同じ制限を適用する。
    // 実行中のこれらのセッションへ、settings.json の編集からローカルの暗黙設定の
    // MCP サーバーを読み込んではいけない。起動時にセッションへ
    // 明示的に渡した最優先サーバーだけが残る。
    // これらは呼び出し単位の指定で、暗黙の状態ではない。
    const next =
      config.getBareMode() || config.isSafeMode()
        ? { ...topTierMcpServers }
        : assembleMcpServers(
            settings.merged.mcpServers,
            cwd,
            topTierMcpServers,
          );
    const isYolo = config.getApprovalMode() === ApprovalMode.YOLO;
    // Same bare/safe guard as `next` above, applied to the admission lists:
    // `recomputeMcpGating` reads settings.merged.mcp.allowed/excluded
    // unconditionally, with no bare/safe check of its own — a live
    // settings.json edit during an already-running bare/safe session would
    // otherwise smuggle a local-state-sourced allow-list back in, silently
    // filtering the caller's own top-tier server out of `getMcpServers()`
    // mid-session (the same stranded-server class of bug this PR fixes at
    // boot, just reached through the gating list's SOURCE instead of the
    // mcpServers map). Only the CLI `--allowed-mcp-server-names` bound
    // (explicit, per-invocation, not ambient state) still applies, mirroring
    // topTierMcpServers' own treatment; `excluded`/`pending` are irrelevant
    // once nothing but the never-gated top-tier servers can be present.
    //
    // 日本語
    // 上の `next` と同じベアモードと安全モードの制限を、接続許可リストにも適用する。
    // `recomputeMcpGating` は settings.merged.mcp.allowed と excluded を
    // 無条件に読み、ベアモードや安全モードを個別には判定しない。
    // この制限がないと、両モードの実行中に settings.json を編集することで、
    // ローカル設定由来の許可リストが再び入る。
    // その結果、セッション途中で呼び出し元自身の最優先サーバーが
    // `getMcpServers()` から通知なしに除外される。この PR が起動時に対処した
    // サーバーが使えなくなる不具合と同じだが、mcpServers マップ
    // ではなくリストの取得元を通じて起きる。適用するのは CLI の `--allowed-mcp-server-names` だけ。
    // topTierMcpServers と同様、ローカルの暗黙設定ではなく、
    // 呼び出しごとに明示する引数だから。承認不要の最優先サーバーしか
    // 存在し得ないため、`excluded` と `pending` は関係しない。
    const bootAllowed = config.getCliAllowedMcpServerNames();
    const nextGating: McpGating =
      config.getBareMode() || config.isSafeMode()
        ? { allowed: bootAllowed ? [...bootAllowed] : undefined }
        : recomputeMcpGating(settings, next, cwd, bootAllowed, isYolo);

    const prevServers = config.getSettingsMcpServers();
    const prevGating = config.getMcpGating();
    debugLogger.debug(
      `assembled servers: prev=[${Object.keys(prevServers ?? {}).join(
        ', ',
      )}] next=[${Object.keys(next).join(', ')}]`,
    );
    debugLogger.debug(
      `gating next: excluded=[${(nextGating.excluded ?? []).join(
        ', ',
      )}] allowed=[${(nextGating.allowed ?? []).join(
        ', ',
      )}] pending=[${(nextGating.pending ?? []).join(', ')}]`,
    );

    // Gate: reconcile only if the servers OR the admission lists changed.
    // Both unchanged ⇒ this was an MCP-irrelevant edit; bail.
    //
    // 日本語
    // サーバーか接続許可リストに変更がある場合だけ反映する。
    // どちらも変わらなければ、MCP に無関係な編集なので処理を打ち切る。
    const serversChanged = !mcpServersEqual(prevServers, next);
    const gatingChanged = !mcpGatingEqual(prevGating, nextGating);
    // Surface the admission lists — a gated server whose config hash changed
    // lands in `pending` and is skipped by discovery (left disconnected), which
    // is otherwise invisible from the server-name diff above. See #4615.
    //
    // 日本語
    // 接続許可リストの変更を反映する。承認対象のサーバーは設定のハッシュが変わると
    // `pending` になり、探索でスキップされて未接続のままになる。
    // 上のサーバー名の差分だけでは見えない変更。#4615 を参照。
    if (!serversChanged && !gatingChanged) {
      debugLogger.debug(
        'no MCP-relevant change (servers + gating unchanged) — skipping reconcile',
      );
      return;
    }
    debugLogger.debug(
      `MCP-relevant change detected (serversChanged=${serversChanged} gatingChanged=${gatingChanged}) — reconciling`,
    );

    // Gated servers awaiting a (re-)decision after this edit — strictly
    // `pending`, NOT the rejected-inclusive `nextGating.pending`. The startup
    // approval dialog (`useMcpApproval`) only computes its queue on mount, so
    // without this signal a mid-session pend would be silently skipped by
    // discovery with no prompt. We deliberately do NOT diff against the prior
    // pending set by name: a server already listed as `pending` because it was
    // *rejected* must still re-prompt once an edit invalidates that rejection's
    // hash (issue #6 in the hot-reload review). The dialog's `computePending`
    // is the authoritative filter; this is only the "re-evaluate" nudge. See
    // #4615.
    //
    // 日本語
    // 今回の編集で新規または再度の承認判断が必要なサーバー。厳密に
    // `pending` のものだけで、拒否済みも含む `nextGating.pending` とは異なる。
    // 起動時の承認ダイアログ（`useMcpApproval`）はマウント時にだけキューを計算する。
    // この通知がないと、セッション途中で承認待ちになっても、
    // 探索でスキップされるだけで確認は表示されない。以前の一覧との
    // サーバー名の差分は意図的に使わない。*拒否済み*であるためすでに `pending` に入った
    // サーバーでも、編集で拒否時のハッシュが無効になれば、
    // もう一度確認を求める必要がある（ホットリロードのレビュー指摘 #6）。
    // ダイアログの `computePending` が実際の判定を担当し、ここでは再判定を促すだけ。
    const promptable = getPromptableMcpServers(next, cwd);

    // Push the admission lists BEFORE reconcile — the discovery pass inside
    // reinitializeMcpServers reads them to skip excluded / non-allowed /
    // pending servers.
    //
    // 日本語
    // 接続状態の反映より先に、接続許可リストを設定する。
    // reinitializeMcpServers 内の探索がリストを読み、除外、許可対象外、
    // 承認待ちのサーバーをスキップするため。
    config.setExcludedMcpServers(nextGating.excluded ?? []);
    config.setAllowedMcpServers(nextGating.allowed);
    config.setPendingMcpServers(nextGating.pending);

    try {
      await config.reinitializeMcpServers(next);
      const finalStatuses = Object.keys(next)
        .map((name) => `${name}=${getMCPServerStatus(name)}`)
        .join(', ');
      debugLogger.debug(
        `reinitializeMcpServers resolved; final statuses=[${finalStatuses}]`,
      );
    } catch (err) {
      // Keep the full stack on the debug channel for diagnosis…
      //
      // 日本語
      // 原因調査用に、完全なスタックをデバッグ出力に残す。
      debugLogger.error(
        `reinitializeMcpServers threw: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      // …but also surface a concise, user-visible notice. `debugLogger.error`
      // only shows under `--debug`, so a failed settings edit would otherwise
      // silently do nothing with no indication anything went wrong. `LogError`
      // is the same channel the CLI already renders to the user.
      //
      // 日本語
      // ユーザーにも簡潔な通知を出す。`debugLogger.error` は
      // `--debug` のときだけ表示されるので、これがなければ設定編集が失敗しても、
      // 何も起きなかったように見える。`LogError` は
      // CLI がすでにユーザーへの表示に使っている経路。
      appEvents.emit(
        AppEvent.LogError,
        'Failed to reload MCP server settings; existing MCP state may be unchanged. Run with --debug for details.',
      );
    }

    // Prompt for approval AFTER reconcile, so `config.getMcpServers()` (which
    // the dialog reads) already reflects the new map. Emit regardless of
    // reconcile success — a server left pending still needs the user's decision.
    //
    // 日本語
    // 接続状態の反映後に承認を求める。これでダイアログの `config.getMcpServers()` には
    // 新しいマップが反映されている。反映が成功したかにかかわらず通知する。
    // 保留のままのサーバーには、引き続きユーザーの判断が必要なため。
    if (!isYolo && promptable.length > 0) {
      debugLogger.debug(
        `gated servers awaiting approval → emitting ${AppEvent.McpPendingApprovalChanged}: [${promptable.join(
          ', ',
        )}]`,
      );
      appEvents.emit(AppEvent.McpPendingApprovalChanged);
    }
  });
}

/**
 * Subscribe the running {@link Config} to settings changes so `modelProviders`
 * edits take effect without a session restart (issue #10568). Mirrors
 * {@link registerMcpHotReload}: the watcher already debounces and filters out
 * restart-required keys, so this listener only diffs the merged
 * `modelProviders` against the registry's APPLIED config (same design as the
 * MCP listener diffing against `getSettingsMcpServers()`) and calls the
 * existing reload primitive. The diff gate keeps unrelated settings edits
 * (theme, …) from rebuilding the model registry. Called once at startup,
 * after `settingsWatcher.startWatching()`; returns a disposer that
 * unsubscribes.
 *
 * Diffing against applied state (not a listener-local snapshot) keeps the
 * gate correct when other paths rewrite the registry without a watcher event
 * (provider-template updates, ACP session reloads), and means a throwing
 * reload retries on the next event — applied state never advanced. A
 * rejected `refreshAuth` is the one exception: the registry reload has
 * already advanced applied state by then, so a listener-local flag retries
 * only the auth refresh on subsequent events (never the registry reload).
 *
 * `providerProtocol` stays boot-frozen: it is `requiresRestart` in the
 * schema, so this listener does not pass it to the reload primitive.
 *
 * 日本語
 * 稼働中の {@link Config} を設定変更に登録し、セッションを再起動せず `modelProviders` の
 * 編集を適用する（issue #10568）。{@link registerMcpHotReload} と同様に、監視側がすでにデバウンスと
 * 再起動必須のキーの除外を行う。このリスナーはマージ済みの `modelProviders` をレジストリに適用済みの
 * 設定と比較し、既存の再読み込み処理を呼び出す。MCP のリスナーが `getSettingsMcpServers()` と
 * 比較するのと同じ。テーマなど無関係な設定の編集でモデルレジストリを再構築しない。
 * 起動時に `settingsWatcher.startWatching()` の後で 1 回呼び、購読を解除する関数を返す。
 * リスナー内のスナップショットではなく適用済みの状態と比較するため、プロバイダーテンプレートの更新や
 * ACP のセッション再読み込みなど、監視イベントを伴わないレジストリの書き換えも反映できる。
 * 再読み込みが例外で失敗した場合も、適用済みの状態は変わっていないため、次のイベントで再試行する。
 * `refreshAuth` の拒否だけは例外。それより前にレジストリの再読み込みが適用済みの状態を進めている。
 * リスナー内のフラグを使い、次のイベントでは認証情報の更新だけを再試行する。
 * `providerProtocol` は起動時の値を保持する。設定スキーマで `requiresRestart` と指定されているため、
 * このリスナーは再読み込み処理に渡さない。
 */
export function registerModelProvidersHotReload(
  watcher: SettingsWatcher,
  settings: LoadedSettings,
  config: Config,
): () => void {
  modelProvidersDebugLogger.debug(
    'registered modelProviders hot-reload listener on SettingsWatcher',
  );
  // Pending refreshAuth retry after a successful registry reload: the reload
  // already advanced applied state, so the modelProviders gate below would
  // skip every later unchanged event — re-attempt ONLY refreshAuth on
  // subsequent events (never the registry reload) until it succeeds.
  //
  // 日本語
  // レジストリの再読み込みに成功した後、refreshAuth の再試行が保留中。
  // 再読み込みはすでに適用済みの状態を進めたので、
  // 下の modelProviders の判定では変更のない後続イベントをすべて飛ばしてしまう。
  // 成功するまでは、後続イベントでレジストリを再読み込みせず refreshAuth だけを再試行する。
  let refreshAuthRetryPending = false;
  const reconcile = async () => {
    const next = settings.merged.modelProviders;
    const providersUnchanged = equal(
      config.getModelProvidersConfig() ?? {},
      next ?? {},
    );
    if (providersUnchanged && !refreshAuthRetryPending) {
      return;
    }
    if (!providersUnchanged) {
      modelProvidersDebugLogger.debug(
        'modelProviders changed — reloading model registry',
      );
      try {
        config.reloadModelProvidersConfig(next);
      } catch (err) {
        // Applied state is unchanged, so the next event retries.
        //
        // 日本語
        // 適用済みの状態は変わっていないため、次のイベントで再試行する。
        modelProvidersDebugLogger.error(
          `reloadModelProvidersConfig threw: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        return;
      }
    }

    const authType = config.getAuthType();
    if (!authType) {
      return;
    }
    try {
      // `isInitialAuth=true` keeps a watcher-triggered refresh
      // non-interactive: with it, a QWEN_OAUTH session whose cached
      // credentials are unavailable (expired/rotated refresh token,
      // transient network error) rejects with "credentials expired" into the
      // catch below instead of falling through to `authWithQwenDeviceFlow` —
      // an unrequested device-auth prompt mid-session that also stalls
      // ACP/headless runs, where there is no terminal to answer it. Mirrors
      // boot (`performInitialAuth`, packages/cli/src/core/auth.ts).
      //
      // 日本語
      // `isInitialAuth=true` により、監視処理からの更新は非対話になる。
      // QWEN_OAUTH のセッションでキャッシュ済みの認証情報を使用できない場合
      // （更新トークンの期限切れや切り替え、一時的な通信エラーなど）は、
      // "credentials expired" として下の catch に届く。
      // `authWithQwenDeviceFlow` へ進むと、セッション途中で要求されていない
      // デバイス認証を表示してしまう。応答する端末がない ACP やヘッドレスの実行も
      // 停止してしまうため、起動時と同じ扱いにしている。
      // packages/cli/src/core/auth.ts の `performInitialAuth` を参照。
      await config.refreshAuth(authType, true);
      refreshAuthRetryPending = false;
    } catch (err) {
      // The registry reload above already advanced applied state, so the
      // providers gate skips every later unchanged event — without a retry
      // flag the half-applied state (registry reloaded, active client stale)
      // would persist until another modelProviders edit or a restart.
      //
      // 日本語
      // 上のレジストリの再読み込みがすでに適用済みの状態を進めたので、
      // プロバイダーの判定では変更のないイベントをすべて飛ばしてしまう。
      // 再試行のフラグがなければ、レジストリだけが更新され、使用中のクライアントが古いままの状態が、
      // 次の modelProviders の編集や再起動まで残る。
      const alreadyPending = refreshAuthRetryPending;
      refreshAuthRetryPending = true;
      // Keep the full stack on the debug channel for diagnosis…
      //
      // 日本語
      // 原因調査用に、完全なスタックをデバッグ出力に残す。
      modelProvidersDebugLogger.error(
        `refreshAuth after modelProviders reload threw: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      // …but also surface a concise, user-visible notice, mirroring the MCP
      // listener above: `debugLogger.error` only shows under `--debug`, so
      // e.g. a `wireApi` edit on the active model (the registry now holds it
      // under the other route, and refreshing the old route rejects) would
      // otherwise silently leave the session on the stale client. This does
      // NOT auto-resolve or switch routes — a running session must never
      // change APIs unasked; the user selects the new route explicitly.
      // Emit once per failure episode: the retry flag re-enters this catch on
      // every later settings event while the failure persists, and repeating
      // the same notice on each unrelated edit would only be noise. A
      // successful retry clears the flag, so a later fresh failure re-emits.
      //
      // 日本語
      // 上の MCP リスナーと同じく、ユーザーにも簡潔な通知を出す。
      // `debugLogger.error` は `--debug` でのみ表示される。そのため、この通知がなければ、
      // たとえば使用中のモデルの `wireApi` を編集すると、レジストリはモデルを別経路で保持し、
      // 古い経路での更新は拒否されるため、
      // セッションは通知なしに古いクライアントを使い続ける。
      // 経路の自動解決や切り替えは行わない。稼働中のセッションの API を無断で変更せず、
      // 新しい経路はユーザーが明示的に選ぶ。
      // 同じ失敗の発生中は 1 回だけ通知する。失敗が続く間は、
      // 後の設定イベントごとに再試行フラグによってこの catch に戻る。
      // 無関係な編集のたびに同じ通知を繰り返しても役に立たない。
      // 再試行に成功するとフラグを消し、後から新たに失敗した場合は再度通知する。
      if (!alreadyPending) {
        appEvents.emit(
          AppEvent.LogError,
          `Model provider settings reloaded, but re-authenticating the active model failed: ${
            err instanceof Error ? err.message : String(err)
          }. Select a model with /model or restart to apply the change.`,
        );
      }
    }
  };
  // Reconcile once at registration: the watcher is armed before
  // loadCliConfig resolves, so an edit that lands in that window has
  // already refreshed settings.merged with no listener attached — without
  // this the registry would silently keep the pre-edit boot value.
  //
  // 日本語
  // リスナーの登録時に 1 回反映する。監視は loadCliConfig の完了より前に
  // 開始するため、その間に届いた編集で
  // settings.merged が更新されても、まだリスナーはない。
  // ここで反映しなければ、レジストリが通知なしに編集前の起動値を使い続ける。
  void reconcile();
  return watcher.addChangeListener(reconcile);
}
