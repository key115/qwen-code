/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンが `/capabilities` で広告（advertise）する
// 機能タグ（ServeFeature）の一覧を決める。
// - 機能タグの定義本体（各タグの導入プロトコルバージョン `since` など）は SDK 側の
//   packages/sdk-typescript/src/daemon/capabilities.ts の SERVE_CAPABILITY_REGISTRY にあり、
//   ここでは再 export したうえで「実行時の設定に応じて出す/出さない」を判定する。
// - クライアント（SDK・Web Shell）は「タグがある = その機能が使える」という契約に依存する。
// - 呼び出し元: packages/cli/src/serve/server/serve-features.ts と run-qwen-serve.ts が
//   getAdvertisedServeFeatures() をトグル付きで呼び、routes/capabilities.ts が
//   応答を組み立てる。

import {
  SERVE_CAPABILITY_REGISTRY,
  SERVE_PROTOCOL_VERSION,
  SUPPORTED_SERVE_PROTOCOL_VERSIONS,
  type ServeFeature,
  type ServeProtocolVersion,
  type ServeProtocolVersions,
} from '@qwen-code/sdk/daemon';

export {
  SERVE_CAPABILITY_REGISTRY,
  SERVE_PROTOCOL_VERSION,
  SUPPORTED_SERVE_PROTOCOL_VERSIONS,
  type ServeCapabilityDescriptor,
  type ServeFeature,
  type ServeProtocolVersion,
  type ServeProtocolVersions,
} from '@qwen-code/sdk/daemon';

/**
 * Per-deployment feature toggles surfaced through `/capabilities`.
 *
 * advertised.
 *
 * 日本語
 * `/capabilities` を通じて公開される、デプロイごとの機能トグル。
 *
 * 【注意: 実装との差異】2 段落目が「advertised.」の 1 語だけになっており、元の英語
 * コメントの文が途中で欠落していると思われる。【推測】本来は「各トグルが true の
 * ときに対応する条件付きタグが広告される」という趣旨。
 *
 * 【補足】各フィールドは省略可能（`?:`）で、未指定は「無効」とみなされる。
 * 下の CONDITIONAL_SERVE_FEATURES の述語（predicate）がこれを読む。
 */
export interface AdvertiseFeatureToggles {
  hostedHarness?: boolean;
  requireAuth?: boolean;
  turnSkillFileSnapshotAvailable?: boolean;
  turnExtensionStoreLeaseAvailable?: boolean;
  sessionRetireIfIdleAvailable?: boolean;
  /**
   * Whether the daemon is serving the workspace-agent collaboration routes
   * (`agent_collaboration_v1`) for this response. Resolved from
   * `experimental.agentCollaboration` at call time rather than snapshotted at
   * boot: which routes exist at all is settled at startup, but a workspace
   * opting in or out afterwards is seen on the next request. Left unset by the
   * pre-runtime bootstrap envelope, which reads no workspace settings and so
   * omits the tag even when the runtime envelope will advertise it.
   *
   * 日本語
   * この応答について、デーモンがワークスペースのエージェント協調ルート
   * （`agent_collaboration_v1`）を提供しているかどうか。起動時のスナップショットではなく、
   * 呼び出し時に `experimental.agentCollaboration` から解決する。ルートが存在するか
   * どうかは起動時に決まるが、その後ワークスペースがオプトイン / アウトした場合は
   * 次のリクエストで反映される。ランタイム前のブートストラップ用エンベロープでは
   * 未設定のまま（ワークスペース設定を読まないため）で、ランタイムのエンベロープが
   * 広告する場合でもそちらではタグを省く。
   */
  agentCollaborationEnabled?: boolean;
  mcpPoolActive?: boolean;
  externalToolGuardActive?: boolean;
  allowOriginActive?: boolean;
  promptDeadlineMs?: number;
  writerIdleTimeoutMs?: number;
  persistSettingAvailable?: boolean;
  modelPreferencesAvailable?: boolean;
  userSkillActivationAvailable?: boolean;
  voiceTranscriptionAvailable?: boolean;
  sessionShellCommandEnabled?: boolean;
  sessionArtifactsPersistenceAvailable?: boolean;
  sessionGenerationAvailable?: boolean;
  sessionBtwStreamAvailable?: boolean;
  currentSessionSchedulingAvailable?: boolean;
  workspaceGenerationAvailable?: boolean;
  rateLimit?: boolean;
  reloadAvailable?: boolean;
  /**
   * Whether the daemon exposes the channel worker reload route
   * (`channel_reload`). Set while the runtime manager is enabled.
   *
   * 日本語
   * デーモンがチャネルワーカーの再読み込みルート（`channel_reload`）を公開しているか。
   * ランタイムマネージャーが有効な間に設定される。
   */
  channelReloadAvailable?: boolean;
  channelControlAvailable?: boolean;
  channelManagementAvailable?: boolean;
  /**
   * Whether the daemon will accept client-hosted MCP servers over the WS
   * (`client_mcp_over_ws`, issue #5626).
   *
   * 日本語
   * デーモンが WS（WebSocket）経由でクライアント側にホストされた MCP サーバーを
   * 受け入れるか（`client_mcp_over_ws`、issue #5626）。
   */
  clientMcpOverWsEnabled?: boolean;
  /**
   * Whether the daemon exposes the Plan C `/cdp` tunnel endpoint
   * (`cdp_tunnel_over_ws`, issue #5626).
   *
   * 日本語
   * デーモンが Plan C の `/cdp` トンネルエンドポイント（Chrome DevTools Protocol を
   * WS で中継する）を公開しているか（`cdp_tunnel_over_ws`、issue #5626）。
   */
  cdpTunnelOverWsEnabled?: boolean;
  /**
   * Whether the daemon can register browser automation MCP tools for the CDP
   * tunnel (`browser_automation_mcp`, issue #5626).
   *
   * 日本語
   * デーモンが CDP トンネル用のブラウザ自動操作 MCP ツールを登録できるか
   * （`browser_automation_mcp`、issue #5626）。
   */
  browserAutomationMcpAvailable?: boolean;
  voiceWsAvailable?: boolean;
  multiWorkspaceSessionsEnabled?: boolean;
  dynamicWorkspaceRegistrationAvailable?: boolean;
  persistentWorkspaceRegistrationAvailable?: boolean;
  scratchWorkspaceRegistrationAvailable?: boolean;
  gitWorkspaceCloneAvailable?: boolean;
  workspaceRuntimeRemovalAvailable?: boolean;
  workspaceDirectoriesAvailable?: boolean;
  nativeDirectoryPickerAvailable?: boolean;
  workspaceRuntimeAvailable?: boolean;
  workspaceRuntimeStopAvailable?: boolean;
  localPathOpenAvailable?: boolean;
  localTerminalOpenAvailable?: boolean;
  /**
   * Whether the HTTP ACP surface is enabled (default on; opts out via
   * QWEN_SERVE_ACP_HTTP=0). Workspace-qualified ACP is only advertised when on.
   *
   * 日本語
   * HTTP の ACP 経路が有効か（既定で有効。QWEN_SERVE_ACP_HTTP=0 で無効化できる）。
   * ワークスペース修飾付きの ACP は、これが有効なときだけ広告される。
   */
  acpHttpEnabled?: boolean;
  realtimeVoiceEnabled?: boolean;
  realtimeVoiceWebEnabled?: boolean;
  workspaceTrustHotReloadAvailable?: boolean;
  standaloneSessionsAvailable?: boolean;
}

/**
 * Subset of `ServeFeature` whose advertisement depends on runtime config
 * (currently just `require_auth`, which is announced only when the
 * daemon was started with `--require-auth`). Each entry pairs the
 * feature key with a predicate over `AdvertiseFeatureToggles` — the
 * toggle decision lives next to the feature key, so adding a new
 * conditional tag is **two coordinated changes** instead of four:
 *
 * 1. Register the tag in `SERVE_CAPABILITY_REGISTRY` (defined in
 *    `packages/sdk-typescript/src/daemon/capabilities.ts` and re-exported
 *    here) with its `since` protocol version (just like baseline tags).
 * 2. Add an entry to THIS Map mapping the tag to a toggle predicate
 *    (extend `AdvertiseFeatureToggles` first if the predicate needs a
 *    new field to read).
 *
 * The previous `Set` + per-feature `if`-branch shape needed FOUR
 * coordinated changes (registry, set, toggles interface, predicate
 * branch) and silently fail-CLOSED when the branch was missed —
 * fail-CLOSED is good, but invisible to the contributor adding the
 * tag. The Map shape collapses the predicate-decision and the
 * set-membership into one entry, so a future contributor either
 * registers the predicate (advertised when toggle on) or doesn't
 * register the tag in the Map at all (advertised unconditionally
 * like baseline tags) — both are intentional, neither is a silent
 * miss.
 *
 * Reviewed-through-failure: the
 * `every conditional tag advertises when its toggle is on` test in
 * `server.test.ts` iterates this Map's keys, so a future tag added
 * here whose predicate isn't honored by `getAdvertisedServeFeatures`
 * fails the suite — adoption-of-record for the Map shape rather than
 * relying on a hand-maintained invariant.
 *
 * 日本語
 * 広告するかどうかが実行時の設定に依存する `ServeFeature` の部分集合（例えば
 * `require_auth` は、デーモンが `--require-auth` 付きで起動されたときだけ告知される）。
 * 各エントリーは機能キーと `AdvertiseFeatureToggles` に対する述語の組で、トグルの
 * 判定が機能キーのすぐ隣にあるため、条件付きタグの追加は 4 か所ではなく
 * **連動した 2 か所の変更** で済む:
 *
 * 1. `SERVE_CAPABILITY_REGISTRY`（`packages/sdk-typescript/src/daemon/capabilities.ts`
 *    で定義され、ここで再 export）に、`since` プロトコルバージョン付きでタグを登録する
 *    （ベースラインのタグと同じ）。
 * 2. この Map に、タグとトグル述語を対応付けるエントリーを追加する（述語が新しい
 *    フィールドを読む必要があれば、先に `AdvertiseFeatureToggles` を拡張する）。
 *
 * 以前の `Set` + 機能ごとの `if` 分岐という形では、連動した変更が 4 か所（レジストリ、
 * Set、トグルのインターフェース、述語の分岐）必要で、分岐を書き忘れると黙って
 * 「閉じる側に失敗（fail-CLOSED）」していた。fail-CLOSED 自体は良いが、タグを追加する
 * 貢献者からは見えない。Map の形では述語の判定と集合への所属が 1 つのエントリーに
 * まとまるので、将来の貢献者は述語を登録する（トグルが有効なときに広告）か、
 * Map にまったく登録しない（ベースラインのタグと同様に無条件で広告）かのどちらかに
 * なり、どちらも意図的で、黙った書き忘れにはならない。
 *
 * 失敗によるレビュー担保: `server.test.ts` の
 * `every conditional tag advertises when its toggle is on` テストがこの Map のキーを
 * 走査するので、将来ここに追加したタグの述語を `getAdvertisedServeFeatures` が
 * 尊重しなければテストスイートが失敗する。手で維持する不変条件に頼るのではなく、
 * Map の形を採用した記録としての担保。
 *
 * 【補足】`ReadonlyMap<K, V>` は読み取り専用ビューの型で、外部から set/delete できない
 * （Java の Collections.unmodifiableMap に近い）。値は (toggles) => boolean の関数。
 */
export const CONDITIONAL_SERVE_FEATURES: ReadonlyMap<
  ServeFeature,
  (toggles: AdvertiseFeatureToggles) => boolean
> = new Map<ServeFeature, (toggles: AdvertiseFeatureToggles) => boolean>([
  ['session_message_deletion', (toggles) => toggles.hostedHarness !== true],
  ['hosted_harness_private_v1', (toggles) => toggles.hostedHarness === true],
  [
    'managed_session_journal_delta_v1',
    (toggles) => toggles.hostedHarness === true,
  ],
  [
    'session_retire_if_idle',
    (toggles) => toggles.sessionRetireIfIdleAvailable === true,
  ],
  ['require_auth', (toggles) => toggles.requireAuth === true],
  [
    'turn_skill_file_snapshot',
    (toggles) => toggles.turnSkillFileSnapshotAvailable === true,
  ],
  [
    'turn_skill_session_effects_check',
    (toggles) => toggles.turnSkillFileSnapshotAvailable === true,
  ],
  [
    'turn_extension_store_lease',
    (toggles) => toggles.turnExtensionStoreLeaseAvailable === true,
  ],
  [
    'agent_collaboration_v1',
    (toggles) => toggles.agentCollaborationEnabled === true,
  ],
  [
    'standalone_sessions_v1',
    (toggles) => toggles.standaloneSessionsAvailable === true,
  ],
  [
    'standalone_session_options_v1',
    (toggles) => toggles.standaloneSessionsAvailable === true,
  ],
  ['mcp_workspace_pool', (toggles) => toggles.mcpPoolActive === true],
  ['mcp_pool_restart', (toggles) => toggles.mcpPoolActive === true],
  [
    'external_tool_guard',
    (toggles) => toggles.externalToolGuardActive === true,
  ],
  ['allow_origin', (toggles) => toggles.allowOriginActive === true],
  [
    'prompt_absolute_deadline',
    (toggles) =>
      typeof toggles.promptDeadlineMs === 'number' &&
      toggles.promptDeadlineMs > 0,
  ],
  [
    'writer_idle_timeout',
    (toggles) =>
      typeof toggles.writerIdleTimeoutMs === 'number' &&
      toggles.writerIdleTimeoutMs > 0,
  ],
  ['workspace_settings', (toggles) => toggles.persistSettingAvailable === true],
  [
    'workspace_model_preferences',
    (toggles) => toggles.modelPreferencesAvailable === true,
  ],
  [
    'user_skill_activation',
    (toggles) => toggles.userSkillActivationAvailable === true,
  ],
  ['user_language_sync', (toggles) => toggles.persistSettingAvailable === true],
  ['workspace_voice', (toggles) => toggles.persistSettingAvailable === true],
  [
    'workspace_voice_transcription',
    (toggles) => toggles.voiceTranscriptionAvailable === true,
  ],
  [
    'session_shell_command',
    (toggles) => toggles.sessionShellCommandEnabled === true,
  ],
  [
    'session_artifact_library',
    (toggles) => toggles.sessionArtifactsPersistenceAvailable === true,
  ],
  [
    'workspace_artifact_library',
    (toggles) => toggles.sessionArtifactsPersistenceAvailable === true,
  ],
  [
    'workspace_artifact_library_stream',
    (toggles) => toggles.sessionArtifactsPersistenceAvailable === true,
  ],
  [
    'session_artifacts_persistence',
    (toggles) => toggles.sessionArtifactsPersistenceAvailable === true,
  ],
  [
    'session_sources',
    (toggles) => toggles.sessionArtifactsPersistenceAvailable === true,
  ],
  [
    'generated_ui_state',
    (toggles) => toggles.sessionArtifactsPersistenceAvailable === true,
  ],
  [
    'session_generation',
    (toggles) => toggles.sessionGenerationAvailable === true,
  ],
  [
    'session_btw_stream',
    (toggles) => toggles.sessionBtwStreamAvailable === true,
  ],
  [
    'scheduled_task_session_reuse',
    (toggles) => toggles.currentSessionSchedulingAvailable === true,
  ],
  [
    'workspace_generation',
    (toggles) => toggles.workspaceGenerationAvailable === true,
  ],
  ['rate_limit', (toggles) => toggles.rateLimit === true],
  ['workspace_reload', (toggles) => toggles.reloadAvailable === true],
  [
    'workspace_trust_hot_reload',
    (toggles) => toggles.workspaceTrustHotReloadAvailable === true,
  ],
  [
    'workspace_trust_grant',
    (toggles) => toggles.workspaceTrustHotReloadAvailable === true,
  ],
  ['channel_reload', (toggles) => toggles.channelReloadAvailable === true],
  ['channel_control', (toggles) => toggles.channelControlAvailable === true],
  [
    'channel_management',
    (toggles) => toggles.channelManagementAvailable === true,
  ],
  [
    'channel_delete_config_loss_convergence',
    (toggles) => toggles.channelManagementAvailable === true,
  ],
  [
    'multi_workspace_sessions',
    (toggles) => toggles.multiWorkspaceSessionsEnabled === true,
  ],
  [
    'multi_workspace_session_rewind',
    (toggles) => toggles.multiWorkspaceSessionsEnabled === true,
  ],
  [
    'multi_workspace_session_shell',
    (toggles) =>
      toggles.multiWorkspaceSessionsEnabled === true &&
      toggles.sessionShellCommandEnabled === true,
  ],
  [
    'dynamic_workspace_registration',
    (toggles) => toggles.dynamicWorkspaceRegistrationAvailable === true,
  ],
  [
    'persistent_workspace_registration',
    (toggles) => toggles.persistentWorkspaceRegistrationAvailable === true,
  ],
  [
    'workspace_order',
    (toggles) => toggles.persistentWorkspaceRegistrationAvailable === true,
  ],
  [
    'scratch_workspace_registration',
    (toggles) => toggles.scratchWorkspaceRegistrationAvailable === true,
  ],
  [
    'git_workspace_clone',
    (toggles) => toggles.gitWorkspaceCloneAvailable === true,
  ],
  [
    'workspace_runtime_removal',
    (toggles) => toggles.workspaceRuntimeRemovalAvailable === true,
  ],
  [
    'workspace_directories',
    (toggles) => toggles.workspaceDirectoriesAvailable === true,
  ],
  [
    'native_directory_picker',
    (toggles) => toggles.nativeDirectoryPickerAvailable === true,
  ],
  [
    'workspace_runtime_stop',
    (toggles) => toggles.workspaceRuntimeStopAvailable === true,
  ],
  [
    'workspace_runtime',
    (toggles) => toggles.workspaceRuntimeAvailable === true,
  ],
  [
    'workspace_skills_config_runtime',
    (toggles) => toggles.workspaceRuntimeAvailable === true,
  ],
  [
    'skill_archive_install',
    (toggles) => toggles.workspaceRuntimeAvailable === true,
  ],
  [
    'skill_zip_file_source',
    (toggles) => toggles.workspaceRuntimeAvailable === true,
  ],
  [
    'workspace_local_open',
    (toggles) => toggles.localPathOpenAvailable === true,
  ],
  [
    'workspace_local_terminal',
    (toggles) => toggles.localTerminalOpenAvailable === true,
  ],
  [
    'workspace_qualified_acp',
    // The plural routes are pre-mounted for workspaces registered after app
    // creation, but the capability becomes meaningful only once a secondary
    // runtime exists. Until then the qualified primary route is only an alias
    // for the always-available legacy `/acp` surface.
    // （複数形のルートは、アプリ作成後に登録されるワークスペースのために事前に
    // マウントされているが、この機能が意味を持つのはセカンダリのランタイムが存在して
    // から。それまでは、修飾付きのプライマリ用ルートは常に使える旧来の `/acp` の
    // 別名にすぎない）
    (toggles) =>
      toggles.acpHttpEnabled === true &&
      toggles.multiWorkspaceSessionsEnabled === true,
  ],
  [
    'workspace_qualified_voice',
    // Like qualified ACP, the plural Voice surface is mounted ahead of time
    // but only becomes useful once the daemon has a secondary runtime.
    // （修飾付き ACP と同様、複数形の Voice 経路は事前にマウントされるが、
    // デーモンがセカンダリのランタイムを持って初めて役に立つ）
    (toggles) =>
      toggles.acpHttpEnabled === true &&
      toggles.multiWorkspaceSessionsEnabled === true,
  ],
  [
    'workspace_qualified_memory',
    (toggles) =>
      toggles.acpHttpEnabled === true &&
      toggles.multiWorkspaceSessionsEnabled === true,
  ],
  ['client_mcp_over_ws', (toggles) => toggles.clientMcpOverWsEnabled === true],
  ['cdp_tunnel_over_ws', (toggles) => toggles.cdpTunnelOverWsEnabled === true],
  [
    'browser_automation_mcp',
    (toggles) => toggles.browserAutomationMcpAvailable === true,
  ],
  [
    // Advertised whenever the `/voice/stream` WS endpoint exists. A configured
    // token (or `--require-auth`) no longer suppresses it: browsers can't set
    // an `Authorization` header on a WebSocket, so the Web Shell carries the
    // bearer token in the `Sec-WebSocket-Protocol` subprotocol, which the ACP
    // upgrade listener verifies (see acp-http/index.ts).
    //
    // 日本語
    // `/voice/stream` の WS エンドポイントが存在する限り広告する。トークンの設定
    // （や `--require-auth`）があってももう抑止しない。ブラウザは WebSocket に
    // `Authorization` ヘッダーを付けられないので、Web Shell はベアラートークンを
    // `Sec-WebSocket-Protocol` のサブプロトコルに載せて送り、ACP のアップグレード
    // リスナーがそれを検証する（acp-http/index.ts 参照）。
    // 【補足】他と違い `!== false` なので、未指定（undefined）でも広告される（既定で有効）。
    'voice_transcribe',
    (toggles) => toggles.voiceWsAvailable !== false,
  ],
  [
    'realtime_voice',
    (toggles) =>
      toggles.acpHttpEnabled === true && toggles.realtimeVoiceEnabled === true,
  ],
  [
    'realtime_voice_web',
    (toggles) =>
      toggles.acpHttpEnabled === true &&
      toggles.realtimeVoiceWebEnabled === true,
  ],
  ['web_terminal', (toggles) => toggles.acpHttpEnabled === true],
]);

// 【補足】レジストリに登録された全機能タグの凍結済み配列（広告候補の母集合）。
export const SERVE_FEATURES = Object.freeze(
  Object.keys(SERVE_CAPABILITY_REGISTRY) as ServeFeature[],
);

// 【補足】サポートするプロトコルバージョン配列内での位置。配列は古い順に並んでいる前提で、
// 位置の大小をバージョンの新旧比較に使う。
function serveProtocolVersionIndex(version: ServeProtocolVersion): number {
  return SUPPORTED_SERVE_PROTOCOL_VERSIONS.indexOf(version);
}

// 【補足】機能の導入バージョン（since）が、指定のプロトコルバージョン以前かどうか。
function isFeatureAvailableInProtocol(
  feature: ServeFeature,
  protocolVersion: ServeProtocolVersion,
): boolean {
  return (
    serveProtocolVersionIndex(SERVE_CAPABILITY_REGISTRY[feature].since) <=
    serveProtocolVersionIndex(protocolVersion)
  );
}

export function getRegisteredServeFeatures(): ServeFeature[] {
  return [...SERVE_FEATURES];
}

/** The hosted persona's curated tag set: exactly the registry entries
 * carrying `hostedPersona`, filtered to the current protocol. Membership
 * is a curation fact declared once — in the registry — so adding a tag to
 * the persona is a registry edit, and a second or third list cannot
 * exist to drift.
 *
 * 日本語
 * ホスト型ペルソナ（hosted persona）用に厳選されたタグ集合: レジストリのエントリーの
 * うち `hostedPersona` を持つものを、現在のプロトコルで絞り込んだものちょうど。
 * 所属は（レジストリで）一度だけ宣言される厳選情報なので、ペルソナへのタグ追加は
 * レジストリの編集で行い、ずれうる 2 つ目・3 つ目のリストは存在しえない。
 * 【補足】routes/capabilities.ts がホスト型ペルソナの応答を作るときに使う。 */
export function hostedPersonaServeFeatures(): ServeFeature[] {
  return SERVE_FEATURES.filter((feature) => {
    if (!isFeatureAvailableInProtocol(feature, SERVE_PROTOCOL_VERSION))
      return false;
    const entry = SERVE_CAPABILITY_REGISTRY[feature] as
      | { hostedPersona?: boolean }
      | undefined;
    return entry?.hostedPersona === true;
  });
}

// 【補足】実際に広告する機能タグを求める本体。(1) プロトコルバージョンで導入済みか、
// (2) 条件付きタグならトグル述語が true か、の 2 段で絞り込む。
// 引数はどちらも省略可能（既定値付き引数）で、省略時は現行プロトコル・全トグル無効。
export function getAdvertisedServeFeatures(
  protocolVersion: ServeProtocolVersion = SERVE_PROTOCOL_VERSION,
  toggles: AdvertiseFeatureToggles = {},
): ServeFeature[] {
  return SERVE_FEATURES.filter((feature) => {
    if (!isFeatureAvailableInProtocol(feature, protocolVersion)) return false;
    // Conditional tags route through the per-feature toggle predicate;
    // baseline tags (no Map entry) advertise unconditionally. Without
    // this gate every daemon would advertise the conditional tags
    // regardless of operator opt-in, breaking the "tag presence =
    // behavior is on" contract clients depend on.
    //
    // 日本語
    // 条件付きタグは機能ごとのトグル述語を通し、ベースラインのタグ（Map にエントリーが
    // 無いもの）は無条件で広告する。このゲートが無いと、運用者がオプトインしたかに
    // 関係なく全デーモンが条件付きタグを広告してしまい、クライアントが依存する
    // 「タグがある = その振る舞いが有効」という契約が壊れる。
    const predicate = CONDITIONAL_SERVE_FEATURES.get(feature);
    if (predicate !== undefined) return predicate(toggles);
    return true;
  });
}

// 【補足】トグルをすべて無効とした場合の広告タグ（ベースライン + 既定で有効なもの）。
export function getServeFeatures(): ServeFeature[] {
  return getAdvertisedServeFeatures();
}

// 【補足】`/capabilities` 応答の protocolVersions（現行バージョンとサポート一覧）を作る。
export function getServeProtocolVersions(): ServeProtocolVersions {
  return {
    current: SERVE_PROTOCOL_VERSION,
    supported: [...SUPPORTED_SERVE_PROTOCOL_VERSIONS],
  };
}
