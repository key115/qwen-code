/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）が `GET /capabilities` で広告（advertise）する
// 「機能タグ（capability tag / feature）」の正規の一覧（レジストリ）を定義する。
// - クライアント（SDK・web-shell・チャネル等）は、あるルートや振る舞いを使う前に
//   「デーモンがそのタグを広告しているか」を事前確認（pre-flight）し、古いデーモンとの互換性を保つ。
//   例: `slow_client_warning` が無いデーモンには `?maxQueued=N` を付けない。
// - デーモン側は packages/cli/src/serve/capabilities.ts がこのレジストリを元に実際に広告するタグを組み立てる
//   （条件付きタグ = CONDITIONALLY と書かれたものは、設定や起動フラグ次第で省かれる）。
// - web-shell の client/daemon/chat-capabilities.ts などは ServeFeature 型を使って網羅性をコンパイル時に検査する。
// 新しい振る舞いには新しいタグを足す、というのがこのプロジェクトの慣習（下のコメント群を参照）。

// 【補足】serve プロトコルの現在のバージョン。`as const` で型を string ではなくリテラル型 'v1' に固定する。
export const SERVE_PROTOCOL_VERSION = 'v1' as const;

// 【補足】このクライアント（SDK）が対応しているプロトコルバージョンの一覧。
export const SUPPORTED_SERVE_PROTOCOL_VERSIONS = [
  SERVE_PROTOCOL_VERSION,
] as const;

// 【補足】`(typeof 配列)[number]` は「その配列の要素の型」を取り出す TypeScript の型演算。
// ここでは 'v1' になる。バージョンを配列に追加すれば型も自動的に広がる。
export type ServeProtocolVersion =
  (typeof SUPPORTED_SERVE_PROTOCOL_VERSIONS)[number];

// 【補足】`/capabilities` 応答に含まれるバージョン情報（現在のもの・対応しているもの）の形。
export interface ServeProtocolVersions {
  current: ServeProtocolVersion;
  supported: ServeProtocolVersion[];
}

// 【補足】レジストリの各タグに付ける記述子（descriptor）。since = どのプロトコルバージョンから存在するか。
export interface ServeCapabilityDescriptor {
  since: ServeProtocolVersion;
  /**
   * Marks this tag as part of the hosted persona's curated wire set
   * (`hostedPersonaServeFeatures`). Declared only here, in the registry:
   * the persona adds a tag by setting this field, never by editing a list
   * at the route.
   *
   * 日本語
   * このタグがホスト型ペルソナ（hosted persona）向けに厳選された通信上のタグ集合
   * （`hostedPersonaServeFeatures`）に含まれることを示す。宣言はここ（レジストリ）でのみ行う:
   * ペルソナにタグを加えるにはこのフィールドを設定する。ルート側のリストを編集してはいけない。
   * 【補足】`hostedPersonaServeFeatures` は packages/cli/src/serve 側で、このフラグが true のタグを集めて作られる。
   */
  hostedPersona?: boolean;
  /**
   * Sub-mode names supported by this capability, when the feature has
   * more than one operating mode and clients benefit from feature-
   * detecting the active set. Optional — baseline tags (always-on,
   * single behavior) omit this field.
   *
   * 日本語
   * この機能がサポートするサブモード名。機能に複数の動作モードがあり、クライアントが
   * 有効なモードの組み合わせを機能検出（feature detection）できると便利な場合に使う。
   * 任意項目で、基本的なタグ（常に有効・単一の振る舞い）はこのフィールドを省略する。
   * 例: `mcp_guardrails: { modes: ['warn', 'enforce'] }`。
   */
  modes?: readonly string[];
}

// 【補足】機能タグのレジストリ本体。キーがタグ名、値が ServeCapabilityDescriptor。
// コメントの無いタグは、名前どおりのルート・機能がデーモンに存在することを示す（例: session_create = セッション作成）。
// 末尾の `as const satisfies Record<string, ServeCapabilityDescriptor>` について:
//   - `as const`: 値をリテラル型のまま固定し、キー名を型として取り出せるようにする（下の ServeFeature）。
//   - `satisfies`: 型を「広げずに」各値が ServeCapabilityDescriptor に合っているかだけを検査する。
//     Java でいえば「実装が interface に適合するかをコンパイラにチェックさせるが、変数の型は具体型のまま」に近い。
export const SERVE_CAPABILITY_REGISTRY = {
  health: { since: 'v1' },
  daemon_status: { since: 'v1' },
  daemon_update: { since: 'v1' },
  capabilities: { since: 'v1' },
  session_create: { since: 'v1' },
  hosted_harness_private_v1: { since: 'v1', hostedPersona: true },
  // The Hosted Harness can open journals containing message.delta records;
  // a control plane refuses older Harness builds at negotiation instead of
  // failing every Session open (G3).
  //
  // 日本語
  // ホスト型ハーネス（Hosted Harness）は message.delta レコードを含むジャーナルを開ける。
  // コントロールプレーンは、すべてのセッションを開くたびに失敗させるのではなく、
  // ネゴシエーションの時点で古いハーネスのビルドを拒否できる（G3）。
  managed_session_journal_delta_v1: { since: 'v1', hostedPersona: true },
  session_startup_config: { since: 'v1' },
  session_id_override: { since: 'v1' },
  session_scope_override: { since: 'v1' },
  session_load: { since: 'v1' },
  session_resume: { since: 'v1' },
  // Deprecated alias — kept until @agentclientprotocol/sdk graduates
  // the underlying ACP method from unstable_resumeSession to resumeSession.
  //
  // 日本語
  // 非推奨の別名。@agentclientprotocol/sdk が下位の ACP メソッドを unstable_resumeSession から
  // resumeSession に昇格させるまでは残しておく。
  unstable_session_resume: { since: 'v1' },
  session_list: { since: 'v1' },
  session_last_user_prompt_sort: { since: 'v1' },
  session_catalog_batch: { since: 'v1' },
  // Aggregate persisted session counts via
  // `GET /workspace/:id/session-info` (and the plural
  // `/workspaces/:workspace/session-info` twin). Performs a disk scan of
  // local JSONL files — advertised so clients can discover it, but the
  // response itself marks `expensive: true` / `cost: "disk_scan"` and
  // must not be polled in a tight loop.
  //
  // 日本語
  // 永続化されたセッション数の集計を `GET /workspace/:id/session-info`（と複数形の
  // `/workspaces/:workspace/session-info`）で提供する。ローカルの JSONL ファイルをディスク走査するため、
  // クライアントが発見できるよう広告はするが、レスポンス自体に `expensive: true` / `cost: "disk_scan"`
  // が付いており、短い間隔でポーリングしてはいけない。
  session_info: { since: 'v1' },
  session_source_metadata: { since: 'v1' },
  session_side_task: { since: 'v1' },
  // `POST /session/:id/sub-sessions`: a person starts or follows up a
  // sub-session of the open session, in its workspace or another one.
  //
  // 日本語
  // `POST /session/:id/sub-sessions`: 開いているセッションのサブセッションを、同じワークスペースまたは
  // 別のワークスペースで開始したり、続きの指示を送ったりする。
  session_sub_session_send: { since: 'v1' },
  session_prompt: { since: 'v1' },
  session_turn_status: { since: 'v1' },
  // `POST /session/:id/feedback` records a per-turn satisfied/not-satisfied
  // mark into the owning session's telemetry pipeline (`user_feedback`).
  // Clients pre-flight this tag before offering the marks; older daemons
  // keep the answer footer unchanged.
  //
  // 日本語
  // `POST /session/:id/feedback` は、ターン単位の「満足 / 不満足」の評価を所有セッションの
  // テレメトリーパイプライン（`user_feedback`）に記録する。クライアントは評価ボタンを出す前に
  // このタグを事前確認する。古いデーモンでは回答のフッターは変わらない。
  session_turn_feedback: { since: 'v1' },
  // Prompts and mid-turn messages reference session-scoped image and file
  // attachments by their stored filename.
  //
  // 日本語
  // プロンプトやターン途中のメッセージは、セッション単位の画像・ファイル添付を保存済みファイル名で参照する。
  session_attachments: { since: 'v1' },
  session_attachment_chunk_upload: { since: 'v1' },
  session_attachment_list: { since: 'v1' },
  session_mid_turn_message_mutation: { since: 'v1' },
  // Daemon-owned reconciliation surface for mid-turn messages:
  // `GET /session/:id/mid-turn-messages` returns the messages still waiting
  // in the queue plus bounded settled/promoted id rings. Clients pre-flight
  // this tag before calling the route; an
  // older daemon without it leaves them on the legacy client-fallback
  // behavior. Client-generated message ids make retries idempotent.
  //
  // 日本語
  // ターン途中メッセージ（mid-turn message: エージェント実行中にユーザーが追加で送るメッセージ）を
  // デーモン側で突き合わせるための API: `GET /session/:id/mid-turn-messages` は、まだキューで待っている
  // メッセージと、上限付きの「処理済み / 昇格済み」ID のリング（循環バッファ）を返す。
  // クライアントはこのルートを呼ぶ前にこのタグを事前確認する。タグが無い古いデーモンでは、
  // 従来のクライアント側フォールバック動作のままになる。クライアントが生成したメッセージ ID により、
  // 再試行は冪等（idempotent）になる。
  session_mid_turn_message_query: { since: 'v1' },
  // `POST /session/:id/mid-turn-messages/send-now` asks the agent to deliver
  // the queued mid-turn messages now instead of at its next tool boundary:
  // a streaming model response is cut short, and a turn whose response has
  // started a tool call, or whose tools run, ends and the queued messages
  // follow the prompt FIFO.
  //
  // 日本語
  // `POST /session/:id/mid-turn-messages/send-now` は、キュー中のターン途中メッセージを
  // 次のツール境界まで待たずに今すぐ届けるようエージェントに依頼する:
  // ストリーミング中のモデル応答は途中で打ち切られ、応答がツール呼び出しを開始済み、または
  // ツール実行中のターンは終了し、キューのメッセージがプロンプトとして FIFO 順に続く。
  session_mid_turn_send_now: { since: 'v1' },
  session_cancel: { since: 'v1' },
  session_events: { since: 'v1' },
  session_artifacts: { since: 'v1' },
  session_artifacts_persistence: { since: 'v1' },
  session_artifact_library: { since: 'v1' },
  workspace_artifact_library: { since: 'v1' },
  workspace_artifact_library_stream: { since: 'v1' },
  session_sources: { since: 'v1' },
  generated_ui_state: { since: 'v1' },
  // Daemon emits `slow_client_warning` synthetic frames at 75% queue
  // fill and honors `?maxQueued=N` (range [16, 2048]) on
  // `GET /session/:id/events`. Old daemons silently lack both — SDK
  // clients pre-flight this tag before opting in.
  //
  // 日本語
  // デーモンはキューが 75% 埋まると合成フレーム `slow_client_warning` を送り、
  // `GET /session/:id/events` で `?maxQueued=N`（範囲 [16, 2048]）を受け付ける。
  // 古いデーモンはどちらも持たない（黙って無視する）ため、SDK クライアントは使う前にこのタグを事前確認する。
  slow_client_warning: { since: 'v1' },
  // SDK consumers can detect `KnownDaemonEvent` schema support without
  // pinning against this SDK release — `narrowDaemonEvent` falls back
  // to `kind: 'unknown'` for daemons that don't advertise the tag,
  // so the tag is purely informational.
  //
  // 日本語
  // SDK 利用者は、この SDK リリースに固定しなくても `KnownDaemonEvent` スキーマ対応を検出できる。
  // タグを広告しないデーモンに対して `narrowDaemonEvent` は `kind: 'unknown'` にフォールバックするので、
  // このタグは純粋に情報提供用である。
  typed_event_schema: { since: 'v1' },
  session_set_model: { since: 'v1' },
  client_identity: { since: 'v1' },
  client_heartbeat: { since: 'v1' },
  session_permission_vote: { since: 'v1' },
  permission_vote: { since: 'v1' },
  workspace_mcp: { since: 'v1' },
  workspace_skills: { since: 'v1' },
  workspace_skills_config_runtime: { since: 'v1' },
  workspace_providers: { since: 'v1' },
  workspace_acp_preheat: { since: 'v1' },
  workspace_acp_status: { since: 'v1' },
  auth_provider_install: { since: 'v1' },
  // Workspace memory CRUD (`GET/POST /workspace/memory`). Daemon exposes
  // hierarchical QWEN.md state and accepts append/replace writes scoped
  // to either the bound workspace or the global ~/.qwen directory.
  //
  // 日本語
  // ワークスペースのメモリ CRUD（`GET/POST /workspace/memory`）。デーモンは階層的な QWEN.md の状態を
  // 公開し、バインドされたワークスペースまたはグローバルな ~/.qwen ディレクトリを対象とした
  // 追記 / 置換の書き込みを受け付ける。
  workspace_memory: { since: 'v1' },
  memory_import_v1: { since: 'v1' },
  workspace_memory_remember: {
    since: 'v1',
    modes: ['workspace', 'clean'],
  },
  // Explicit remember targets and scoped forget (`scope` parameter). Old
  // daemons silently ignore an unknown `scope`, so the SDK pre-flights the
  // matching tag before sending one. The sibling no-op behavior change — a
  // zero-write remember now fails `remember_no_update` instead of completing
  // with 'No memory files updated.' — is deliberately untagged: it changes a
  // task's terminal outcome, not the surface shape, and every client sees it
  // as a typed `failed` task status that cannot be mistaken for success.
  //
  // 日本語
  // remember（記憶）の明示的な保存先指定と、範囲指定付きの forget（忘却）（`scope` パラメータ）。
  // 古いデーモンは未知の `scope` を黙って無視するため、SDK は送る前に対応するタグを事前確認する。
  // 兄弟的な no-op の振る舞い変更 — 何も書き込まなかった remember が、'No memory files updated.' で
  // 完了するのではなく `remember_no_update` で失敗するようになったこと — は意図的にタグを付けていない。
  // これは画面上の形ではなくタスクの最終結果を変えるだけで、どのクライアントにも型付きの `failed`
  // タスク状態として見え、成功と取り違えることはないため。
  workspace_memory_remember_project_scope: { since: 'v1' },
  workspace_memory_remember_user_scope: { since: 'v1' },
  workspace_memory_forget: { since: 'v1' },
  workspace_memory_forget_scope: { since: 'v1' },
  workspace_memory_dream: { since: 'v1' },
  // Workspace agents CRUD (`GET/POST /workspace/agents` +
  // `GET/POST/DELETE /workspace/agents/:agentType`). Wraps
  // `SubagentManager` over HTTP so remote clients can list / read /
  // create / update / delete project- and user-level subagent
  // definitions. Built-in / extension agents stay read-only.
  //
  // 日本語
  // ワークスペースのエージェント CRUD（`GET/POST /workspace/agents` と
  // `GET/POST/DELETE /workspace/agents/:agentType`）。`SubagentManager` を HTTP 越しに包み、
  // リモートクライアントがプロジェクト / ユーザーレベルのサブエージェント定義を一覧・読み取り・作成・
  // 更新・削除できるようにする。組み込み / 拡張機能由来のエージェントは読み取り専用のまま。
  workspace_agents: { since: 'v1' },
  workspace_agent_generate: { since: 'v1' },
  // Persistent workspace Agents answering @-mentions in chat sessions
  // (`/workspaces/:workspace/agent/*`). Conditional on the
  // `experimental.agentCollaboration` opt-in. Whether the routes exist at all
  // is settled at daemon startup, but the tag is recomputed per response, so a
  // workspace opting in or out afterwards is seen on the next request. A client
  // that sees it absent must not render the collaboration surface rather than
  // render it and let the calls 404. Distinct from `workspace_agents` above,
  // which is unconditional subagent-definition CRUD.
  //
  // 日本語
  // チャットセッション内の @メンションに応答する、永続的なワークスペースエージェント
  // （`/workspaces/:workspace/agent/*`）。`experimental.agentCollaboration` のオプトインが条件。
  // ルート自体が存在するかはデーモン起動時に決まるが、タグはレスポンスごとに再計算されるので、
  // 後からワークスペースがオプトイン / アウトすれば次のリクエストで反映される。
  // タグが無いのを見たクライアントは、協調機能の画面を描画して呼び出しを 404 にさせるのではなく、
  // そもそも描画してはいけない。上の `workspace_agents`（無条件のサブエージェント定義 CRUD）とは別物。
  agent_collaboration_v1: { since: 'v1' },
  workspace_env: { since: 'v1' },
  workspace_preflight: { since: 'v1' },
  session_context: { since: 'v1' },
  session_context_usage: { since: 'v1' },
  session_supported_commands: { since: 'v1' },
  session_tasks: { since: 'v1' },
  session_agents: { since: 'v1' },
  session_agent_trace: { since: 'v1' },
  scheduled_task_session_reuse: { since: 'v1' },
  // Item mutations honor expectedSessionId and reject ambiguous ids rather
  // than acting on an arbitrary matching legacy task.
  //
  // 日本語
  // 項目の変更操作は expectedSessionId を尊重し、曖昧な ID は、一致した任意のレガシータスクに
  // 作用するのではなく拒否する。
  scheduled_task_owner_selection: { since: 'v1' },
  // Scheduled tasks accept a `gate`: a command run at each fire outside the
  // model, so a quiet watch costs no turn. Clients that send `gate` to an
  // older daemon would have it silently dropped on POST.
  //
  // 日本語
  // スケジュールタスクは `gate` を受け付ける: 発火のたびにモデルの外で実行されるコマンドで、
  // 何も起きていない監視ではターンを消費しない。古いデーモンに `gate` を送ると、POST 時に黙って捨てられてしまう。
  scheduled_task_gate: { since: 'v1' },
  // `GET /autofix-pr/watches` and its workspace-qualified form: the
  // `/autofix-pr` watches of a workspace's clone, as `qwen autofix-pr status`
  // lists them.
  //
  // 日本語
  // `GET /autofix-pr/watches` とそのワークスペース修飾版: ワークスペースのクローンにおける
  // `/autofix-pr` の監視一覧を、`qwen autofix-pr status` が表示するのと同じ形で返す。
  autofix_pr_watches: { since: 'v1' },
  session_monitor_tool_correlation: { since: 'v1' },
  session_stats: { since: 'v1' },
  session_lsp: { since: 'v1' },
  session_resources: { since: 'v1' },
  session_status: { since: 'v1' },
  session_close: { since: 'v1' },
  session_archive: { since: 'v1' },
  session_archive_idle_guard: { since: 'v1' },
  session_storage_conflict_repair: { since: 'v1' },
  session_metadata: { since: 'v1' },
  session_organization: { since: 'v1' },
  session_export: { since: 'v1' },
  standalone_sessions_v1: { since: 'v1' },
  standalone_session_options_v1: { since: 'v1' },
  session_transcript: { since: 'v1' },
  session_transcript_pagination: { since: 'v1' },
  session_turn_navigation: { since: 'v1' },
  // Daemon supports the MCP client guardrail surface: an in-process
  // counter exposed on `GET /workspace/mcp`, a `--mcp-client-budget=N`
  // flag with `--mcp-budget-mode={enforce, warn, off}`, and a
  // `disabledReason: 'budget'` tag on per-server cells when refused at
  // discovery. `modes` enumerates the implemented behaviors.
  //
  // 日本語
  // デーモンが MCP クライアントのガードレール（guardrail: 安全上の上限）機能に対応している:
  // `GET /workspace/mcp` で公開されるプロセス内カウンター、`--mcp-client-budget=N` フラグと
  // `--mcp-budget-mode={enforce, warn, off}`、そして探索時に拒否されたサーバーのセルに付く
  // `disabledReason: 'budget'` タグ。`modes` は実装済みの振る舞いを列挙する。
  mcp_guardrails: { since: 'v1', modes: ['warn', 'enforce'] },
  workspace_mcp_manage: { since: 'v1' },
  // Daemon emits typed push events for MCP budget state crossings:
  // `mcp_budget_warning` and `mcp_child_refused_batch`. Always-on;
  // orthogonal to `mcp_guardrails` (the snapshot surface).
  //
  // 日本語
  // デーモンは MCP の予算（budget）状態が閾値をまたいだときに型付きのプッシュイベント
  // `mcp_budget_warning` と `mcp_child_refused_batch` を送る。常に有効で、
  // `mcp_guardrails`（スナップショットの機能）とは独立している。
  mcp_guardrail_events: { since: 'v1' },
  // Managed ACP invokes an authenticated external policy provider exactly once
  // at the final tool-execution boundary. Advertised only after the required
  // provider completed its startup handshake.
  //
  // 日本語
  // マネージド ACP は、ツール実行の最終境界で、認証済みの外部ポリシープロバイダーをちょうど 1 回呼び出す。
  // 必須のプロバイダーが起動時のハンドシェイクを完了した後でだけ広告される。
  external_tool_guard: { since: 'v1', modes: ['required'] },
  // Always-on. Daemon supports runtime MCP server mutation via
  // `POST /workspace/mcp/servers` (add) and
  // `DELETE /workspace/mcp/servers/:name` (remove). SDK clients
  // pre-flight this tag before calling those routes.
  //
  // 日本語
  // 常に有効。デーモンは `POST /workspace/mcp/servers`（追加）と `DELETE /workspace/mcp/servers/:name`
  // （削除）による実行時の MCP サーバー変更に対応している。SDK クライアントはこれらのルートを呼ぶ前に
  // このタグを事前確認する。
  mcp_server_runtime_mutation: { since: 'v1' },
  // Daemon supports the read-only workspace file surface:
  // `GET /file`, `GET /list`, `GET /glob`, `GET /stat`. The four
  // routes are gated as a single feature because they share the same
  // backing `WorkspaceFileSystem` boundary and failure shape.
  //
  // 日本語
  // デーモンは読み取り専用のワークスペースファイル機能 `GET /file`、`GET /list`、`GET /glob`、
  // `GET /stat` に対応している。4 つのルートは同じ `WorkspaceFileSystem` 境界と失敗形式を共有するため、
  // 1 つの機能としてまとめて扱う。
  workspace_file_read: { since: 'v1' },
  // Daemon supports bounded raw byte reads via `GET /file/bytes`.
  // Separate from `workspace_file_read` because older daemons may
  // advertise the text/list/stat/glob surface without byte-window
  // support.
  //
  // 日本語
  // デーモンは `GET /file/bytes` による上限付きの生バイト読み取りに対応している。
  // 古いデーモンはバイト範囲読み取り無しでテキスト / list / stat / glob 機能だけを広告し得るため、
  // `workspace_file_read` とは別タグにしている。
  workspace_file_bytes: { since: 'v1' },
  // Daemon supports byte-cursor paging on `GET /file`: responses carry
  // `nextCursor`/`hasMore` and requests accept `cursor`. A separate tag from
  // `workspace_file_read` because the convention here is that new behavior
  // gets a new tag — a client that preflighted the old one must not silently
  // receive a surface it cannot recognise. Same split as
  // `workspace_file_bytes` from `workspace_file_read`, and
  // `session_transcript_pagination` from `session_transcript`.
  //
  // 日本語
  // デーモンは `GET /file` でのバイトカーソル方式のページングに対応している: レスポンスに
  // `nextCursor`/`hasMore` が付き、リクエストで `cursor` を受け付ける。`workspace_file_read` と別タグなのは、
  // 「新しい振る舞いには新しいタグ」という慣習のため。古いタグを事前確認したクライアントが、
  // 認識できない形のレスポンスを黙って受け取ってはいけない。`workspace_file_bytes` と
  // `workspace_file_read`、`session_transcript_pagination` と `session_transcript` の分け方と同じ。
  workspace_file_read_cursor: { since: 'v1' },
  // Daemon supports hash-aware text mutation routes
  // (`POST /file/write`, `POST /file/edit`) behind the strict mutation
  // gate. Clients should still pre-flight `require_auth` separately for
  // deployment posture; this tag only means the route contract exists.
  //
  // 日本語
  // デーモンはハッシュを考慮したテキスト変更ルート（`POST /file/write`, `POST /file/edit`）に、
  // 厳格な変更ゲート（mutation gate）付きで対応している。デプロイ形態の確認としては
  // クライアントは別途 `require_auth` を事前確認すべき。このタグは「ルートの契約が存在する」ことだけを意味する。
  // 【補足】ハッシュを考慮 = 読み取り時のハッシュを送り、ファイルが他者に変更されていたら書き込みを拒否する
  // 楽観的ロック（optimistic locking）の仕組み、と推測される。【推測】
  workspace_file_write: { since: 'v1' },
  // Daemon hosts binary file upload (`POST /file/upload`) behind the strict
  // mutation gate. Uploads never overwrite; occupied names auto-number. New
  // route contract = new tag (same split as `workspace_file_bytes` from
  // `workspace_file_read`). The advertised upload byte cap is surfaced via
  // `limits.maxWorkspaceFileUploadBytes`.
  //
  // 日本語
  // デーモンは厳格な変更ゲートの背後でバイナリファイルのアップロード（`POST /file/upload`）を提供する。
  // アップロードは既存ファイルを上書きせず、名前が使われていれば自動で番号を振る。新しいルート契約 = 新しいタグ
  // （`workspace_file_bytes` と `workspace_file_read` の分け方と同じ）。広告されるアップロードの
  // バイト上限は `limits.maxWorkspaceFileUploadBytes` で公開される。
  workspace_file_upload: { since: 'v1' },
  turn_skill_file_snapshot: { since: 'v1' },
  turn_skill_session_effects_check: { since: 'v1' },
  turn_extension_store_lease: { since: 'v1' },
  session_retire_if_idle: { since: 'v1' },
  // Qualified-only deletion of regular files in trusted local workspaces.
  // （訳）信頼済みのローカルワークスペースで、通常ファイルの削除をワークスペース修飾ルートでのみ行う。
  workspace_file_delete: { since: 'v1' },
  workspace_directory_create: { since: 'v1' },
  workspace_directory_delete: { since: 'v1' },
  // Daemon hosts the session-level approval-mode
  // control route `POST /session/:id/approval-mode` (gated by the
  // mutation gate, strict). The route accepts `{mode, persist?}` —
  // `persist:true` also writes `tools.approvalMode` to workspace
  // settings via the daemon's `loadedSettings` handle. SDK helper:
  // `DaemonClient.setSessionApprovalMode`.
  //
  // 日本語
  // デーモンはセッション単位の承認モード（approval mode）制御ルート `POST /session/:id/approval-mode`
  // を提供する（厳格な変更ゲート付き）。ルートは `{mode, persist?}` を受け付け、`persist:true` の場合は
  // デーモンの `loadedSettings` を通じてワークスペース設定に `tools.approvalMode` も書き込む。
  // SDK のヘルパー: `DaemonClient.setSessionApprovalMode`。
  session_approval_mode_control: { since: 'v1' },
  // `POST /workspace/tools/:name/enable` toggles a
  // tool name in the workspace's `tools.disabled` settings list. The
  // bridge writes the settings file directly (no ACP roundtrip) and
  // fan-outs a `tool_toggled` event to all live session SSE buses.
  // Already-registered tools in active sessions are NOT retroactively
  // unregistered — the toggle takes effect on the next ACP child spawn
  // (`tools.disabled` is consulted at `Config` construction time).
  //
  // 日本語
  // `POST /workspace/tools/:name/enable` は、ワークスペースの `tools.disabled` 設定リスト内のツール名を
  // 切り替える。ブリッジは設定ファイルを直接書き込み（ACP の往復無し）、すべての稼働中セッションの
  // SSE バスに `tool_toggled` イベントを配信する。稼働中セッションで既に登録済みのツールは遡って
  // 登録解除されない。切り替えは次に ACP 子プロセスを起動したときに有効になる
  // （`tools.disabled` は `Config` 構築時に参照されるため）。
  workspace_tool_toggle: { since: 'v1' },
  workspace_skill_settings_toggle: { since: 'v1' },
  workspace_skill_settings_batch_toggle: { since: 'v1' },
  user_skill_activation: { since: 'v1' },
  workspace_session_refresh: { since: 'v1' },
  extension_batch_activation_v2: { since: 'v1' },
  // Extension activation commits do not refresh active sessions. Clients that
  // need immediate runtime application must submit the independent refresh
  // operation after the activation operation commits.
  //
  // 日本語
  // 拡張機能の有効化コミットは稼働中セッションをリフレッシュしない。すぐに実行時へ反映させたい
  // クライアントは、有効化操作のコミット後に独立したリフレッシュ操作を送る必要がある。
  extension_activation_explicit_refresh: { since: 'v1' },
  workspace_skill_manage: { since: 'v1' },
  // Native archive sources also support owner-scoped installation receipts.
  // （訳）ネイティブのアーカイブソースは、所有者単位のインストール受領記録（receipt）にも対応する。
  skill_archive_install: { since: 'v1' },
  skill_zip_file_source: { since: 'v1' },
  // `GET /brand` — the Web Shell's product name and logo, resolved from the
  // operator settings scopes. Unconditional because the route is registered
  // unconditionally. Advertised so a host can preflight rather than issue the
  // request and swallow a 404 from a daemon too old to have it.
  //
  // 日本語
  // `GET /brand` — Web Shell の製品名とロゴ。運営者（operator）の設定スコープから解決される。
  // ルートが無条件に登録されるのでタグも無条件。リクエストを投げて古いデーモンの 404 を握りつぶすのではなく、
  // ホストが事前確認できるよう広告している。
  web_shell_brand: { since: 'v1' },
  workspace_settings: { since: 'v1' },
  workspace_model_preferences: { since: 'v1' },
  // `GET /workspace/permissions` is always available when this tag is
  // advertised. `POST /workspace/permissions` updates the active ACP
  // child and returns `permission_session_required` when no live ACP
  // session exists; the tag means the route contract exists, not that
  // the current daemon state can accept a write.
  //
  // 日本語
  // このタグが広告されていれば `GET /workspace/permissions` は常に利用できる。
  // `POST /workspace/permissions` は稼働中の ACP 子プロセスを更新し、稼働中の ACP セッションが無いときは
  // `permission_session_required` を返す。タグは「ルートの契約が存在する」ことを意味し、
  // 現在のデーモンの状態が書き込みを受け付けられることまでは意味しない。
  workspace_permissions: { since: 'v1' },
  workspace_voice: { since: 'v1' },
  workspace_voice_transcription: { since: 'v1', modes: ['batch'] },
  // Inspect bound workspace trust and request local operator action.
  // Recording the decision itself is the separate grant tag below.
  //
  // 日本語
  // バインドされたワークスペースの信頼状態を調べ、ローカルの運営者に操作を要求する。
  // 決定そのものを記録するのは下の別タグ（grant）。
  workspace_trust: { since: 'v1' },
  // Record the bound workspace as trusted in the local trusted-folders file.
  // This is the recovery path for Web Shell / Desktop clients, which cannot
  // render the terminal-only folder-trust prompt (#13130). The route sits
  // behind the strict mutation gate, so a caller already holds operator
  // authority over this daemon, and it has no revoke counterpart.
  // Advertised only where trust hot-reload applies the decision to the running
  // runtime without a daemon restart.
  //
  // 日本語
  // バインドされたワークスペースを、ローカルの trusted-folders ファイルに信頼済みとして記録する。
  // これはターミナル専用のフォルダ信頼プロンプトを表示できない Web Shell / Desktop クライアント向けの
  // 復旧手段（#13130）。ルートは厳格な変更ゲートの背後にあるので、呼び出し側は既にこのデーモンに対する
  // 運営者権限を持っており、取り消し（revoke）に相当するルートは無い。
  // 信頼のホットリロードによって、デーモンを再起動せずに稼働中のランタイムへ決定が反映される環境でのみ広告される。
  workspace_trust_grant: { since: 'v1' },
  // Workspace trust policy changes rebuild the affected runtime generation
  // without restarting the daemon. V2 trust status exposes convergence.
  //
  // 日本語
  // ワークスペースの信頼ポリシーの変更は、デーモンを再起動せずに該当ランタイムの世代（generation）を
  // 作り直す。V2 の信頼状態で収束状況が公開される。
  workspace_trust_hot_reload: { since: 'v1' },
  // `POST /workspace/init` scaffolds an empty `QWEN.md` (or the
  // workspace `context.fileName` value injected as `contextFilename`)
  // at the bound workspace root. Body: `{force?: boolean}`. Default
  // refuses with 409 when the file already exists; `force: true`
  // overwrites. Mechanical only — does NOT call the LLM. To AI-fill the
  // file, the caller should follow up with `POST /session/:id/prompt`.
  //
  // 日本語
  // `POST /workspace/init` は、バインドされたワークスペースのルートに空の `QWEN.md`（またはワークスペースの
  // `context.fileName` の値を `contextFilename` として注入したもの）を作る。ボディ: `{force?: boolean}`。
  // 既定ではファイルが既にあれば 409 で拒否し、`force: true` なら上書きする。機械的な処理だけで LLM は呼ばない。
  // AI に中身を埋めさせたい場合、呼び出し側は続けて `POST /session/:id/prompt` を送る。
  workspace_init: { since: 'v1' },
  // `POST /workspace/setup-github` installs the fixed
  // qwen-code-action workflow set into the bound workspace after
  // explicit consent. The route reuses the interactive `/setup-github`
  // release lookup, workflow download, and `.gitignore` update logic.
  //
  // 日本語
  // `POST /workspace/setup-github` は、明示的な同意の後、固定の qwen-code-action ワークフロー一式を
  // バインドされたワークスペースにインストールする。対話型の `/setup-github` と同じ、リリース検索・
  // ワークフローのダウンロード・`.gitignore` 更新のロジックを再利用する。
  workspace_github_setup: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs` lists the open pull requests
  // of the workspace's GitHub remote via the `gh` CLI (read-only). The tag
  // means the route contract exists; runtime availability of `gh` and its
  // auth is reported per-request through the `github_cli_unavailable` /
  // `github_prs_failed` error codes.
  //
  // 日本語
  // `GET /workspaces/:workspace/github/prs` は、`gh` CLI を使ってワークスペースの GitHub リモートの
  // オープンな PR を一覧する（読み取り専用）。タグはルート契約の存在を意味し、`gh` とその認証が
  // 実行時に使えるかはリクエストごとに `github_cli_unavailable` / `github_prs_failed` エラーコードで報告される。
  workspace_github_prs: { since: 'v1' },
  // `GET /workspaces/:workspace/github/prs/:number/files` returns one PR's
  // changed-file list and +/- scale for the delivery-unit change overview
  // (read-only). A separate tag so a client that preflighted
  // `workspace_github_prs` can tell whether the files route exists rather
  // than probing it optimistically; runtime `gh` availability is reported
  // per-request through `github_cli_unavailable` / `github_pr_files_failed`.
  //
  // 日本語
  // `GET /workspaces/:workspace/github/prs/:number/files` は、1 つの PR の変更ファイル一覧と +/- の規模を、
  // 配信単位の変更概要のために返す（読み取り専用）。別タグにしているのは、`workspace_github_prs` を事前確認した
  // クライアントが、楽観的に叩いてみるのではなく files ルートの有無を判別できるようにするため。
  // `gh` が実行時に使えるかはリクエストごとに `github_cli_unavailable` / `github_pr_files_failed` で報告される。
  workspace_github_pr_files: { since: 'v1' },
  // `GET /workspaces/:workspace/git/log?exclude=<ref,ref>` excludes commits
  // reachable from the listed single refs from the log window, so the change
  // overview can drop commits already covered by a bound PR. A separate tag
  // so a client does not pass `exclude` to a daemon that would ignore it and
  // return unfiltered entries; an unsafe ref refuses the fetch
  // (`available:false`) rather than running unscoped.
  //
  // 日本語
  // `GET /workspaces/:workspace/git/log?exclude=<ref,ref>` は、列挙された単一の ref から到達可能な
  // コミットをログの範囲から除外する。これにより変更概要は、バインド済み PR で既にカバーされたコミットを
  // 落とせる。別タグなのは、`exclude` を無視して未フィルタの結果を返すデーモンにクライアントが
  // それを渡さないようにするため。安全でない ref は、範囲を絞らずに実行するのではなく取得を拒否する
  // （`available:false`）。
  workspace_git_log_exclude_refs: { since: 'v1' },
  // `GET /workspaces/:workspace/git/worktrees` lists every worktree of the
  // workspace's repository, `GET .../git/worktrees/status?path=` reads one
  // listed worktree's working-tree counters, and
  // `POST .../git/worktrees/remove` removes one linked worktree by path,
  // leaving the repository's other registrations alone except where git
  // refuses per-path removal of a registration it has marked stale — usually
  // a directory that outlived its gitfile — which falls back to
  // `git worktree prune`. Removal refuses the main
  // worktree and any registered workspace outright, and a dirty or
  // session-hosting worktree unless the body carries `force: true` (409
  // `worktree_dirty` / `worktree_in_use` / `worktree_locked` /
  // `worktree_operation_in_progress` / `worktree_unmerged_commits` /
  // `worktree_status_unknown` / `worktree_nested_repository`, the last for a
  // submodule whose own repository the removal would delete — which git
  // itself only refuses while the checkout is still there, and which carries
  // `submodulesUnknown` instead when whether there is one could not be
  // checked). The
  // `worktree_is_workspace` refusal names the blocking workspace in
  // `workspaceCwd`, since it may be rooted below the worktree. Any
  // other refusal git makes on a non-forced removal that changed nothing,
  // for a checkout git can still reach, comes back as 409
  // `worktree_remove_refused` with git's own sentence in `detail`, so a
  // refusal `--force --force` would clear is not a dead end. A forced
  // removal's failure, and one git cannot validate, surface as git's error. Whichever
  // refusal answers, it carries everything else the same `force` would take. The session count spans every
  // registered workspace's current runtime, draining ones included, so a
  // worktree holding another workspace's session is refused too. A success
  // carries `directoryRemains` when the registration went and the directory
  // did not — an unfinished deletion, or the prune fallback, which deletes
  // no file in the working tree, though it does delete the registration's
  // admin directory and with it that worktree's HEAD, reflog and any
  // submodule repository.
  //
  // 日本語
  // 【補足】git worktree（1 つのリポジトリから複数の作業ディレクトリを作る git の機能）を扱う機能群。
  // - `GET /workspaces/:workspace/git/worktrees`: ワークスペースのリポジトリの全 worktree を一覧する。
  // - `GET .../git/worktrees/status?path=`: 一覧中の 1 つの worktree の作業ツリーのカウンター（変更数など）を読む。
  // - `POST .../git/worktrees/remove`: リンクされた worktree を 1 つ、パス指定で削除する。
  //   リポジトリの他の登録には触れない。ただし git が「古い（stale）」と判定した登録をパス単位で削除できない場合
  //   （たいていは gitfile より長生きしたディレクトリ）は `git worktree prune` にフォールバックする。
  // 削除の拒否条件:
  //   - メイン worktree と、登録済みワークスペースそのものは常に拒否。
  //   - 未コミットの変更がある、またはセッションが使用中の worktree は、ボディに `force: true` が無ければ 409 で拒否
  //     （`worktree_dirty` / `worktree_in_use` / `worktree_locked` / `worktree_operation_in_progress` /
  //     `worktree_unmerged_commits` / `worktree_status_unknown` / `worktree_nested_repository`。
  //     最後のものは、削除によって独自リポジトリごと消えてしまうサブモジュールがある場合で、git 自身はチェックアウトが
  //     残っている間しか拒否しない。サブモジュールの有無を確認できなかったときは代わりに `submodulesUnknown` が付く）。
  //   - `worktree_is_workspace` の拒否は、worktree の下位に置かれている可能性があるため、妨げているワークスペースを
  //     `workspaceCwd` で示す。
  //   - それ以外に、git がまだ到達できるチェックアウトについて、強制しない削除で何も変わらなかった git の拒否は、
  //     409 `worktree_remove_refused` として `detail` に git 自身のメッセージを入れて返す。
  //     これにより `--force --force` なら解消できる拒否が行き止まりにならない。
  //   - 強制削除の失敗や、git が検証できないものは git のエラーとしてそのまま表に出る。
  //   どの拒否で応答する場合も、同じ `force` で取り除かれるはずの他のすべての情報を併せて返す。
  // セッション数は、登録済みの全ワークスペースの現行ランタイム（draining 中も含む）を対象に数えるので、
  // 他のワークスペースのセッションを抱えた worktree も拒否される。
  // 成功時、登録は消えたがディレクトリが残った場合は `directoryRemains` が付く。これは削除が途中で終わったか、
  // prune フォールバックだった場合で、prune は作業ツリーのファイルを一切消さないが、登録の管理ディレクトリと
  // それに伴う worktree の HEAD・reflog・サブモジュールのリポジトリは削除する。
  workspace_git_worktrees: { since: 'v1' },
  // Read-only, bounded Git ignore classification for per-turn file summaries.
  // （訳）ファイル単位のターンごとの要約のための、読み取り専用・上限付きの Git ignore 判定。
  workspace_git_check_ignore: { since: 'v1' },
  // Workspace-scoped composer prompt and shell input history (`GET`/`POST`
  // `/workspace/input-history` and `/workspaces/:workspace/input-history`),
  // auto-recorded from admitted prompts, mid-turn messages, and shell runs so
  // desktop and mobile Web Shell sessions share history per workspace.
  //
  // 日本語
  // ワークスペース単位の、コンポーザーのプロンプト入力とシェル入力の履歴（`GET`/`POST`
  // `/workspace/input-history` と `/workspaces/:workspace/input-history`）。受け付けたプロンプト、
  // ターン途中のメッセージ、シェル実行から自動で記録され、デスクトップとモバイルの Web Shell セッションが
  // ワークスペースごとに履歴を共有できる。
  workspace_input_history: { since: 'v1' },
  // `POST /workspace/mcp/:server/restart` performs
  // a single-server MCP restart (disconnect + reconnect + rediscover)
  // through the ACP child's `McpClientManager`. Pre-checks the live
  // budget snapshot: when the target server is not
  // already in `reservedSlots` AND the live count would exceed the
  // configured budget under `enforce` mode, returns 200 with
  // `{restarted:false, skipped:true, reason:'budget_would_exceed'}`
  // rather than triggering a refusal cascade. Other skip reasons:
  // `'in_flight'` (concurrent discovery in progress), `'disabled'`
  // (server is configured but explicitly disabled).
  //
  // 日本語
  // `POST /workspace/mcp/:server/restart` は、ACP 子プロセスの `McpClientManager` を通じて
  // 単一の MCP サーバーを再起動する（切断 + 再接続 + 再探索）。事前に稼働中の予算スナップショットを確認し、
  // 対象サーバーが `reservedSlots` に含まれておらず、かつ `enforce` モードで稼働数が設定された予算を
  // 超えてしまう場合は、拒否の連鎖を起こす代わりに 200 で
  // `{restarted:false, skipped:true, reason:'budget_would_exceed'}` を返す。その他のスキップ理由:
  // `'in_flight'`（並行して探索中）、`'disabled'`（設定されているが明示的に無効化されている）。
  workspace_mcp_restart: { since: 'v1' },
  // Daemon hosts `POST /session/:id/recap`, which
  // generates a one-sentence "where did I leave off" summary by
  // running `generateSessionRecap` (`core/services/sessionRecap.ts`) as
  // a side-query against the fast model. Non-strict mutation gate —
  // posture mirrors `/session/:id/prompt` (token cost, not state
  // mutation). The route returns `{sessionId, recap}` where `recap`
  // may be `null` for too-short histories or transient model failures
  // (best-effort, never throws). SDK helper: `DaemonClient.recapSession`.
  //
  // 日本語
  // デーモンは `POST /session/:id/recap` を提供する。`generateSessionRecap`（`core/services/sessionRecap.ts`）を
  // 高速モデル（fast model）への副問い合わせとして実行し、「どこまでやったか」を 1 文で要約する。
  // 非厳格な変更ゲート — 扱いは `/session/:id/prompt` と同じ（状態の変更ではなくトークン費用の問題）。
  // ルートは `{sessionId, recap}` を返し、履歴が短すぎる場合や一時的なモデル失敗では `recap` が
  // `null` になり得る（ベストエフォートで例外は投げない）。SDK のヘルパー: `DaemonClient.recapSession`。
  session_recap: { since: 'v1' },
  // `POST /session/:id/mod-row` asks the session's Mods for a transcript row
  // the client draws (Mod row sites on the `desktop` surface). Returns
  // `{status:'unhooked'|'unanswered'}` or `{status:'answered', props?}`.
  // SDK helper: `DaemonClient.askSessionModRow`.
  //
  // 日本語
  // `POST /session/:id/mod-row` は、クライアントが描画するトランスクリプトの行をセッションの Mod に問い合わせる
  // （`desktop` サーフェス上の Mod 行の表示位置）。`{status:'unhooked'|'unanswered'}` または
  // `{status:'answered', props?}` を返す。SDK のヘルパー: `DaemonClient.askSessionModRow`。
  session_mod_rows: { since: 'v1' },
  // `POST /session/:id/generate` streams a stateless, tool-free model call.
  // The ACP child prefers fastModel and falls back to the main session model.
  //
  // 日本語
  // `POST /session/:id/generate` は、状態を持たずツールも使わないモデル呼び出しの結果をストリーミングで返す。
  // ACP 子プロセスは fastModel を優先し、無ければセッションのメインモデルにフォールバックする。
  session_generation: { since: 'v1' },
  // `POST /workspace/generate` runs the same stateless, tool-free generation
  // protocol against the resolved workspace runtime without a live session.
  //
  // 日本語
  // `POST /workspace/generate` は、同じステートレス・ツール無しの生成プロトコルを、稼働中のセッション無しで
  // 解決済みのワークスペースランタイムに対して実行する。
  workspace_generation: { since: 'v1' },
  // Side question (/btw) against the session's conversation context.
  // Single-turn, tool-free LLM call via runForkedAgent (cache path).
  //
  // 日本語
  // セッションの会話コンテキストに対する横からの質問（/btw）。
  // runForkedAgent による、単一ターン・ツール無しの LLM 呼び出し（キャッシュ経路を使う）。
  session_btw: { since: 'v1' },
  session_btw_stream: { since: 'v1' },
  // Direct daemon-side shell execution for an existing session.
  // Advertised CONDITIONALLY: operators must explicitly enable it and
  // either configure bearer auth or use trusted-loopback mode. Clients must
  // still send a session-bound X-Qwen-Client-Id when calling the route.
  //
  // 日本語
  // 既存セッションに対するデーモン側での直接シェル実行。
  // 条件付き（CONDITIONALLY）で広告: 運営者が明示的に有効化し、かつ bearer 認証を設定するか
  // 信頼済みループバック（trusted-loopback）モードを使う必要がある。クライアントはルート呼び出し時に
  // セッションに紐づいた X-Qwen-Client-Id を送らなければならない。
  session_shell_command: { since: 'v1' },
  // Daemon hosts a workspace-shared MCP transport
  // pool (`QwenAgent.mcpPool`); `GET /workspace/mcp` reflects pool-level
  // accounting (`entryCount`, `entrySummary` on each per-server cell).
  // Advertised CONDITIONALLY — the kill switch
  // `QWEN_SERVE_NO_MCP_POOL=1` env var falls back to per-session MCP
  // clients and the tag is omitted so SDK consumers
  // pre-flighting on the tag get accurate "pool is on" semantics.
  //
  // 日本語
  // デーモンはワークスペースで共有する MCP トランスポートのプール（`QwenAgent.mcpPool`）を持つ。
  // `GET /workspace/mcp` はプール単位の集計（各サーバーのセルの `entryCount`, `entrySummary`）を反映する。
  // 条件付きで広告 — 緊急停止スイッチ（kill switch）の環境変数 `QWEN_SERVE_NO_MCP_POOL=1` を設定すると
  // セッションごとの MCP クライアントにフォールバックし、タグも省かれる。これにより、タグで事前確認する
  // SDK 利用者は「プールが有効」という意味を正確に得られる。
  mcp_workspace_pool: { since: 'v1' },
  // `POST /workspace/mcp/:server/restart`
  // accepts an optional `?entryIndex=N` (or `*`) query parameter
  // and may return the new `{entries: RestartResult[]}` shape when
  // the pool holds multiple entries for the same server name (e.g.
  // sessions injected divergent OAuth headers). Single-entry
  // restarts continue to return the legacy `{restarted, durationMs}`
  // shape for compatibility with pre-F2 SDK clients. Advertised
  // CONDITIONALLY in lockstep with `mcp_workspace_pool`: pool
  // off → both tags absent, pool on → both tags present. Operators
  // pre-flighting on this tag can branch on whether the response
  // shape may include `entries[]`.
  //
  // 日本語
  // `POST /workspace/mcp/:server/restart` は省略可能なクエリ `?entryIndex=N`（または `*`）を受け付け、
  // 同じサーバー名に対してプールが複数のエントリを持つ場合（例: セッションごとに異なる OAuth ヘッダーが
  // 注入された場合）は新しい `{entries: RestartResult[]}` の形を返すことがある。単一エントリの再起動は、
  // F2 以前の SDK クライアントとの互換性のため従来の `{restarted, durationMs}` の形を返し続ける。
  // `mcp_workspace_pool` と連動して条件付きで広告: プール無効 → 両タグ無し、プール有効 → 両タグ有り。
  // このタグで事前確認する運営者は、レスポンスに `entries[]` が含まれ得るかで分岐できる。
  mcp_pool_restart: { since: 'v1' },
  // Daemon was booted with `--require-auth` (or
  // `requireAuth: true`), so even loopback callers must carry a bearer
  // token. Advertised CONDITIONALLY — only when the flag is on — so
  // SDK clients can branch on its presence to surface a clear "this
  // deployment requires auth" hint instead of speculatively trying
  // requests and parsing the resulting 401 body. Loopback developer
  // defaults (no flag) omit the tag, preserving the bit-for-bit shape
  // older clients expect.
  //
  // 日本語
  // デーモンが `--require-auth`（または `requireAuth: true`）付きで起動されているので、ループバックからの
  // 呼び出しでも bearer トークンが必要。条件付きで広告 — フラグが有効なときだけ — なので、SDK クライアントは
  // 投機的にリクエストして 401 のボディを解析する代わりに、タグの有無で「このデプロイは認証必須」という
  // 分かりやすい案内を出せる。ローカル開発の既定（フラグ無し）ではタグを省き、古いクライアントが
  // 期待する形をビット単位で保つ。
  require_auth: { since: 'v1' },
  // Daemon was booted with `--allow-origin <pattern>`
  // (at least one entry, including the `*` literal). Advertised
  // CONDITIONALLY — only when the flag is set — so browser SDK clients
  // can pre-flight whether the daemon will honor their cross-origin
  // request before issuing it (and parsing a 403). The configured
  // pattern list is intentionally NOT echoed in the capabilities
  // envelope — a browser client knows its own origin, and surfacing the
  // list would let an unauthenticated `/capabilities` reader
  // enumerate every trusted origin, which is useful recon for a
  // misconfigured deployment.
  //
  // 日本語
  // デーモンが `--allow-origin <pattern>`（少なくとも 1 件。`*` そのものも含む）付きで起動されている。
  // 条件付きで広告 — フラグが設定されているときだけ — なので、ブラウザの SDK クライアントは
  // クロスオリジンのリクエストを送る前に（そして 403 を解析する前に）デーモンが受け入れるかを事前確認できる。
  // 設定されたパターン一覧は意図的に capabilities の応答に含めない — ブラウザのクライアントは自分の
  // オリジンを知っているし、一覧を公開すると認証無しで `/capabilities` を読める者が信頼済みオリジンを
  // すべて列挙でき、設定ミスのあるデプロイに対する偵察（recon）に役立ってしまうため。
  allow_origin: { since: 'v1' },
  // Daemon exposes the device-flow auth surface
  // (`POST /workspace/auth/device-flow`, GET/DELETE on `/:id`, and
  // `GET /workspace/auth/status`). Advertised UNCONDITIONALLY: the
  // routes themselves return `400 unsupported_provider` if the daemon
  // can't satisfy a specific provider, so clients always probe via the
  // route. The list of supported providers is surfaced through the
  // status route (extension data on `/capabilities` would inflate the
  // descriptor shape; we keep the registry uniform).
  //
  // 日本語
  // デーモンはデバイスフロー認証の機能（`POST /workspace/auth/device-flow`、`/:id` への GET/DELETE、
  // `GET /workspace/auth/status`）を公開する。無条件（UNCONDITIONALLY）に広告: デーモンが特定の
  // プロバイダーに対応できない場合はルート自体が `400 unsupported_provider` を返すので、クライアントは
  // 常にルートで確かめる。対応プロバイダーの一覧は status ルートで公開する（`/capabilities` に拡張データを
  // 載せると記述子の形が膨らむため、レジストリの形は統一しておく）。
  auth_device_flow: { since: 'v1' },
  // 【補足】ツール実行の許可要求を複数クライアントでどう裁定するかの方式:
  // 最初に応答した人 / 指定された人 / 合議 / ローカルのみ、をモードとして広告する。
  permission_mediation: {
    since: 'v1',
    modes: ['first-responder', 'designated', 'consensus', 'local-only'],
  },
  prompt_absolute_deadline: { since: 'v1' },
  writer_idle_timeout: { since: 'v1' },
  non_blocking_prompt: { since: 'v1' },
  session_language: { since: 'v1' },
  // Sessionless user-level language sync (`POST /language`) for hosts that
  // switch language before any session exists (issue #10234). Advertised
  // CONDITIONALLY with `workspace_settings`: the route persists user-scope
  // settings, so daemons without settings persistence omit the tag and
  // return 404.
  //
  // 日本語
  // セッション無しでのユーザーレベルの言語同期（`POST /language`）。セッションが存在する前に言語を
  // 切り替えるホスト向け（issue #10234）。`workspace_settings` と連動して条件付きで広告: ルートは
  // ユーザースコープの設定を永続化するので、設定の永続化が無いデーモンはタグを省き 404 を返す。
  user_language_sync: { since: 'v1' },
  session_message_deletion: { since: 'v1' },
  session_rewind: { since: 'v1' },
  workspace_hooks: { since: 'v1' },
  session_hooks: { since: 'v1' },
  workspace_extensions: { since: 'v1' },
  session_branch: { since: 'v1' },
  session_branch_worktree: { since: 'v1' },
  rate_limit: { since: 'v1' },
  workspace_reload: { since: 'v1' },
  workspace_model_reload: { since: 'v1' },
  // Immediate best-effort channel delivery for prompt/scheduled finals and
  // direct workspace notifications. Presence describes the route/event
  // contract; current worker availability is reported per delivery.
  //
  // 日本語
  // プロンプト / スケジュール実行の最終結果や、ワークスペースへの直接通知を、チャネルへ即時に
  // ベストエフォートで配信する。タグの存在はルート / イベントの契約を表し、現在ワーカーが使えるかは
  // 配信ごとに報告される。
  channel_delivery: { since: 'v1' },
  // Daemon supports reloading its daemon-managed channel worker via
  // `POST /workspace/channel/reload`. The worker is stopped and relaunched;
  // on relaunch it re-reads settings.json (channels / proxy / per-channel
  // model), so channel settings changes apply without a full daemon restart.
  // Advertised CONDITIONALLY while the runtime manager has a committed or
  // recoverable channel worker selection.
  //
  // 日本語
  // デーモンは `POST /workspace/channel/reload` によって、デーモン管理のチャネルワーカーの再読み込みに対応する。
  // ワーカーは停止・再起動され、再起動時に settings.json（channels / proxy / チャネルごとのモデル）を
  // 読み直すので、デーモン全体を再起動せずにチャネル設定の変更が反映される。
  // ランタイムマネージャーが、コミット済みまたは復旧可能なチャネルワーカーの選択を持っている間だけ条件付きで広告される。
  channel_reload: { since: 'v1' },
  // Runtime GET/PUT/DELETE control for daemon-managed channel selection.
  // The route exists even when no selection was supplied at daemon boot.
  //
  // 日本語
  // デーモン管理のチャネル選択を実行時に GET/PUT/DELETE で制御する。
  // デーモン起動時に選択が渡されていなくてもルートは存在する。
  channel_control: { since: 'v1' },
  // Sanitized workspace Channel configuration, lifecycle, and pairing.
  // （訳）秘匿情報を除去したワークスペースのチャネル設定・ライフサイクル・ペアリング。
  channel_management: { since: 'v1' },
  // `DELETE /workspaces/:workspace/channels/:name` converges a Channel whose
  // configuration is gone from the merged settings view the Worker resolves
  // (system + user + workspace scopes): the runtime must be silent about the
  // Channel or confirm exactly one committed Worker owner in that workspace,
  // which is stopped before the persisted startup selection held in that
  // scope is removed, instead of reporting `channel_instance_not_found`.
  //
  // 日本語
  // `DELETE /workspaces/:workspace/channels/:name` は、ワーカーが解決するマージ済み設定ビュー
  // （system + user + workspace スコープ）から設定が消えたチャネルを収束させる: ランタイムがそのチャネルについて
  // 何も保持していないか、そのワークスペースでコミット済みのワーカー所有者がちょうど 1 つであることを確認し、
  // その所有者を止めてから、そのスコープに保持された永続化済みの起動時選択を削除する。
  // `channel_instance_not_found` を返す代わりにこの処理を行う。
  channel_delete_config_loss_convergence: { since: 'v1' },
  // Read-only workspace graph of recently observed channel contacts.
  // （訳）最近観測されたチャネルの連絡先を表す、読み取り専用のワークスペースのグラフ。
  workspace_channel_observed_contacts: { since: 'v1' },
  // Multi-workspace session routing. Advertised only when one daemon hosts
  // more than one registered workspace runtime.
  //
  // 日本語
  // 複数ワークスペースのセッションルーティング。1 つのデーモンが登録済みワークスペースランタイムを
  // 2 つ以上ホストしているときだけ広告される。
  multi_workspace_sessions: { since: 'v1' },
  // Singular session rewind routes resolve the owning live workspace runtime.
  // （訳）単数形のセッション巻き戻し（rewind）ルートが、所有する稼働中のワークスペースランタイムを解決する。
  multi_workspace_session_rewind: { since: 'v1' },
  // Singular session shell routes resolve the owning live workspace runtime.
  // （訳）単数形のセッションのシェルルートが、所有する稼働中のワークスペースランタイムを解決する。
  multi_workspace_session_shell: { since: 'v1' },
  dynamic_workspace_registration: { since: 'v1' },
  persistent_workspace_registration: { since: 'v1' },
  workspace_order: { since: 'v1' },
  // Optional presentation-only names and updates to those names for workspace
  // runtimes. Workspace ids and canonical paths remain the routing identities.
  //
  // 日本語
  // ワークスペースランタイムに付ける、表示専用の任意の名前とその更新。
  // ルーティング上の識別子は引き続きワークスペース ID と正規化されたパス。
  workspace_display_name: { since: 'v1' },
  scratch_workspace_registration: { since: 'v1' },
  // Clone a workspace from a Git URL into a new directory
  // (`POST /workspaces { kind: "git" }` plus the clone job routes).
  // Advertised only when dynamic registration and the daemon host's `git`
  // binary are both available.
  //
  // 日本語
  // Git の URL から新しいディレクトリにワークスペースをクローンする
  // （`POST /workspaces { kind: "git" }` とクローンジョブのルート）。
  // 動的登録と、デーモンホストの `git` バイナリの両方が使えるときだけ広告される。
  git_workspace_clone: { since: 'v1' },
  workspace_runtime_removal: { since: 'v1' },
  // A native OS directory picker can be opened on the daemon host
  // (osascript on macOS, PowerShell on Windows, zenity on a Linux host
  // with a display). Headless hosts omit the tag so clients hide the
  // Browse affordance instead of surfacing a guaranteed picker failure.
  //
  // 日本語
  // デーモンホスト上で OS ネイティブのディレクトリ選択ダイアログを開ける
  // （macOS は osascript、Windows は PowerShell、ディスプレイのある Linux ホストは zenity）。
  // ヘッドレスなホストではタグを省き、クライアントは確実に失敗する選択ダイアログを出す代わりに「参照」ボタンを隠す。
  native_directory_picker: { since: 'v1' },
  // Workspace-owned runtime lifecycle status and explicit on-demand startup.
  // （訳）ワークスペースが所有するランタイムのライフサイクル状態と、明示的なオンデマンド起動。
  workspace_runtime: { since: 'v1' },
  workspace_runtime_stop: { since: 'v1' },
  // List, add, and remove the extra directories persisted at workspace scope
  // (`context.includeDirectories`). Advertised with `workspace_settings`: a
  // daemon without settings persistence cannot make the change durable.
  //
  // 日本語
  // ワークスペーススコープに永続化された追加ディレクトリ（`context.includeDirectories`）の一覧・追加・削除。
  // `workspace_settings` と一緒に広告: 設定の永続化が無いデーモンでは変更を恒久化できないため。
  workspace_directories: { since: 'v1' },
  // The daemon host can open a workspace directory in the host's OS file
  // manager (Finder via `open` on macOS, Explorer via `explorer.exe` on
  // Windows, xdg-open on a Linux host with a display). Headless hosts omit
  // the tag so clients hide the Open-locally affordance instead of
  // surfacing a guaranteed launch failure.
  //
  // 日本語
  // デーモンホストは、ワークスペースのディレクトリをホスト OS のファイルマネージャーで開ける
  // （macOS は `open` で Finder、Windows は `explorer.exe` で Explorer、ディスプレイのある Linux ホストは xdg-open）。
  // ヘッドレスなホストではタグを省き、クライアントは確実に失敗する起動を出す代わりに「ローカルで開く」を隠す。
  workspace_local_open: { since: 'v1' },
  // The daemon host can open a terminal window in a workspace directory
  // (`open -a Terminal` on macOS, wt.exe/cmd.exe on Windows, a common
  // terminal emulator on a Linux host with a display). Headless hosts omit
  // the tag so clients hide the Open-in-terminal affordance instead of
  // surfacing a guaranteed launch failure.
  //
  // 日本語
  // デーモンホストは、ワークスペースのディレクトリでターミナルウィンドウを開ける
  // （macOS は `open -a Terminal`、Windows は wt.exe/cmd.exe、ディスプレイのある Linux ホストは一般的なターミナル）。
  // ヘッドレスなホストではタグを省き、クライアントは「ターミナルで開く」を隠す。
  workspace_local_terminal: { since: 'v1' },
  // Workspace-qualified core REST routes under `/workspaces/:workspace/...`.
  // Covers core file read/write/upload/delete, status/permissions/trust/lifecycle/MCP/tool,
  // memory, workspace agent CRUD, and persisted session organization surfaces.
  // Workspace-qualified settings also require the existing
  // `workspace_settings` tag because that surface depends on settings
  // persistence. ACP/WebSocket and auth stay outside this core tag;
  // workspace-qualified Voice REST/WebSocket routes use their separate
  // `workspace_qualified_voice` capability below. V2 extension management
  // is advertised separately via `extension_management_v2`.
  //
  // 日本語
  // `/workspaces/:workspace/...` 配下の、ワークスペース修飾されたコア REST ルート。
  // 対象: コアのファイル読み書き / アップロード / 削除、status / permissions / trust / ライフサイクル / MCP / ツール、
  // メモリ、ワークスペースのエージェント CRUD、永続化セッションの整理機能。
  // ワークスペース修飾された設定ルートは、設定の永続化に依存するため既存の `workspace_settings` タグも必要。
  // ACP/WebSocket と認証はこのコアタグの対象外。ワークスペース修飾された Voice の REST/WebSocket ルートは
  // 下の別の `workspace_qualified_voice` を使う。V2 の拡張機能管理は `extension_management_v2` で別途広告される。
  // 【補足】「ワークスペース修飾（workspace-qualified）」= URL にワークスペースを明示する複数形ルート。
  // 従来の単数形 `/workspace/...` はプライマリ（主）ワークスペース固定だった。
  workspace_qualified_rest_core: { since: 'v1' },
  // Workspace-qualified Voice REST and WebSocket routes. This tag is enough
  // to discover plural modalities because legacy Voice tags describe only
  // the primary runtime and may be absent for a secondary-only setup.
  //
  // 日本語
  // ワークスペース修飾された Voice の REST / WebSocket ルート。従来の Voice タグはプライマリランタイムしか
  // 表さず、セカンダリのみの構成では無いこともあるので、複数形のモダリティを発見するにはこのタグで足りる。
  workspace_qualified_voice: { since: 'v1' },
  // Workspace-qualified managed-memory routes
  // (`/workspaces/:workspace/memory/{remember,forget,dream}`). Each
  // registered workspace gets its own task lane; the primary lane is the
  // same instance as the singular `/workspace/memory` surface.
  //
  // 日本語
  // ワークスペース修飾されたマネージドメモリのルート（`/workspaces/:workspace/memory/{remember,forget,dream}`）。
  // 登録済みワークスペースごとに専用のタスクレーンを持ち、プライマリのレーンは単数形の
  // `/workspace/memory` と同じインスタンスである。
  workspace_qualified_memory: { since: 'v1' },
  // Global extension catalog/mutations plus workspace-qualified activation
  // projections. This is additive to the legacy primary-workspace
  // `workspace_extensions` contract.
  //
  // 日本語
  // グローバルな拡張機能カタログ / 変更操作と、ワークスペース修飾された有効化の投影（projection）。
  // 従来のプライマリワークスペース向け `workspace_extensions` の契約に追加される形。
  extension_management_v2: { since: 'v1' },
  extension_list_details: { since: 'v1' },
  extension_state: { since: 'v1' },
  extension_git_credentials: { since: 'v1' },
  extension_local_path_install: { since: 'v1' },
  // Workspace-qualified, daemon-local persisted transcript paging. The tag is
  // unconditional because the route also serves a trusted single-workspace
  // primary; authorization is evaluated for the selected runtime per request.
  //
  // 日本語
  // ワークスペース修飾された、デーモンローカルの永続化トランスクリプトのページング。
  // ルートは信頼済みの単一ワークスペースのプライマリでも使われるのでタグは無条件。
  // 認可はリクエストごとに、選択されたランタイムに対して評価される。
  workspace_persisted_transcript: { since: 'v1' },
  // Workspace-qualified full session export from active persisted storage.
  // This is separate from `session_export` so clients do not infer the plural
  // route from the legacy primary-workspace export capability.
  //
  // 日本語
  // アクティブな永続化ストレージからの、ワークスペース修飾されたセッションの完全エクスポート。
  // `session_export` と別にしているのは、従来のプライマリワークスペース用エクスポート機能から、
  // クライアントが複数形ルートの存在を推測しないようにするため。
  workspace_session_export: { since: 'v1' },
  // Workspace-qualified full session export from archived persisted storage.
  // This remains independent from active export so older daemons cannot ignore
  // archive intent and return an active transcript with the same session id.
  //
  // 日本語
  // アーカイブ済み永続化ストレージからの、ワークスペース修飾されたセッションの完全エクスポート。
  // アクティブ版とは独立させてある。そうしないと古いデーモンがアーカイブの意図を無視して、
  // 同じセッション ID のアクティブなトランスクリプトを返してしまうため。
  workspace_archived_session_export: { since: 'v1' },
  // Workspace-qualified, memory-only session live-state snapshot plus the
  // in-memory catalog version token
  // (`GET /workspaces/:workspace/sessions/live-state`). Independent from
  // `workspace_qualified_rest_core`: released daemons can advertise that tag
  // without implementing this route, so clients must pre-flight it directly.
  // The route stays subject to the per-workspace trust check even when the
  // tag is advertised.
  //
  // 日本語
  // ワークスペース修飾された、メモリ上のみのセッションのライブ状態スナップショットと、メモリ上の
  // カタログのバージョントークン（`GET /workspaces/:workspace/sessions/live-state`）。
  // `workspace_qualified_rest_core` とは独立: リリース済みのデーモンは、このルートを実装せずに
  // あちらのタグを広告し得るので、クライアントはこちらを直接事前確認しなければならない。
  // タグが広告されていても、ルートはワークスペースごとの信頼チェックの対象であり続ける。
  workspace_session_live_state: { since: 'v1' },
  // Trusted, memory-only live-state snapshots for selected workspaces in one
  // request (`POST /sessions/live-state`).
  //
  // 日本語
  // 信頼済みで、選択した複数ワークスペースのメモリ上のライブ状態スナップショットを 1 リクエストで取得する
  // （`POST /sessions/live-state`）。
  workspace_session_live_state_batch: { since: 'v1' },
  // Restart recovery: `POST /sessions/recovery` lists sessions whose newest
  // prompt ledger record did not settle, and `POST /sessions/recovery/continue`
  // resumes a selected batch. The scan is read-only; continuation reuses the
  // ordinary restore and live-session-owner continuation paths.
  //
  // 日本語
  // 再起動後の復旧: `POST /sessions/recovery` は、最新のプロンプト台帳（ledger）レコードが確定しなかった
  // セッションを一覧し、`POST /sessions/recovery/continue` は選択したものをまとめて再開する。走査は
  // 読み取り専用で、再開は通常の復元経路と稼働中セッション所有者の継続経路を再利用する。
  restart_recovery: { since: 'v1' },
  // Workspace-qualified metadata updates for active, inactive, and archived
  // persisted sessions.
  //
  // 日本語
  // アクティブ・非アクティブ・アーカイブ済みの永続化セッションに対する、ワークスペース修飾されたメタデータ更新。
  workspace_session_metadata: { since: 'v1' },
  // Worktree-backed session create/load responses are durably persisted and
  // carry per-response `persisted-v1` attestation.
  //
  // 日本語
  // worktree をバックに持つセッションの作成 / 読み込みのレスポンスは永続的に保存され、
  // レスポンスごとに `persisted-v1` の証明（attestation）が付く。
  session_worktree_persistence_v1: { since: 'v1' },
  // Worktree ownership transfer: `POST /session/:id/worktree-reset` moves a
  // session's checkout ownership to a fresh replacement session, and the
  // restore surface reports the superseded / interrupted / missing-marker
  // classifications as typed 409s.
  //
  // 日本語
  // worktree の所有権の移譲: `POST /session/:id/worktree-reset` は、セッションのチェックアウトの所有権を
  // 新しい代替セッションへ移す。復元側は「置き換え済み / 中断 / マーカー欠落」の分類を型付きの 409 で報告する。
  session_worktree_reset_v1: { since: 'v1' },
  // Restore an owned retained-chat worktree snapshot with workspace and
  // owner validation before the ordinary session load/attestation phase.
  //
  // 日本語
  // 所有されている保持チャットの worktree スナップショットを、通常のセッション読み込み / 証明の前に
  // ワークスペースと所有者を検証したうえで復元する。
  session_worktree_restore_v1: { since: 'v1' },
  // "Create branch here": `POST /session/:id/worktree-branch` turns a
  // detached managed worktree into a named branch at its current HEAD.
  //
  // 日本語
  // 「ここでブランチを作成」: `POST /session/:id/worktree-branch` は、detached 状態の管理 worktree を
  // 現在の HEAD で名前付きブランチにする。
  session_worktree_branch_v1: { since: 'v1' },
  // "Hand off": `POST /session/:id/worktree-handoff` moves the same session
  // between its managed worktree and the local checkout, carrying the work.
  //
  // 日本語
  // 「引き継ぎ（Hand off）」: `POST /session/:id/worktree-handoff` は、同じセッションを管理 worktree と
  // ローカルのチェックアウトの間で、作業内容ごと移動させる。
  session_worktree_handoff_v1: { since: 'v1' },
  // Workspace-qualified ACP transport (issue #6378 Phase 4):
  // `/workspaces/:workspace/acp` mounts a per-runtime ACP dispatcher (HTTP +
  // WebSocket) for each registered workspace, with per-runtime device-flow and
  // reverse client-MCP. Legacy `/acp` stays bound to the primary runtime.
  // Advertised only when the daemon hosts more than one workspace runtime.
  //
  // 日本語
  // ワークスペース修飾された ACP トランスポート（issue #6378 Phase 4）:
  // `/workspaces/:workspace/acp` は、登録済みワークスペースごとにランタイム単位の ACP ディスパッチャー
  // （HTTP + WebSocket）を、ランタイム単位のデバイスフローと逆方向のクライアント MCP 付きでマウントする。
  // 従来の `/acp` はプライマリランタイムに固定されたまま。
  // デーモンが 2 つ以上のワークスペースランタイムをホストしているときだけ広告される。
  workspace_qualified_acp: { since: 'v1' },
  // Phase 2 "reverse tool channel" (issue #5626). A connected WS client (e.g.
  // the Chrome extension) can host an MCP server that the daemon's agent
  // calls by carrying `mcp_message` JSON-RPC frames over the daemon WS,
  // reusing the SDK-MCP-server control-plane pattern. Inbound WS frame types:
  // `mcp_register` { server }, `mcp_message` { id, server, payload }
  // (bidirectional, request/response correlated by `id`), `mcp_unregister`
  // { server }. Advertised CONDITIONALLY so clients pre-flight this tag before
  // attempting to register a client-hosted server. `runQwenServe` enables it
  // only when explicitly requested by option or env.
  //
  // 日本語
  // Phase 2「逆方向ツールチャネル」（issue #5626）。接続中の WS クライアント（例: Chrome 拡張機能）は、
  // デーモンのエージェントが呼び出す MCP サーバーをホストできる。呼び出しは `mcp_message` JSON-RPC フレームを
  // デーモンの WS 上で運ぶことで行い、SDK-MCP-server のコントロールプレーンの仕組みを再利用する。
  // 受信する WS フレームの種類: `mcp_register` { server }、`mcp_message` { id, server, payload }
  // （双方向で、要求 / 応答は `id` で対応付け）、`mcp_unregister` { server }。
  // 条件付きで広告するので、クライアントはクライアント側ホストのサーバーを登録する前にこのタグを事前確認する。
  // `runQwenServe` は、オプションまたは環境変数で明示的に要求された場合にだけ有効にする。
  client_mcp_over_ws: { since: 'v1' },
  // Plan C "CDP tunnel" (issue #5626): the daemon exposes a `/cdp` WebSocket
  // where a loopback CDP client drives ONE real tab
  // via the extension's `chrome.debugger`, tunneled over `/acp` as `cdp_*`
  // frames. Advertised when explicitly enabled or when the daemon is serving a
  // Chrome extension origin.
  //
  // 日本語
  // Plan C「CDP トンネル」（issue #5626）: デーモンは `/cdp` WebSocket を公開し、ループバックの
  // CDP（Chrome DevTools Protocol）クライアントが、拡張機能の `chrome.debugger` 経由で実際のタブを 1 つ操作する。
  // 通信は `/acp` 上の `cdp_*` フレームでトンネルされる。明示的に有効化された場合、または
  // デーモンが Chrome 拡張機能のオリジンにサービスしている場合に広告される。
  cdp_tunnel_over_ws: { since: 'v1' },
  // Browser automation MCP tools are available only when the CDP tunnel is on
  // and the operator has configured an external stdio adapter via
  // QWEN_CDP_MCP_COMMAND. This is separate from `cdp_tunnel_over_ws`: a daemon
  // may expose the tunnel while intentionally not bundling/registering a
  // chrome-devtools MCP adapter.
  //
  // 日本語
  // ブラウザ自動操作の MCP ツールは、CDP トンネルが有効で、かつ運営者が QWEN_CDP_MCP_COMMAND で
  // 外部の stdio アダプターを設定している場合にだけ利用できる。`cdp_tunnel_over_ws` とは別:
  // デーモンがトンネルを公開しつつ、chrome-devtools MCP アダプターを意図的に同梱 / 登録しないことがあり得るため。
  browser_automation_mcp: { since: 'v1' },
  // Daemon hosts the `/voice/stream` WebSocket: the browser captures audio and
  // streams raw PCM, the daemon transcribes server-side via the configured
  // `voiceModel` (credentials never reach the client). Advertised
  // UNCONDITIONALLY (like `auth_device_flow`): presence means the endpoint
  // exists, not that a voice model is configured. The WS returns an `error`
  // frame when no transcribable `voiceModel` is set, so clients probe by
  // connecting rather than reading ambient settings into `/capabilities` (which
  // would make the envelope depend on the user's home config). `modes`
  // enumerates the two transcription paths (realtime vs. on-stop batch).
  //
  // 日本語
  // デーモンは `/voice/stream` WebSocket を提供する: ブラウザが音声をキャプチャして生の PCM をストリーミングし、
  // デーモンが設定された `voiceModel` でサーバー側で文字起こしする（認証情報はクライアントに渡らない）。
  // 無条件に広告（`auth_device_flow` と同様）: 存在するのはエンドポイントであって、音声モデルが設定済み
  // であることまでは意味しない。文字起こし可能な `voiceModel` が無いと WS は `error` フレームを返すので、
  // クライアントは周辺の設定を `/capabilities` に読み込む（応答がユーザーのホーム設定に依存してしまう）のではなく、
  // 接続して確かめる。`modes` は 2 つの文字起こし経路（リアルタイム / 停止時バッチ）を列挙する。
  voice_transcribe: { since: 'v1', modes: ['streaming', 'batch'] },
  // Process-global Live Voice control plane. Advertisement requires a macOS
  // WebShell daemon with native Host integration and the hot-applied enabled
  // gate. `/live/status` remains the dynamic readiness surface for the Host,
  // permissions, self-checks, and provider reachability.
  //
  // 日本語
  // プロセス全体で 1 つの Live Voice コントロールプレーン。広告されるには、ネイティブの Host 統合を持つ
  // macOS の WebShell デーモンと、ホットに適用される有効化ゲートが必要。`/live/status` は、Host・権限・
  // セルフチェック・プロバイダーへの到達性についての動的な準備状況を表す機能であり続ける。
  realtime_voice: { since: 'v1' },
  // The Web Shell page may itself be the Live Voice audio endpoint over WS
  // `/live/web`, on any platform. Separate from `realtime_voice` so clients
  // that only know the native Host never offer its macOS install flow here.
  //
  // 日本語
  // Web Shell のページ自体が、任意のプラットフォームで WS `/live/web` 経由の Live Voice 音声エンドポイントに
  // なれる。`realtime_voice` と分けているのは、ネイティブ Host しか知らないクライアントがここで
  // macOS のインストール手順を案内しないようにするため。
  realtime_voice_web: { since: 'v1' },
  web_terminal: { since: 'v1' },
} as const satisfies Record<string, ServeCapabilityDescriptor>;

// 【補足】レジストリのキー名をユニオン型として取り出したもの（'health' | 'daemon_status' | ...）。
// `keyof typeof X` は「値 X の型のキー一覧」。タグ名の打ち間違いをコンパイル時に検出できる。
export type ServeFeature = keyof typeof SERVE_CAPABILITY_REGISTRY;
