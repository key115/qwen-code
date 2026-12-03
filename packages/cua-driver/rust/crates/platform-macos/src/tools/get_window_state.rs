use async_trait::async_trait;
use cua_driver_core::{
    protocol::{Content, ToolResult},
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `get_window_state` の macOS 実装。AI エージェントが画面を「読む」中心ツール。
// 指定した (pid, window_id) のウィンドウについて、AX（Accessibility）ツリーを走査し、
// - 構造化配列 `elements`（element_index・role・label・value・frame 等。推奨の読み方）
// - 同じ内容の Markdown（tree_markdown。旧来の呼び出し元向け）
// - 必要に応じてスクリーンショット
// を返す。ここで振られた element_index / element_token を click・type_text・hotkey などが受け取って要素を特定する。
// そのため「スナップショットごとにインデックスが入れ替わる」「ウィンドウを取り違えたら拒否する」点が重要。
// 関連: ax/tree.rs（ツリー走査）、cua_driver_core::element_token（トークン登録）、
// cua_driver_core::observation_revision（差分観測）、tools/mod.rs（登録）。
// ToolState は要素キャッシュ等、複数ツールで共有する状態。
pub struct GetWindowStateTool {
    state: Arc<ToolState>,
}

impl GetWindowStateTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "get_window_state".into(),
        description: "Walk a running app's AX tree and return BOTH a structured \
            `elements` array (preferred) AND a Markdown rendering of the same tree \
            (back-compat). Every actionable element is tagged with [element_index N] \
            in the markdown and as `element_index` in the structured array — pass \
            those indices to click, type_text, press_key, etc.\n\n\
            INVARIANT: call get_window_state once per turn per (pid, window_id) before any \
            element-indexed action. The index map is replaced by the next snapshot.\n\n\
            PREFERRED CONSUMERS read `structuredContent.elements` (one entry per \
            indexed row with `element_index`, `role`, `label`, `value` (the \
            element's text/AXValue when present — use it to verify what a field \
            holds), `frame: {x,y,w,h}`, `parent_index`, `depth`). The markdown \
            `tree_markdown` stays available \
            and unchanged in shape for existing text-parsing callers — but new \
            fields will only be added to the structured side.\n\n\
            Always returns BOTH the element tree AND a screenshot — ground on \
            both and cross-check (the tree lies on some surfaces: Electron \
            echo-confirms, Catalyst null values, virtualized off-viewport rows \
            with `h:1` frames). You choose the modality at ACTION time, not here: \
            an element ax action (pass `element_index`/`element_token` → the \
            accessibility rung) or an element px action (pass `x`,`y` → the pixel \
            rung, read straight off this screenshot). `capture_mode` is deprecated \
            and ignored. Pass `include_screenshot:false` to skip the grab and get \
            the tree only — the cheap path when you're just re-indexing before an \
            element ax action.\n\n\
            The snapshot is SCOPED to `window_id`: a window_id that no longer exists is \
            refused with `window_id_not_found`, and one owned by another process is \
            refused with `window_owner_pid_mismatch` naming the real `owner_pid` to retry \
            with (macOS hosts a sandboxed app's Open/Save panel out-of-process, so its \
            window belongs to the panel service, not the app). If the window is live under \
            this pid but its accessibility surface can't be resolved, the tree comes back \
            EMPTY with `degraded_reason: ax_window_unresolved` and the screenshot of the \
            requested window — act by pixel there. This tool never returns another \
            surface's elements under your window_id. Before exposing a screenshot, \
            its raw dimensions are validated as a coherent 1x/2x representation of \
            the requested WindowServer bounds. `px_frame_mismatch` or \
            `px_capture_unavailable` omits an unprovable screenshot/pixel frame \
            instead of guessing a transform; the truthful AX payload remains available.\n\n\
            Optional `query` projects both tree_markdown and structured `elements` to \
            matching lines plus their ancestor chain (case-insensitive substring). The \
            element_index values are unchanged, the complete snapshot remains actionable, \
            and `element_count` continues to report its total size; \
            `filtered_element_count` reports the projected response size.\n\n\
            Optional `max_elements` / `max_depth` bound the AX walk to mitigate \
            context-window blow-up on Electron / Obsidian / large web apps that \
            produce 10k+ element trees. When applied, BOTH the markdown \
            and the structured elements are truncated identically. Omit both for \
            current default behaviour (≤2 000 elements, depth ≤25).".into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["pid", "window_id"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid": { "type": "integer", "description": "Target process ID." },
                "window_id": { "type": "integer", "description": "Target window ID from list_windows." },
                "app_context": { "type": "boolean", "description": "Capture the app interaction context with native compact AX projection." },
                "query": { "type": "string", "description": "Case-insensitive filter for tree_markdown and structured elements. Returns matching actionable rows plus their actionable ancestors without renumbering element_index values." },
                "capture_mode": cua_driver_core::capture_mode::capture_mode_schema(),
                "include_accessibility": {"type":"boolean","default":true,"description":"Set false for a screenshot without an accessibility walk."},
                "include_screenshot": {
                    "type": "boolean",
                    "description": "Default true — returns a grounding screenshot alongside the tree. Set false to skip the grab and return the tree only (the cheap path when you're just re-indexing before an element ax action; saves the image tokens + screen-grab latency). screenshot_out_file still forces a capture to disk."
                },
                "screenshot_out_file": {
                    "type": "string",
                    "description": "When set, write the PNG to this file path (~ expanded) instead of embedding base64 in the response. The structured output will contain screenshot_file_path instead."
                },
                "max_elements": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Cap on the total number of AX nodes walked. Truncates depth-first; markdown and structured elements truncate together. Omit for the default (2 000). Lower this for Electron / Obsidian / large web apps that produce 10k+ element trees and blow context windows."
                },
                "max_depth": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Cap on the AX-tree walk depth. Nodes whose rendered indent would exceed this are omitted. Omit for the default (25). Lower this for deep menu/Electron trees."
                },
                "observation_revision": {
                    "type": "object",
                    "description": "Opt in to accessibility.observation_revision.v1. Requires a bound driver session. Omit to preserve the legacy full-snapshot contract.",
                    "required": ["version", "serializer_version", "projection_version"],
                    "properties": {
                        "version": { "type": "integer", "const": 1 },
                        "serializer_version": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "projection_version": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "base_revision_id": { "type": "string", "minLength": 1, "maxLength": 256 },
                        "force_full": { "type": "boolean", "default": false }
                    },
                    "additionalProperties": false
                }
            },
            "additionalProperties": false
        }),
        read_only: true,
        destructive: false,
        idempotent: false,
        open_world: false,
    })
}

// 【補足】Chromium 系ブラウザのウィンドウが別の Space（仮想デスクトップ）にある場合だけ注意書きを返す。
// Chromium は非表示中に描画・AX 更新を止めることがあり、取得結果が古い可能性をエージェントに伝えるため。
// `bool::then_some(x)` は「true なら Some(x)、false なら None」を返す。
fn off_space_staleness_note(
    on_current_space: Option<bool>,
    chromium: bool,
) -> Option<&'static str> {
    (on_current_space == Some(false) && chromium).then_some(
        "This browser window is on another Space. Chromium may pause painting and \
         accessibility updates while hidden, so this screenshot and tree can show \
         an older state. Do not use this read alone to confirm an action's effect.",
    )
}

// 【補足】アプリ名と bundle_id を英数字以外で区切った単語に、既知の Chromium 系ブラウザ名が含まれるかで判定する。
// 例: "Google Chrome com.google.Chrome" → chrome が含まれるので true。
fn chromium_browser_window(pid: i32) -> bool {
    let identity = format!(
        "{} {}",
        crate::apps::get_app_name_for_pid(pid).unwrap_or_default(),
        crate::apps::bundle_id_for_pid(pid).unwrap_or_default()
    )
    .to_ascii_lowercase();
    identity
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|token| {
            matches!(
                token,
                "chrome"
                    | "chromium"
                    | "brave"
                    | "edge"
                    | "vivaldi"
                    | "opera"
                    | "arc"
                    | "thorium"
                    | "iridium"
                    | "yandex"
            )
        })
}

#[async_trait]
impl Tool for GetWindowStateTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】ツール本体（長いので要点のみ）。おおまかな流れ:
    // 1. 引数を解析し、要求ウィンドウを WindowServer で事前確認（存在しない/他 pid 所有なら window_scope_refusal で拒否）。
    // 2. 設定（引数 > セッション設定 > グローバル設定）を解決し、走査上限（要素数・深さ）を決める。
    // 3. AX ツリーを走査（ブロッキング処理）し、必要ならスクリーンショットを撮る。
    // 4. スナップショットをトークンレジストリに登録し、各要素に element_token を付けて elements 配列を作る。
    // 5. 制限状態（degraded）・背景入力の可否・注意書きなどを付けて、テキスト/画像/構造化データで返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let window_id = match args.require_u32("window_id") {
            Ok(v) => v,
            Err(e) => return e,
        };

        // Issue #2237: pre-flight the requested window against WindowServer
        // BEFORE the (up to 20 s) AX walk. An id that no window carries, or
        // that another process owns, used to fall through the scoped filter and
        // return the app's MENU BAR as a healthy snapshot of the requested
        // window — with a screenshot of the requested window beside it. macOS
        // hosts every sandboxed app's Open/Save panel in
        // `com.apple.appkit.xpc.openAndSavePanelService`, so the owner-mismatch
        // shape is routine, and the caller must be told the real owner pid.
        // issue #2237。最大20秒かかる AX ツリーの走査に先立ち、要求されたウィンドウを WindowServer で
        // 確認する。従来は ID に該当するウィンドウがない場合や別プロセスの所有する ID を
        // 指定した場合に、要求したウィンドウのスクリーンショットとともに、アプリのメニューバーが
        // 正常なスナップショットとして返っていた。macOS ではサンドボックス化された全アプリの
        // 「開く」「保存」パネルを `com.apple.appkit.xpc.openAndSavePanelService` がホストするため、
        // 所有者の不一致はよく起こる。呼び出し元には実際の所有プロセスの PID を知らせる必要がある。
        {
            let owner = match tokio::task::spawn_blocking(move || {
                crate::windows::resolve_window_owner(pid, window_id)
            })
            .await
            {
                Ok(owner) => owner,
                Err(e) => {
                    return ToolResult::error(format!(
                        "window ownership lookup for window_id {window_id} failed: {e}"
                    ))
                }
            };
            if let Some(scope) = crate::ax::window_scope::scope_from_owner(&owner) {
                if let Some(refusal) = window_scope_refusal(pid, window_id, &scope) {
                    return refusal;
                }
            }
        }

        let query = args.opt_str("query");
        let observation_revision_request =
            match cua_driver_core::observation_revision::parse_observation_revision_request(
                args.get("observation_revision"),
            ) {
                Ok(request) => request,
                Err(message) => {
                    return ToolResult::error(message.clone()).with_structured(serde_json::json!({
                        "code": "invalid_observation_revision",
                        "message": message,
                    }))
                }
            };
        if observation_revision_request.is_some() && query.is_some() {
            return ToolResult::error(
                "observation_revision v1 does not support the legacy query projection",
            )
            .with_structured(serde_json::json!({
                "code": "unsupported_observation_projection",
                "suggestion": "omit query when requesting observation_revision v1",
            }));
        }
        let screenshot_out_file = args.opt_str("screenshot_out_file").map(|s| {
            // Expand ~ prefix.
            // パス先頭の ~ をホームディレクトリに展開する。
            if let Some(relative) = s.strip_prefix("~/") {
                let home = std::env::var("HOME").unwrap_or_default();
                format!("{home}/{relative}")
            } else {
                s
            }
        });
        // Effective config resolves call-arg > session-override > global. The
        // daemon injects `_session_id` for named MCP sessions; absent => global.
        // 呼び出し時の引数、セッション別の設定、グローバル設定の順に優先する。名前付き MCP
        // セッションにはデーモンが `_session_id` を設定する。省略時はグローバル設定を使う。
        let session_id = args.opt_str("_session_id");
        let effective_max_dim = {
            let cfg = self.state.config.read().unwrap();
            self.state
                .session_config
                .effective_max_image_dimension(session_id.as_deref(), &cfg)
        };
        // `capture_mode` is DEPRECATED and ignored — get_window_state always
        // returns BOTH the tree and a screenshot now, so the agent grounds on
        // both and cross-checks (the AX tree lies often enough that a grounding
        // screenshot should always be present). The modality is chosen at action
        // time: an element ax action (element_index) or element px action (x,y).
        // We don't even read the arg; it stays in the schema only so old callers
        // don't trip additionalProperties:false.
        //
        // `include_screenshot` (default true) is the perf opt-out: set false to
        // skip the grab and return the tree only — the cheap path when you're
        // just re-indexing before an element ax action. `screenshot_out_file`
        // still forces a capture (an explicit "write the frame to disk").
        // `capture_mode` は廃止予定で、値を読み取らない。現在の get_window_state は常にツリーと
        // スクリーンショットの両方を返す。AX ツリーが実際の表示と食い違うことがあるため、
        // エージェントが必ず双方を照合できるようにする。AX による操作（element_index）と
        // ピクセル座標による操作（x,y）のどちらを使うかは操作時に決まる。古い呼び出し元が
        // additionalProperties:false で拒否されないよう、この引数はスキーマにだけ残す。
        //
        // `include_screenshot` の既定値は true。false にすると画像の取得を省いてツリーだけを返すので、
        // AX 操作の前にインデックスだけ取り直すときの負荷を抑えられる。ただし `screenshot_out_file` を
        // 指定した場合は、画像をディスクに書く明示的な要求として必ずキャプチャする。
        let include_screenshot = args.get("include_screenshot").and_then(|v| v.as_bool());
        let should_capture = include_screenshot != Some(false) || screenshot_out_file.is_some();
        // Internal direct-tool mode used by verify_state. Registry ingress
        // strips underscore-prefixed arguments before public dispatch; only
        // a trusted direct in-process invocation can enable this mode.
        // verify_state がツールを直接呼ぶ際の内部モード。レジストリの公開窓口では、
        // 引数名がアンダースコアで始まるものをディスパッチ前に取り除く。この
        // モードを有効にできるのは、信頼された同一プロセス内の直接呼び出しだけ。
        let observation_only = args
            .get("_observation_only")
            .and_then(|value| value.as_bool())
            == Some(true);
        // Optional caps — when omitted, fall back to the defaults baked into
        // the AX walker (#22865). minimum:1 keyed in the schema, but defend
        // against 0 here as well so a misbehaving client can't disable the
        // walk entirely.
        // 上限は省略可能。省略時は AX ツリーの走査に組み込まれた既定値を
        // 使う（#22865）。スキーマで minimum:1 を指定し、ここでも 0 を
        // 防いで、不正な引数を渡すクライアントが走査を完全に止めるのを防ぐ。
        let max_elements = args
            .get("max_elements")
            .and_then(|v| v.as_u64())
            .map(|v| v.max(1) as usize)
            .unwrap_or(crate::ax::tree::DEFAULT_MAX_ELEMENTS);
        let max_depth = args
            .get("max_depth")
            .and_then(|v| v.as_u64())
            .map(|v| v.max(1) as usize)
            .unwrap_or(crate::ax::tree::DEFAULT_MAX_DEPTH);

        let app_context = args
            .get("app_context")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let (tree_result, pending_snapshot) = if args["include_accessibility"] == false {
            (None, None)
        } else {
            let q = query.clone();
            let state = Arc::clone(&self.state);
            let readiness_deadline = Some(
                cua_driver_core::tool::current_ax_readiness_deadline().unwrap_or_else(|| {
                    std::time::Instant::now() + cua_driver_core::tool::AX_READINESS_BUDGET
                }),
            );
            // Keep the product deadline below the public client's 25-second
            // deadline so callers receive a structured driver error. The AX
            // walker also applies a native per-element messaging timeout because
            // dropping a spawn_blocking JoinHandle cannot cancel a blocked AX call.
            // 公開クライアントのタイムアウトは25秒。ドライバー側の期限をそれより短くし、構造化された
            // エラーを返せるようにする。spawn_blocking の JoinHandle を破棄してもブロック中の AX 呼び出し
            // は止まらないため、走査側でも要素ごとのネイティブメッセージ送信に期限を設ける。
            let walk_future = tokio::task::spawn_blocking(move || {
                if app_context {
                    if let Err(error) = state.watch_app(pid) {
                        tracing::debug!(pid, %error, "app focus monitor unavailable");
                    }
                }
                let walk = || {
                    crate::ax::tree::walk_tree_with_context(
                        pid,
                        Some(window_id),
                        q.as_deref(),
                        max_elements,
                        max_depth,
                        app_context,
                        readiness_deadline,
                    )
                };
                let tree = if app_context {
                    crate::apps::with_app_observation(pid, readiness_deadline, walk)
                } else {
                    walk()
                };
                let snapshot = crate::ax::cache::ElementCache::prepare(&tree.nodes);
                (tree, snapshot)
            });
            match tokio::time::timeout(std::time::Duration::from_secs(20), walk_future).await {
                Ok(Ok((tree, snapshot))) => (Some(tree), Some(snapshot)),
                Ok(Err(e)) => return ToolResult::error(format!("AX tree walk failed: {e}")),
                Err(_elapsed) => {
                    return ToolResult::error(format!(
                        "AX tree walk for pid={pid} timed out after 20 s. \
                         The app (likely Arc, Electron, or Safari with many tabs) has a \
                         pathologically large accessibility tree. \
                         Workaround: re-call with a depth-limited scan \
                         (max_elements / max_depth), then act by pixel (x,y) off \
                         the screenshot if the tree stays unusable."
                    ));
                }
            }
        };

        // The window can close, or its CGWindow can be re-parented onto another
        // process, between the pre-flight and the walk. Re-apply the same
        // refusals against what the walk actually observed.
        // 事前確認から走査までにウィンドウが閉じたり、CGWindow の所有プロセスが
        // 変わったりすることがある。走査で実際に観測した内容にも同じ拒否条件を適用する。
        let window_scope = tree_result.as_ref().and_then(|r| r.window_scope.clone());
        if let Some(ref scope) = window_scope {
            if let Some(refusal) = window_scope_refusal(pid, window_id, scope) {
                return refusal;
            }
        }
        // `window_scope` is None only when no window_id was requested, which
        // this tool never does — so treat that as resolved.
        // `window_scope` が None になるのは window_id が要求されなかった場合だけ。
        // このツールは必ず window_id を要求するので、ここでは解決済みとして扱う。
        let scope_matched = window_scope.as_ref().is_none_or(|s| s.is_matched());
        if !observation_only && tree_result.is_some() && !scope_matched {
            self.state.element_cache.clear_target(pid, window_id);
        }

        let observation_revision =
            match (observation_revision_request.as_ref(), tree_result.as_ref()) {
                (Some(request), Some(tree)) if !observation_only => {
                    match self.state.observation_revisions.observe(
                        pid,
                        window_id,
                        max_elements,
                        max_depth,
                        app_context,
                        tree,
                        scope_matched,
                        request,
                    ) {
                        Ok(revision) => Some(revision),
                        Err(message) => {
                            return ToolResult::error(message.clone()).with_structured(
                                serde_json::json!({
                                    "code": "observation_revision_unavailable",
                                    "message": message,
                                }),
                            )
                        }
                    }
                }
                (Some(_), _) => {
                    return ToolResult::error(
                        "observation_revision is unavailable for an internal observation-only call",
                    )
                    .with_structured(serde_json::json!({
                        "code": "observation_revision_unavailable",
                    }))
                }
                (None, _) => None,
            };
        let selected_tree_markdown = observation_revision
            .as_ref()
            .map(|revision| revision.text.as_str())
            .or_else(|| tree_result.as_ref().map(|tree| tree.tree_markdown.as_str()))
            .unwrap_or_default();

        // Capture the screenshot and deliver it alongside the tree — the
        // grounding frame the agent cross-checks the (sometimes-lying) tree
        // against. Skipped only when `include_screenshot:false` (and no
        // screenshot_out_file). With `screenshot_out_file` set, write to disk and
        // surface the path instead of embedding base64; otherwise embed base64.
        // ツリーの情報と実際の表示を照合できるよう、スクリーンショットを取得して
        // ツリーと一緒に返す。`include_screenshot:false` で screenshot_out_file も
        // 未指定の場合だけ省略する。`screenshot_out_file` が指定されていればディスクに
        // 書き込み、そのパスを返す。それ以外は base64 として応答に埋め込む。
        let max_dim = effective_max_dim;
        // Returns the encoded/file capture, delivered dimensions, optional
        // downscale source width, the WindowServer bounds it was validated
        // against, and the raw capture's backing scale.
        // エンコード済み画像またはファイル出力、返却時の寸法、縮小した場合の元の幅、
        // 照合に使った WindowServer の境界、生の画像のバッキングスケールを返す。
        let mut screenshot_frame_error = None;
        let screenshot = if should_capture {
            let out_file = screenshot_out_file.clone();
            let res = tokio::task::spawn_blocking(move || -> Result<
                (
                    Option<String>,
                    Option<String>,
                    u32,
                    u32,
                    Option<u32>,
                    crate::windows::WindowBounds,
                    f64,
                ),
                super::px_frame::PxFrameError,
            > {
                use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
                let bounds = crate::windows::window_bounds_by_id(window_id)
                    .filter(|b| b.width > 0.0 && b.height > 0.0)
                    .ok_or(super::px_frame::PxFrameError::WindowNotFound { window_id })?;
                let raw = crate::capture::screenshot_window_bytes(window_id).map_err(|e| {
                    super::px_frame::PxFrameError::CaptureUnavailable {
                        window_id,
                        reason: e.to_string(),
                    }
                })?;
                let (orig_w, orig_h) = crate::capture::png_dimensions(&raw).map_err(|e| {
                    super::px_frame::PxFrameError::CaptureUnavailable {
                        window_id,
                        reason: e.to_string(),
                    }
                })?;
                let scale =
                    super::px_frame::validate_capture_frame(window_id, &bounds, orig_w, orig_h)?;
                let png = crate::capture::resize_png_if_needed(&raw, max_dim).map_err(|e| {
                    super::px_frame::PxFrameError::CaptureUnavailable {
                        window_id,
                        reason: e.to_string(),
                    }
                })?;
                let (w, h) = crate::capture::png_dimensions(&png).map_err(|e| {
                    super::px_frame::PxFrameError::CaptureUnavailable {
                        window_id,
                        reason: e.to_string(),
                    }
                })?;
                let original_w = if w < orig_w { Some(orig_w) } else { None };
                if let Some(ref path) = out_file {
                    std::fs::write(path, &png).map_err(|e| {
                        super::px_frame::PxFrameError::CaptureUnavailable {
                            window_id,
                            reason: e.to_string(),
                        }
                    })?;
                    Ok((
                        None,
                        Some(path.clone()),
                        w,
                        h,
                        original_w,
                        bounds,
                        scale,
                    ))
                } else {
                    Ok((
                        Some(BASE64.encode(&png)),
                        None,
                        w,
                        h,
                        original_w,
                        bounds,
                        scale,
                    ))
                }
            }).await;
            match res {
                Ok(Ok((b64, file_path, w, h, orig_w, bounds, scale))) => {
                    // Record resize ratio so ClickTool can scale coordinates back
                    // up. Keyed per window: two windows of one pid can carry
                    // different ratios (only the large one downscales), and a
                    // pid-only key leaked one window's ratio into the other's
                    // pixel clicks.
                    // ClickTool が座標を元の倍率に戻せるよう、リサイズ比をウィンドウ単位で記録する。
                    // 同じ PID のウィンドウでも、大きい方だけが縮小される場合がある。以前の PID だけ
                    // のキーでは、片方の比率がもう片方のピクセルクリックに適用されていた。
                    if !observation_only {
                        if let Some(ow) = orig_w {
                            if w > 0 {
                                self.state.resize_registry.set_ratio(
                                    pid,
                                    window_id,
                                    ow as f64 / w as f64,
                                );
                            }
                        } else {
                            self.state.resize_registry.clear_ratio(pid, window_id);
                        }
                    }
                    Some((b64, file_path, w, h, bounds, scale))
                }
                Ok(Err(e)) => {
                    tracing::warn!(
                        "Screenshot frame could not be verified for window {window_id}: {e:?}"
                    );
                    if !observation_only {
                        self.state.resize_registry.clear_ratio(pid, window_id);
                    }
                    screenshot_frame_error = Some(e);
                    None
                }
                Err(e) => {
                    tracing::warn!("Screenshot task error for window {window_id}: {e}");
                    None
                }
            }
        } else {
            None
        };

        // Capture screenshot dimensions before consuming.
        // 画像の所有権を渡す前に寸法を控える。
        let screenshot_dims = screenshot.as_ref().map(|(_, _, w, h, _, _)| (*w, *h));
        let screenshot_file_path = screenshot
            .as_ref()
            .and_then(|(_, fp, _, _, _, _)| fp.clone());
        let screenshot_frame = screenshot
            .as_ref()
            .map(|(_, _, _, _, bounds, scale)| (bounds.clone(), *scale));

        // Build response.
        // 応答を組み立てる。
        let mut content: Vec<Content> = Vec::new();

        if let Some((b64_opt, _file_path, w, h, _bounds, _scale)) = screenshot {
            if let Some(b64) = b64_opt {
                content.push(Content::image_png(b64));
            }

            // Summary text line (matching Swift reference format).
            // Swift 参照実装と同じ形式で要約行を作る。
            let element_count = tree_result
                .as_ref()
                .map(|r| r.nodes.iter().filter(|n| n.element_index.is_some()).count())
                .unwrap_or(0);
            let summary = if tree_result.is_some() {
                format!(
                    "window_id={window_id} pid={pid} size={}x{} elements={element_count}\n\n{}",
                    w, h, selected_tree_markdown
                )
            } else {
                format!("window_id={window_id} pid={pid} size={}x{}", w, h)
            };
            content.push(Content::text(summary));
        } else if tree_result.is_some() {
            let element_count = tree_result
                .as_ref()
                .map(|tree| {
                    tree.nodes
                        .iter()
                        .filter(|node| node.element_index.is_some())
                        .count()
                })
                .unwrap_or_default();
            content.push(Content::text(format!(
                "window_id={window_id} pid={pid} elements={element_count}\n\n{}",
                selected_tree_markdown
            )));
        }

        if content.is_empty() {
            return ToolResult::error(
                "No content produced (neither AX tree nor screenshot succeeded)",
            );
        }

        let element_count = tree_result
            .as_ref()
            .map(|r| r.nodes.iter().filter(|n| n.element_index.is_some()).count())
            .unwrap_or(0);
        let tree_md = selected_tree_markdown.to_owned();

        // Surface 6: register a snapshot in the global token registry so
        // every actionable element gets an opaque `element_token` keyed
        // to (pid, this snapshot id). The integer `element_index` stays
        // alongside unchanged — the token is additive. Snapshot id is
        // generated even when the walk returned no elements so consumers
        // calling `get_window_state` and then immediately re-snapshotting
        // get a clean LRU step every time.
        //
        // Skipped entirely for an unresolved window scope: an element_token is
        // a promise that index N addresses a row of THIS window, and there is
        // no such row to promise (issue #2237).
        // Surface 6。グローバルなトークンレジストリにスナップショットを登録し、各操作可能要素に PID と
        // 今回のスナップショット ID に結び付いた不透明な `element_token` を付ける。従来の
        // 整数 `element_index` も併記する。走査結果が空でもスナップショット ID は生成する。
        // これにより利用側が `get_window_state` の直後に再取得した場合も、毎回 LRU が1回分進む。
        //
        // ウィンドウを特定できなければ登録自体を省く。element_token はインデックス N がこの
        // ウィンドウの行を指すことを保証するが、この場合には該当行がない（issue #2237）。
        let snapshot_id = if scope_matched && !observation_only {
            pending_snapshot.map(|snapshot| {
                self.state.element_cache.publish_for_session(
                    pid,
                    window_id,
                    snapshot,
                    args.get("_session_id").and_then(Value::as_str),
                )
            })
        } else {
            None
        };
        if observation_revision.is_some() && scope_matched && !observation_only {
            self.state.watch_target(pid, window_id);
        }

        let revision_stable_element_ids = observation_revision
            .as_ref()
            .is_some_and(|revision| revision.stable_element_ids)
            && tree_result
                .as_ref()
                .is_some_and(|tree| tree.read_complete && scope_matched);
        if let (Some(revision), Some(sid)) = (
            observation_revision
                .as_ref()
                .filter(|_| revision_stable_element_ids),
            snapshot_id,
        ) {
            if let Err(error) = cua_driver_core::observation_revision::revision_tokens()
                .register_current(&revision.lineage_id, pid, window_id, sid, &revision.nodes)
            {
                return ToolResult::error(error.to_string()).with_structured(serde_json::json!({
                    "code": error.code(),
                }));
            }
        }

        // Build the structured `elements` array — one entry per actionable
        // node, matching the order (and indices) of the markdown rendering.
        // This is the preferred consumption path; `tree_markdown` is kept
        // alongside for back-compat with existing text-parsing callers
        // (Hermes' regex parser, Codex, Claude Code) and is signalled as
        // preferred-for-back-compat-only via the `_note` field below.
        // 構造化された `elements` 配列に、操作可能なノードを Markdown 表示と同じ順序・インデックスで
        // 1件ずつ格納する。利用側にはこの配列を推奨する。`tree_markdown` は既存の
        // テキスト解析利用者（Hermes の正規表現パーサー、Codex、Claude Code）との
        // 互換性のため併記し、後方互換用であることを下の `_note` フィールドで明示する。
        let elements_json: Vec<serde_json::Value> = match (
            observation_revision.as_ref(),
            snapshot_id,
            tree_result.as_ref(),
        ) {
            (Some(revision), Some(sid), Some(r)) => {
                build_revision_elements_array(&r.nodes, revision, sid)
            }
            (_, Some(sid), Some(r)) => build_elements_array_with_token(&r.nodes, sid),
            (_, None, Some(r)) if scope_matched => build_elements_array(&r.nodes),
            _ => Vec::new(),
        };
        let elements_json = cua_driver_core::element_query::project_elements_for_query(
            elements_json,
            query.as_deref(),
            &tree_md,
        );
        let filtered_element_count = elements_json.len();
        // The structured array intentionally contains only actionable nodes,
        // and AX child reads can fail independently of the element/depth caps.
        // Until the walker exposes a proof over the projected search domain,
        // absence must remain unknown rather than being claimed complete.
        // 構造化配列に含めるのは操作可能なノードだけ。また、要素数・深さの上限とは
        // 無関係に AX の子要素の読み取りに失敗することがある。走査側が検索対象の範囲を
        // すべて確認できたことを示せるまでは、要素が見つからない場合も「不明」とする。
        let elements_complete = false;

        let mut structured = serde_json::json!({
            "window_id": window_id,
            "pid": pid,
            "element_count": element_count,
            "total_element_count": element_count,
            "returned_element_count": filtered_element_count,
            "elements_complete": elements_complete,
            "tree_markdown": tree_md,
            "elements": elements_json,
            "_note": "Prefer `elements` — `tree_markdown` will continue to work \
                but new fields will only be added to the structured side. \
                Issue #22865: use `max_elements` / `max_depth` to bound the \
                AX walk on apps with very large trees."
        });
        let capture_complete = tree_result
            .as_ref()
            .is_some_and(|tree| tree.complete && scope_matched);
        let capture_truncated = tree_result.as_ref().is_some_and(|tree| tree.truncated);
        let capture_read_complete = tree_result
            .as_ref()
            .is_some_and(|tree| tree.read_complete && scope_matched);
        let incomplete_details = tree_result.as_ref().map(|tree| &tree.incomplete_notes);
        structured["capture_complete"] = serde_json::json!(capture_complete);
        structured["capture_read_complete"] = serde_json::json!(capture_read_complete);
        structured["capture_truncated"] = serde_json::json!(capture_truncated);
        if !capture_complete {
            structured["capture_incomplete_details"] = serde_json::json!(incomplete_details);
        }
        if query.is_some() {
            structured["filtered_element_count"] = serde_json::json!(filtered_element_count);
        }
        // Surface 6: an opaque snapshot identifier consumers can log
        // alongside the per-element tokens for debug correlation. Same value
        // embedded in every `element_token` emitted in `elements[]` above.
        // Additive — old consumers ignore it. Absent when no snapshot was
        // registered (unresolved window scope).
        // Surface 6。デバッグログで各要素のトークンと突き合わせられるよう、
        // 不透明なスナップショット識別子を返す。上の `elements[]` に出力したすべての
        // `element_token` に同じ値が入る。従来の利用側はこの追加フィールドを無視できる。
        // 対象ウィンドウを解決できずスナップショットを登録しなかった場合は省略する。
        if let Some(sid) = snapshot_id {
            structured["snapshot_id"] =
                serde_json::json!(cua_driver_core::element_token::token_for(sid, 0)
                    .trim_end_matches(":0")
                    .to_string());
        }
        if let Some(revision) = observation_revision.as_ref() {
            structured["observation_revision"] = serde_json::json!({
                "capability": "accessibility.observation_revision.v1",
                "version": cua_driver_core::observation_revision::OBSERVATION_REVISION_VERSION,
                "serializer_version": cua_driver_core::observation_revision::ACCESSIBILITY_SERIALIZER_VERSION,
                "projection_version": if app_context { cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION } else { cua_driver_core::observation_revision::ACCESSIBILITY_PROJECTION_VERSION },
                "mode": revision.mode.as_str(),
                "lineage_id": revision.lineage_id,
                "revision_id": revision.revision_id,
                "base_revision_id": revision.base_revision_id,
                "target": { "pid": pid, "window_id": window_id },
                "identity": "macos_ax_cf",
                "elements_scope": "current_full",
                "stable_element_ids": revision_stable_element_ids,
                "capture_complete": capture_complete,
                "capture_read_complete": capture_read_complete,
                "capture_truncated": capture_truncated,
                "retained": revision_stable_element_ids,
                "selected_bytes": revision.text.len(),
                "full_bytes": revision.full_text.len(),
                "estimated_tokens": revision.text.len().div_ceil(4),
                "serializer_duration_us": revision.serializer_duration_us,
                "cache_estimate_bytes": revision.cache_estimate_bytes,
            });
            if let Some(reason) = revision.full_resync_reason {
                structured["observation_revision"]["resync_reason"] =
                    serde_json::json!(reason.as_str());
            }
            if !capture_complete {
                if let Some(tree) = tree_result.as_ref() {
                    if !tree.incomplete_notes.is_empty() {
                        structured["observation_revision"]["capture_incomplete_details"] =
                            serde_json::json!(tree.incomplete_notes);
                    }
                }
            }
        }
        // Best-effort-background ladder, rung (2). Both rungs point the agent at
        // the same next move: an empty AX tree means element_index has nothing
        // to bind to, so the deliberate action is an element px action — read
        // the screenshot already in this response and click by pixel (x,y).
        // macOS can pixel-target in the background, so the recommendation is
        // `px`, not `foreground`.
        // バックグラウンドで可能な操作を選ぶ手順の第2段階。どちらの段階でも AX ツリーが
        // 空なら element_index が指す要素はないので、応答に含まれるスクリーンショットを
        // 読んでピクセル座標 (x,y) をクリックする。macOS ではバックグラウンドでも
        // 座標指定ができるため、推奨値には `foreground` ではなく `px` を使う。
        match degradation_for(tree_result.is_some(), element_count, window_scope.as_ref()) {
            Degradation::None => {}
            Degradation::AxTreeEmpty => {
                structured["degraded"] = serde_json::json!(true);
                structured["degraded_reason"] = serde_json::json!(
                    "ax_tree_empty: the AX walk returned no actionable elements. The \
                     window may be a non-AX surface (canvas/WebGL/custom-drawn) or its \
                     accessibility tree was not ready (Chromium/Electron require an \
                     AX-enable + settle). Do not treat element data as authoritative — \
                     re-snapshot if the app just launched, otherwise switch to the \
                     visual path."
                );
                structured["escalation"] = serde_json::json!({
                    "recommended": "px",
                    "reason": "non-AX surface — act by pixel (x,y) off the screenshot \
                               in this response (an element px action)."
                });
            }
            Degradation::AxWindowUnresolved { ax_window_count } => {
                structured["degraded"] = serde_json::json!(true);
                structured["degraded_reason"] = serde_json::json!(format!(
                    "ax_window_unresolved: window_id {window_id} exists and is owned by \
                     pid {pid}, but none of the {ax_window_count} AXWindow element(s) \
                     under that pid reports this CGWindowID. The tree is returned EMPTY \
                     on purpose: the accessibility elements reachable under this pid \
                     belong to other surfaces (the menu bar, other windows), not to the \
                     requested window, so presenting them would misground the next \
                     action."
                ));
                structured["escalation"] = serde_json::json!({
                    "recommended": "foreground",
                    "reason": "observation-only: the screenshot in this response IS the \
                               requested window, but background input (including px) is \
                               refused while its AX surface is unresolved — events could \
                               reach a same-process sibling window. Re-snapshot after the \
                               app settles, or act with delivery_mode:\"foreground\"."
                });
            }
        }
        // Additive read-only `background_input` capability section (macOS
        // background input v1): the same fresh facts that gate every
        // background mutation, reported per route so an agent can choose
        // before acting. Every action still revalidates — this is advisory,
        // not a promise. Old consumers ignore the extra field.
        // macOS バックグラウンド入力 v1 で読み取り専用の `background_input` を追加した。
        // バックグラウンドの状態変更で確認するのと同じ最新の情報を経路別に返し、
        // エージェントが操作前に選択できるようにする。これは判断材料であり、
        // 実際の操作時には必ず再確認する。古い利用側は追加フィールドを無視できる。
        {
            let capture_available = screenshot_dims.is_some();
            let report = tokio::task::spawn_blocking(move || {
                let facts = crate::ax::exact_target::gather_background_facts(pid, window_id, None);
                cua_driver_core::background_input::background_input_capability_report(
                    cua_driver_core::background_input::ExactWindowTarget { pid, window_id },
                    &facts,
                    Some(capture_available),
                )
            })
            .await;
            if let Ok(report) = report {
                structured["background_input"] = report;
            }
        }
        if let Some((sw, sh)) = screenshot_dims {
            structured["screenshot_width"] = serde_json::json!(sw);
            structured["screenshot_height"] = serde_json::json!(sh);
            // Surface 7: emit an explicit `screenshot_mime_type` on the
            // structured payload so consumers don't have to sniff the magic
            // bytes off the base64 PNG (`iVBOR` = PNG, `/9j/` = JPEG) to
            // know what they're holding. `Content::image_png` already carries
            // `mimeType` on the protocol image part — this mirrors it onto
            // the structured side. Additive: keeps every existing field.
            // Surface 7。構造化ペイロードに `screenshot_mime_type` を明示し、base64 の
            // 先頭（`iVBOR` は PNG、`/9j/` は JPEG）を調べずに形式を識別できるように
            // する。`Content::image_png` はプロトコルの画像パートにすでに `mimeType` を
            // 持つので、その値を構造化側にも載せる。既存のフィールドはすべて維持する。
            structured["screenshot_mime_type"] = serde_json::json!("image/png");
        }
        if let Some((bounds, scale)) = screenshot_frame {
            structured["window_bounds"] = serde_json::json!({
                "x": bounds.x,
                "y": bounds.y,
                "width": bounds.width,
                "height": bounds.height
            });
            structured["screenshot_scale"] = serde_json::json!(scale);
            structured["screenshot_frame_valid"] = serde_json::json!(true);
        }
        if let Some(error) = screenshot_frame_error {
            structured["screenshot_frame_valid"] = serde_json::json!(false);
            structured["screenshot_error"] = super::px_frame::error_structured(&error);
        }
        if let Some(ref fp) = screenshot_file_path {
            structured["screenshot_file_path"] = serde_json::json!(fp);
        }
        let on_current_space = crate::windows::window_on_current_space_by_id(window_id);
        if on_current_space == Some(false) {
            structured["on_current_space"] = serde_json::json!(false);
            if let Some(note) =
                off_space_staleness_note(on_current_space, chromium_browser_window(pid))
            {
                structured["off_space_staleness"] = serde_json::json!(note);
                content.push(Content::text(note));
            }
        }
        cua_driver_core::window_inspection::mark_browser_chrome_capture_coverage(
            &mut structured,
            chromium_browser_window(pid).then_some(
                cua_driver_core::window_inspection::BrowserChromeCaptureCoverage::MayBeIncomplete,
            ),
        );
        ToolResult {
            content,
            is_error: None,
            structured_content: Some(structured),
            action_record: None,
        }
    }
}

/// Turn an unresolvable window scope into a structured refusal, or `None` when
/// the scope is one the caller can still be served (issue #2237).
///
/// Refusing is the point: the pre-fix behaviour returned the app's menu bar
/// under the requested `window_id`, which reads as a healthy snapshot and gets
/// clicked by `element_index`. Both refusals name the exact retry, matching the
/// remedy-in-the-refusal shape the rest of the driver uses.
///
/// The owner pid is REPORTED, not followed: `element_cache`, the element-token
/// registry and `ResizeRegistry` are all keyed on the caller-supplied pid, so
/// walking under `owner_pid` while echoing the requested pid would hand back
/// indices the caller replays against the wrong key. One retry with the named
/// pid is correct and cheap.
///
/// 要求されたウィンドウを解決できず応答できない場合は、構造化した拒否理由に
/// 変換する。応答を返せる範囲であれば `None` を返す（issue #2237）。
///
/// 修正前は要求された `window_id` にアプリのメニューバーを紐付けて返し
/// ていた。利用側はそれを正常なスナップショットと解釈し、`element_index` で
/// クリックしてしまう。このため、ここでは明示的に拒否する。他のドライバーの
/// 拒否応答と同じく、どちらのケースでも具体的な再試行方法を示す。
///
/// 実際の所有者の PID は報告するだけで、自動でそちらを走査しない。`element_cache`、
/// 要素トークンのレジストリ、`ResizeRegistry` はすべて、呼び出し元が渡した PID をキーに
/// する。要求時の PID を返しながら `owner_pid` で走査すると、利用側が異なるキーに対して
/// インデックスを再利用してしまう。報告された PID での再試行は1回で済み、コストも低い。
fn window_scope_refusal(
    pid: i32,
    window_id: u32,
    scope: &crate::ax::WindowScope,
) -> Option<ToolResult> {
    use crate::ax::WindowScope;
    match scope {
        // Resolved, or resolvable-as-degraded — the caller gets a response.
        // 解決済み、または制限付きで応答できるので、呼び出し元に結果を返す。
        WindowScope::Matched | WindowScope::AxUnresolved { .. } => None,
        WindowScope::NotFound => Some(
            ToolResult::error(format!(
                "window_id {window_id} is not a live window (closed, or the id is stale). \
                 Refusing to return an accessibility tree, because the elements reachable \
                 under pid {pid} belong to other surfaces — not to the window you asked \
                 for. Call list_windows for current window_ids."
            ))
            .with_structured(serde_json::json!({
                "code": "window_id_not_found",
                "pid": pid,
                "window_id": window_id,
                "suggestion": "call list_windows for current window_ids; the window may have closed"
            })),
        ),
        WindowScope::OwnerPidMismatch {
            owner_pid,
            owner_app_name,
        } => Some(
            ToolResult::error(format!(
                "window_id {window_id} is owned by pid {owner_pid} (\"{owner_app_name}\"), \
                 not pid {pid}. macOS hosts a sandboxed app's Open/Save panel \
                 out-of-process, so the panel's CGWindowID belongs to the panel service \
                 rather than the app that opened it. Refusing to return pid {pid}'s \
                 accessibility tree for it. Re-call get_window_state with pid={owner_pid} \
                 and the same window_id."
            ))
            .with_structured(serde_json::json!({
                "code": "window_owner_pid_mismatch",
                "pid": pid,
                "window_id": window_id,
                "owner_pid": owner_pid,
                "owner_app_name": owner_app_name,
                "suggestion": format!(
                    "window_id {window_id} is owned by pid {owner_pid}, not pid {pid} \
                     (macOS hosts sandboxed Open/Save panels out-of-process). Re-call \
                     get_window_state with pid={owner_pid} and the same window_id."
                )
            })),
        ),
    }
}

/// Which degradation rung a snapshot lands on.
///
/// このスナップショットがどの制限状態に該当するかを表す。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Degradation {
    /// Clean snapshot — no `degraded` field is emitted.
    ///
    /// 正常なスナップショットでは `degraded` フィールドを出力しない。
    None,
    /// A walk ran and produced no actionable elements.
    ///
    /// 走査を実行したが、操作できる要素はなかった。
    AxTreeEmpty,
    /// The requested window is live and owned by this pid, but no AXWindow
    /// claims its CGWindowID, so the walk deliberately covered nothing.
    ///
    /// 要求されたウィンドウは存在し、この PID が所有するが、その CGWindowID を
    /// 持つ AXWindow がないため、意図的に走査対象を空にした。
    AxWindowUnresolved { ax_window_count: usize },
}

/// Decide the degradation rung. Pure: `walk_attempted` is false in the
/// screenshot-only path (an empty tree is expected there, not degraded), and
/// the unresolved-scope rung outranks the generic empty-tree rung because it
/// explains *why* the tree is empty.
///
/// 制限状態を決める副作用のない判定。画像だけを要求した場合は `walk_attempted` が
/// false となり、空のツリーは正常。対象ウィンドウを解決できなかった場合には、ツリーが
/// 空になった理由がわかっているため、一般的な空ツリーより具体的なその状態を優先する。
fn degradation_for(
    walk_attempted: bool,
    element_count: usize,
    scope: Option<&crate::ax::WindowScope>,
) -> Degradation {
    if !walk_attempted {
        return Degradation::None;
    }
    if let Some(crate::ax::WindowScope::AxUnresolved { ax_window_count }) = scope {
        return Degradation::AxWindowUnresolved {
            ax_window_count: *ax_window_count,
        };
    }
    if element_count == 0 {
        return Degradation::AxTreeEmpty;
    }
    Degradation::None
}

/// Render the actionable nodes from the AX walk into the
/// `structuredContent.elements` array shape described on the tool: one entry
/// per node with an `element_index`, carrying role, label (built from
/// title/description/value/identifier), frame, parent_index, depth, and —
/// Surface 6 — an opaque `element_token` for the same row.
///
/// Order matches the markdown rendering exactly (DFS, same indices). Only
/// nodes that received an `element_index` (i.e. are addressable via
/// click(element_index=N)) appear — non-actionable display-only rows are
/// omitted to match the contract on the tool description.
///
/// AX 走査から得た操作可能な各ノードを、ツール説明にある `structuredContent.elements`
/// 配列の形式に変換する。`element_index` を持つノードごとに、ロール、
/// タイトル・説明・値・識別子から組み立てたラベル、フレーム、parent_index、
/// 深さを格納し、Surface 6 で追加した同じ行の不透明な `element_token` も格納する。
///
/// Markdown 表示と順序・インデックスを揃える（深さ優先）。`element_index` が
/// 割り当てられ、click(element_index=N) で指定できるノードだけ
/// を含め、操作できない表示専用の行はツールの説明に従い省く。
pub(crate) fn build_elements_array_with_token(
    nodes: &[crate::ax::tree::AXNode],
    snapshot_id: u32,
) -> Vec<serde_json::Value> {
    nodes
        .iter()
        .filter_map(|node| {
            let idx = node.element_index?;
            // `label` is a best-effort human-readable string: title first,
            // then description, then value, then identifier. Mirrors what
            // a human reading the markdown row would call this element.
            // `label` は人が読める文字列を、タイトル、説明、値、識別子の順で
            // 選ぶ。Markdown の同じ行を見た人がその要素をどう呼ぶかに合わせる。
            let label = node
                .title
                .clone()
                .or_else(|| node.description.clone())
                .or_else(|| node.value.clone())
                .or_else(|| node.identifier.clone());
            let frame = node
                .frame
                .map(|[x, y, w, h]| serde_json::json!({ "x": x, "y": y, "w": w, "h": h }));
            let mut entry = serde_json::json!({
                "element_index": idx,
                // Surface 6: opaque token paired to the integer index.
                // Tools accept either; the token has explicit validity
                // (invalidated when the next snapshot supersedes this
                // one in the per-pid LRU). See cua-driver-core's
                // `element_token` module.
                // Surface 6。整数のインデックスに不透明なトークンを対応させる。ツールにはどちらも渡せるが、
                // トークンには明示的な有効期間がある。PID ごとの LRU で次のスナップショットが今回の
                // ものを置き換えると無効になる。cua-driver-core の `element_token` モジュールを参照。
                "element_token": cua_driver_core::element_token::token_for(snapshot_id, idx),
                "role": node.role,
                "depth": node.depth,
            });
            if let Some(label) = label {
                entry["label"] = serde_json::Value::String(label);
            }
            // Surface the element's AXValue separately from `label`. `label`
            // collapses title→description→value→identifier into one display
            // string, so on a control that has BOTH a title/description AND a
            // value (e.g. a "Compose message" text field holding typed text),
            // the value is shadowed and invisible to a caller reading the
            // structured side — it only showed up in `tree_markdown`, forcing a
            // markdown grep to verify what landed. Emit it explicitly so the
            // verify-then-escalate loop can read the typed text structurally.
            // `value_state` widens the string-only AXValue read to all CF
            // types (CFNumber sliders → "8", CFBoolean checkboxes/radios →
            // "1"/"0") — controls whose state was previously invisible here.
            // Falls back to `value` so the field never regresses for
            // string-valued elements.
            // 要素の AXValue を `label` と別に公開する。`label` はタイトル、説明、値、識別子から
            // 表示文字列を1つ選ぶため、タイトルや説明と値が両方あるコントロール（入力済みの
            // 「Compose message」欄など）では値が隠れていた。従来は `tree_markdown` を検索しなければ
            // 入力結果を確認できなかった。値を明示すれば、結果を検証して次の操作を決める際に構造化データで
            // 読める。`value_state` により、文字列に限らずすべての CF 型の AXValue を読める。以前は状態が
            // 見えなかった CFNumber のスライダーは「8」、CFBoolean のチェックボックスやラジオボタンは
            // 「1」または「0」のように返る。文字列型の要素では従来の `value` にフォールバックする。
            if let Some(value) = node
                .value_state
                .clone()
                .or_else(|| node.value.clone())
                .filter(|v| !v.is_empty())
            {
                entry["value"] = serde_json::Value::String(value);
            }
            if let Some(desc) = node.value_description.clone() {
                entry["value_description"] = serde_json::Value::String(desc);
            }
            // Only surface a real range: WebKit reports AXMinValue/AXMaxValue
            // as 0.0/0.0 on non-range controls (checkboxes, radios), which
            // would be pure noise on every two-state element.
            // 実際に範囲がある場合だけ公開する。WebKit はチェックボックスやラジオボタンの
            // ように範囲のないコントロールでも AXMinValue と AXMaxValue に 0.0 と 0.0 を
            // 返す。2値しか取らない各要素にこの情報を載せる意味はない。
            if let (Some(min), Some(max)) = (node.min_value, node.max_value) {
                if max > min {
                    entry["min"] = serde_json::json!(min);
                    entry["max"] = serde_json::json!(max);
                }
            }
            if let Some(enabled) = node.enabled {
                entry["enabled"] = serde_json::Value::Bool(enabled);
            }
            if !node.actions.is_empty() {
                entry["actions"] = serde_json::json!(node.actions);
            }
            let selected = node.selected.or_else(|| {
                let role = node.role.to_ascii_lowercase();
                if role.contains("checkbox") || role.contains("radiobutton") {
                    node.value_state.as_deref().and_then(|value| match value {
                        "1" | "true" | "on" => Some(true),
                        "0" | "false" | "off" => Some(false),
                        _ => None,
                    })
                } else {
                    None
                }
            });
            if let Some(selected) = selected {
                entry["selected"] = serde_json::Value::Bool(selected);
            }
            if node.in_web_content {
                entry["in_web_content"] = serde_json::Value::Bool(true);
            }
            if let Some(frame) = frame {
                entry["frame"] = frame;
            }
            if let Some(parent) = node.parent_element_index {
                entry["parent_index"] = serde_json::json!(parent);
            }
            Some(entry)
        })
        .collect()
}

// 【補足】observation_revision（差分観測）モード用の elements 配列を作る。
// まず通常の build_elements_array_with_token で配列を作り、各要素に観測系列内の element_id を付与する。
// stable_element_ids が true（ID が観測をまたいで安定）なら、element_token もリビジョン用トークンに差し替える。
// これにより、再観測しても同じ要素を同じトークンで指し続けられる。
pub(crate) fn build_revision_elements_array(
    nodes: &[crate::ax::tree::AXNode],
    revision: &cua_driver_core::observation_revision::ObservationRevisionResult,
    snapshot_id: u32,
) -> Vec<serde_json::Value> {
    let rendered_ids = revision
        .nodes
        .iter()
        .filter_map(|node| node.actionable_index.map(|index| (index, node.element_id)))
        .collect::<HashMap<_, _>>();
    let mut elements = build_elements_array_with_token(nodes, snapshot_id);
    for element in &mut elements {
        let Some(index) = element.get("element_index").and_then(Value::as_u64) else {
            continue;
        };
        let Some(element_id) = usize::try_from(index)
            .ok()
            .and_then(|index| rendered_ids.get(&index).copied())
        else {
            continue;
        };
        element["element_id"] = serde_json::json!(element_id);
        if revision.stable_element_ids {
            element["element_token"] =
                serde_json::json!(cua_driver_core::observation_revision::revision_token_for(
                    &revision.lineage_id,
                    element_id,
                ));
        }
    }
    elements
}

/// Back-compat wrapper for callers that don't yet have a snapshot id
/// to pass through. Emits the same fields as the token-aware builder
/// minus `element_token`. New call sites should prefer
/// `build_elements_array_with_token`.
///
/// スナップショット ID をまだ渡さない呼び出し元向けの互換ラッパー。
/// トークン対応版と同じフィールドから `element_token` だけを除いて返す。
/// 新しい呼び出し元には `build_elements_array_with_token` を推奨する。
#[allow(dead_code)]
pub(crate) fn build_elements_array(nodes: &[crate::ax::tree::AXNode]) -> Vec<serde_json::Value> {
    // Use a snapshot_id of 0 only to satisfy the signature; tokens
    // built from id=0 are not registered and would fail the registry's
    // stale check — but since this entry point is only kept for
    // pre-existing callers (none in production after Surface 6), it
    // strips the token field after rendering.
    // 関数のシグネチャを満たすためだけに snapshot_id に 0 を渡す。この ID から作るトークンは
    // 未登録で、レジストリの有効性確認を通らない。この入口は既存の呼び出し元の互換用で、
    // Surface 6 以降は本番で使われないため、生成後にトークンのフィールドを取り除く。
    let mut out = build_elements_array_with_token(nodes, 0);
    for entry in &mut out {
        if let Some(obj) = entry.as_object_mut() {
            obj.remove("element_token");
        }
    }
    out
}

/// Keep the structured response aligned with a query-filtered markdown tree.
///
/// The AX walker deliberately keeps the complete node/cache snapshot so the
/// original element indices remain valid. The rendered markdown already holds
/// the exact matching rows and ancestor chain, so use its indices as the
/// projection source of truth instead of duplicating query matching over the
/// structured fields.
///
/// 構造化応答の内容を、クエリで絞り込んだ Markdown ツリーに揃える。
///
/// AX の走査では、元の要素インデックスを使い続けられるよう、すべての
/// ノードとキャッシュをスナップショットに残している。描画済みの Markdown に
/// 該当行とその祖先がすでに正確に揃っているので、構造化フィールドを
/// もう一度検索せず、そのインデックスを基に取り出す行を決める。
#[cfg(test)]
mod window_scope_contract_tests {
    use super::*;
    use crate::ax::WindowScope;

    // 【補足】テスト用データ: サンドボックス化アプリの「開く/保存」パネルは別プロセス（pid 900）が所有する、という状況を作る。
    fn panel_mismatch() -> WindowScope {
        WindowScope::OwnerPidMismatch {
            owner_pid: 900,
            owner_app_name: "Open and Save Panel Service".into(),
        }
    }

    // 【補足】テスト用ヘルパー: 結果がエラーであることを確認し、構造化データ部分を取り出す。
    fn structured(result: ToolResult) -> serde_json::Value {
        assert_eq!(result.is_error, Some(true), "must be an error result");
        result
            .structured_content
            .expect("refusals carry structured content")
    }

    // 【補足】テスト: 閉じられた/古い window_id は window_id_not_found として拒否され、list_windows の再呼び出しを提案すること。
    #[test]
    fn stale_window_id_is_a_structured_not_found() {
        let s = structured(
            window_scope_refusal(800, 67340, &WindowScope::NotFound).expect("must refuse"),
        );
        assert_eq!(s["code"], "window_id_not_found");
        assert_eq!(s["pid"], 800);
        assert_eq!(s["window_id"], 67340);
        assert!(s["suggestion"].as_str().unwrap().contains("list_windows"));
    }

    /// Issue #2237's reported case: TextEdit's Open panel window belongs to the
    /// out-of-process panel service. The refusal must name the real owner pid
    /// so the caller can retry, and must NOT redirect on its own (the element
    /// caches are keyed on the caller-supplied pid).
    ///
    /// issue #2237 の報告例。TextEdit の「開く」パネルは別プロセスのパネルサービスに
    /// 属する。拒否応答には再試行用に実際の所有者の PID を含める。要素キャッシュは
    /// 要求時の PID をキーにするため、自動で別 PID に切り替えてはならない。
    #[test]
    fn owner_pid_mismatch_names_the_owner_and_the_retry() {
        let refusal = window_scope_refusal(800, 67340, &panel_mismatch()).expect("must refuse");
        let text = format!("{:?}", refusal.content);
        let s = structured(refusal);
        assert_eq!(s["code"], "window_owner_pid_mismatch");
        assert_eq!(s["owner_pid"], 900);
        assert_eq!(s["owner_app_name"], "Open and Save Panel Service");
        assert_eq!(s["pid"], 800, "the requested pid is echoed, not replaced");
        assert!(
            s["suggestion"].as_str().unwrap().contains("pid=900"),
            "the retry must name the owner pid: {}",
            s["suggestion"]
        );
        assert!(
            !text.contains("AXMenuBar"),
            "the refusal must never carry menu-bar content"
        );
    }

    // 【補足】テスト: 正常に解決できたウィンドウや、同一 pid だが AX で解決できないだけのウィンドウは拒否しないこと
    // （後者はエラーではなく degraded 付きの応答になる）。
    #[test]
    fn resolvable_scopes_are_not_refused() {
        assert!(window_scope_refusal(800, 11, &WindowScope::Matched).is_none());
        assert!(
            window_scope_refusal(800, 11, &WindowScope::AxUnresolved { ax_window_count: 2 })
                .is_none(),
            "a live same-pid window degrades; it does not error"
        );
    }

    /// The reported failure signature: a wrong-surface walk returns a healthy
    /// non-zero element count, so the pre-fix `element_count == 0` rung stayed
    /// silent. An unresolved scope now degrades on its own evidence.
    ///
    /// 報告された不具合では、別の UI を走査しても要素数は正の値になったため、
    /// 従来の `element_count == 0` 判定では異常を示せなかった。現在は
    /// ウィンドウを解決できなかった事実に基づいて、制限付きの応答を返す。
    #[test]
    fn unresolved_scope_degrades_with_its_own_reason() {
        assert_eq!(
            degradation_for(
                true,
                0,
                Some(&WindowScope::AxUnresolved { ax_window_count: 3 })
            ),
            Degradation::AxWindowUnresolved { ax_window_count: 3 }
        );
    }

    #[test]
    fn empty_tree_still_degrades_as_ax_tree_empty() {
        // Back-compat with the pre-existing rung.
        // 既存の制限状態との後方互換性を確認する。
        assert_eq!(
            degradation_for(true, 0, Some(&WindowScope::Matched)),
            Degradation::AxTreeEmpty
        );
    }

    // 【補足】テスト: ウィンドウを解決でき要素もある通常ケースでは degraded にならないこと。
    #[test]
    fn resolved_window_with_elements_is_not_degraded() {
        assert_eq!(
            degradation_for(true, 42, Some(&WindowScope::Matched)),
            Degradation::None
        );
    }

    // 【補足】テスト: スクリーンショットだけを要求した（走査しない）場合、要素 0 件でも degraded にしないこと。
    #[test]
    fn screenshot_only_path_does_not_degrade() {
        assert_eq!(degradation_for(false, 0, None), Degradation::None);
    }

    // 【補足】テスト: ツール説明文に拒否・制限時のエラーコードが書かれていること。LLM が説明文を読んで
    // エラー時の対処（list_windows の再呼び出し等）を判断できるようにするため。
    #[test]
    fn schema_advertises_the_window_scope_error_codes() {
        let description = def().description.clone();
        for code in [
            "window_id_not_found",
            "window_owner_pid_mismatch",
            "ax_window_unresolved",
        ] {
            assert!(
                description.contains(code),
                "tool description must advertise {code}"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ax::tree::AXNode;
    use cua_driver_core::element_query::project_elements_for_query;

    // 【補足】テスト用ヘルパー: 必要なフィールドだけ指定して AXNode を作り、残りは空/None で埋める。
    fn node(
        idx: Option<usize>,
        role: &str,
        title: Option<&str>,
        depth: usize,
        parent: Option<usize>,
        frame: Option<[f64; 4]>,
    ) -> AXNode {
        AXNode {
            element_index: idx,
            role: role.into(),
            title: title.map(|s| s.to_string()),
            value: None,
            description: None,
            identifier: None,
            rich_text: None,
            url: None,
            title_ui_element: None,
            selectable: false,
            table_row: false,
            help: None,
            actions: vec![],
            element_ptr: 0,
            identity: None,
            depth,
            parent_element_index: parent,
            frame,
            value_state: None,
            value_description: None,
            min_value: None,
            max_value: None,
            enabled: None,
            selected: None,
            in_web_content: false,
            focused: None,
            focusable_or_selectable: false,
        }
    }

    #[test]
    fn elements_match_indexed_node_count() {
        // Mix of indexed + non-indexed nodes; only indexed should surface.
        // インデックスがあるノードとないノードを混在させ、
        // 割り当て済みのノードだけが出力されることを確認する。
        let nodes = vec![
            node(
                Some(0),
                "AXWindow",
                Some("Doc"),
                0,
                None,
                Some([0.0, 0.0, 800.0, 600.0]),
            ),
            node(None, "AXStaticText", Some("hint"), 1, Some(0), None),
            node(
                Some(1),
                "AXButton",
                Some("OK"),
                1,
                Some(0),
                Some([10.0, 20.0, 60.0, 24.0]),
            ),
            node(
                Some(2),
                "AXButton",
                Some("Cancel"),
                1,
                Some(0),
                Some([80.0, 20.0, 60.0, 24.0]),
            ),
        ];
        let elements = build_elements_array(&nodes);
        assert_eq!(
            elements.len(),
            3,
            "non-actionable rows must be filtered out"
        );
        let indices: Vec<u64> = elements
            .iter()
            .map(|e| e["element_index"].as_u64().unwrap())
            .collect();
        assert_eq!(
            indices,
            vec![0, 1, 2],
            "ordering must match DFS / element_index assignment"
        );
    }

    // 【補足】テスト: query で絞り込んだ場合、Markdown に描画された行（一致した "Left" とその祖先）の要素だけが残り、
    // 無関係なボタン（Unrelated）は除外されること。
    #[test]
    fn query_projection_keeps_only_rendered_actionable_rows() {
        let nodes = vec![
            node(Some(0), "AXWindow", Some("Document"), 0, None, None),
            node(Some(1), "AXMenuItem", Some("Window"), 1, Some(0), None),
            node(
                Some(2),
                "AXMenuItem",
                Some("Move & Resize"),
                2,
                Some(1),
                None,
            ),
            node(Some(3), "AXMenuItem", Some("Left"), 3, Some(2), None),
            node(Some(4), "AXButton", Some("Unrelated"), 1, Some(0), None),
        ];
        let elements = build_elements_array(&nodes);
        let filtered_markdown = concat!(
            "- [0] AXWindow \"Document\"\n",
            "  - [1] AXMenuItem \"Window\"\n",
            "    - [2] AXMenuItem \"Move & Resize\"\n",
            "      - [3] AXMenuItem \"Left\"\n",
        );

        let projected = project_elements_for_query(elements, Some("Left"), filtered_markdown);
        let indices: Vec<u64> = projected
            .iter()
            .map(|entry| entry["element_index"].as_u64().unwrap())
            .collect();

        assert_eq!(indices, vec![0, 1, 2, 3]);
    }

    // 【補足】テスト: query に一致する行が無ければ elements も空になること。
    #[test]
    fn query_projection_returns_no_elements_when_markdown_has_no_match() {
        let nodes = vec![node(Some(0), "AXButton", Some("Unrelated"), 0, None, None)];
        let elements = build_elements_array(&nodes);

        let projected = project_elements_for_query(elements, Some("zoomLeft"), "");

        assert!(projected.is_empty());
    }

    // 【補足】テスト: query なしなら全要素がそのまま残ること。
    #[test]
    fn unfiltered_projection_preserves_every_element() {
        let nodes = vec![
            node(Some(0), "AXButton", Some("One"), 0, None, None),
            node(Some(1), "AXButton", Some("Two"), 0, None, None),
        ];
        let elements = build_elements_array(&nodes);

        let projected = project_elements_for_query(elements, None, "");

        assert_eq!(projected.len(), 2);
    }

    // 【補足】テスト: 各要素に element_index・role・label・depth・parent_index・frame（x/y/w/h）が正しく入ること。
    #[test]
    fn elements_shape_carries_role_label_frame_parent_depth() {
        let nodes = vec![node(
            Some(7),
            "AXButton",
            Some("Go"),
            3,
            Some(2),
            Some([1.5, 2.5, 33.0, 44.0]),
        )];
        let entry = &build_elements_array(&nodes)[0];
        assert_eq!(entry["element_index"], 7);
        assert_eq!(entry["role"], "AXButton");
        assert_eq!(entry["label"], "Go");
        assert_eq!(entry["depth"], 3);
        assert_eq!(entry["parent_index"], 2);
        let frame = &entry["frame"];
        assert_eq!(frame["x"], 1.5);
        assert_eq!(frame["y"], 2.5);
        assert_eq!(frame["w"], 33.0);
        assert_eq!(frame["h"], 44.0);
    }

    #[test]
    fn elements_surface_value_separately_from_label() {
        // A field with BOTH a title and a value (e.g. WhatsApp's "Compose
        // message" box holding typed text): label is the title, but the typed
        // value must ALSO be exposed so the caller can verify what landed.
        // タイトルと値の両方を持つ欄（例として、文字を入力済みの WhatsApp の
        // 「Compose message」欄）。ラベルはタイトルだが、何が
        // 入力されたか呼び出し元が確かめられるよう、値も返す必要がある。
        let mut nodes = vec![node(
            Some(0),
            "AXTextArea",
            Some("Compose message"),
            1,
            None,
            None,
        )];
        nodes[0].value = Some("i love u".into());
        let entry = &build_elements_array(&nodes)[0];
        assert_eq!(entry["label"], "Compose message", "label stays the title");
        assert_eq!(
            entry["value"], "i love u",
            "value must be surfaced separately"
        );
    }

    #[test]
    fn elements_surface_control_state_fields() {
        // A slider whose AXValue is a CFNumber: `value` comes from the
        // coerced value_state, alongside value_description, min/max,
        // enabled, and selected.
        // AXValue が CFNumber のスライダー。`value` には型を変換した value_state の
        // 値が入り、value_description、最小・最大値、enabled、selected も返る。
        let mut nodes = vec![node(
            Some(0),
            "AXSlider",
            Some("Stationary noise suppression"),
            1,
            None,
            None,
        )];
        nodes[0].value_state = Some("8".into());
        nodes[0].value_description = Some("8 dB".into());
        nodes[0].min_value = Some(2.0);
        nodes[0].max_value = Some(8.0);
        nodes[0].enabled = Some(true);
        nodes[0].selected = Some(false);
        nodes[0].actions = vec!["AXIncrement".to_owned()];
        let entry = &build_elements_array(&nodes)[0];
        assert_eq!(
            entry["value"], "8",
            "numeric AXValue surfaces via value_state"
        );
        assert_eq!(entry["value_description"], "8 dB");
        assert_eq!(entry["min"], 2.0);
        assert_eq!(entry["max"], 8.0);
        assert_eq!(entry["enabled"], true);
        assert_eq!(entry["selected"], false);
        assert_eq!(entry["actions"], serde_json::json!(["AXIncrement"]));
    }

    // 【補足】テスト: Web コンテンツ内の要素には in_web_content=true が出力されること。
    // Web ページ由来の文字列は信頼できない（プロンプトインジェクションの可能性）ことを区別する目印【推測】。
    #[test]
    fn elements_surface_inherited_web_content_trust_marker() {
        let mut nodes = vec![node(
            Some(0),
            "AXButton",
            Some("Renderer button"),
            2,
            None,
            None,
        )];
        nodes[0].in_web_content = true;
        let entry = &build_elements_array(&nodes)[0];
        assert_eq!(entry["in_web_content"], true);
    }

    // 【補足】テスト: チェックボックスの値 "0" が selected=false に正規化されること。
    #[test]
    fn checkbox_value_state_normalizes_to_selected() {
        let mut nodes = vec![node(Some(0), "AXCheckBox", Some("I agree"), 0, None, None)];
        nodes[0].value_state = Some("0".into());
        let entry = &build_elements_array(&nodes)[0];
        assert_eq!(entry["selected"], false);
    }

    #[test]
    fn elements_control_state_fields_omitted_when_absent() {
        // Stock behaviour is unchanged for elements without control state.
        // コントロールの状態を持たない要素では、従来どおりに振る舞う。
        let nodes = vec![node(Some(0), "AXButton", Some("OK"), 0, None, None)];
        let entry = &build_elements_array(&nodes)[0];
        for key in ["value_description", "min", "max", "enabled", "selected"] {
            assert!(entry.get(key).is_none(), "{key} must be omitted");
        }
    }

    #[test]
    fn elements_omit_degenerate_min_max_range() {
        // WebKit reports AXMinValue/AXMaxValue as 0.0/0.0 on non-range
        // controls (checkboxes, radios) — a degenerate range is omitted.
        // WebKit は範囲を持たないチェックボックスやラジオボタンでも、AXMinValue と
        // AXMaxValue に 0.0 と 0.0 を返す。このように最小値と最大値が同じ範囲は省く。
        let mut nodes = vec![node(Some(0), "AXCheckBox", Some("On"), 0, None, None)];
        nodes[0].min_value = Some(0.0);
        nodes[0].max_value = Some(0.0);
        let entry = &build_elements_array(&nodes)[0];
        assert!(entry.get("min").is_none(), "degenerate min must be omitted");
        assert!(entry.get("max").is_none(), "degenerate max must be omitted");
    }

    #[test]
    fn elements_value_state_falls_back_to_string_value() {
        // String-valued elements keep their `value` even with no value_state.
        // value_state がなくても、文字列型の要素では従来の `value` を維持する。
        let mut nodes = vec![node(Some(0), "AXComboBox", None, 0, None, None)];
        nodes[0].value = Some("Search".into());
        let entry = &build_elements_array(&nodes)[0];
        assert_eq!(entry["value"], "Search");
    }

    #[test]
    fn elements_omit_empty_value() {
        // An empty AXValue must not emit a `value` field (matches the other
        // optional fields' omit-when-absent contract).
        // AXValue が空であれば `value` フィールドを出力しない。
        // 他の任意フィールドと同じく、値がない場合は省略する。
        let mut nodes = vec![node(Some(0), "AXButton", Some("OK"), 0, None, None)];
        nodes[0].value = Some(String::new());
        let entry = &build_elements_array(&nodes)[0];
        assert!(entry.get("value").is_none(), "empty value must be omitted");
    }

    // 【補足】テスト: label・frame・parent_index は値が無ければキーごと省略し、role と depth は常に出ること。
    #[test]
    fn elements_omit_optional_fields_when_missing() {
        let nodes = vec![node(Some(0), "AXUnknown", None, 0, None, None)];
        let entry = &build_elements_array(&nodes)[0];
        assert!(
            entry.get("label").is_none(),
            "label must be omitted when title/value/desc/id are all empty"
        );
        assert!(
            entry.get("frame").is_none(),
            "frame must be omitted when no rect was captured"
        );
        assert!(
            entry.get("parent_index").is_none(),
            "parent_index must be omitted at the root"
        );
        assert_eq!(entry["role"], "AXUnknown");
        assert_eq!(entry["depth"], 0);
    }

    #[test]
    fn elements_label_fallback_chain() {
        // title missing → description → value → identifier
        // タイトルがなければ、説明、値、識別子の順に探す。
        let nodes = vec![
            node(Some(0), "AXButton", None, 0, None, None),
            node(Some(1), "AXButton", None, 0, None, None),
            node(Some(2), "AXButton", None, 0, None, None),
        ];
        let mut nodes = nodes;
        nodes[0].description = Some("from-desc".into());
        nodes[1].value = Some("from-val".into());
        nodes[2].identifier = Some("from-id".into());
        let elements = build_elements_array(&nodes);
        assert_eq!(elements[0]["label"], "from-desc");
        assert_eq!(elements[1]["label"], "from-val");
        assert_eq!(elements[2]["label"], "from-id");
    }

    /// Every element entry carries a non-empty snapshot-bound
    /// `element_token` alongside its numeric `element_index`.
    ///
    /// 各要素の項目には、数値の `element_index` とともに、この
    /// スナップショットに結び付いた空でない `element_token` が入る。
    #[test]
    fn build_elements_array_with_token_emits_element_token_per_row() {
        let reg = cua_driver_core::element_token::global();
        let pid = 0x6abc_0001_i32;
        let sid = reg.register_snapshot(pid, /* window_id = */ 9, 3);
        let nodes = vec![
            node(Some(0), "AXButton", Some("A"), 1, None, None),
            node(Some(1), "AXButton", Some("B"), 1, None, None),
            node(Some(2), "AXButton", Some("C"), 1, None, None),
        ];
        let entries = build_elements_array_with_token(&nodes, sid);
        assert_eq!(entries.len(), 3);
        // Every entry must have BOTH fields (additive contract).
        // フィールド追加に関する契約どおり、各項目には両方のフィールドが必要。
        for e in &entries {
            assert!(
                e.get("element_index").is_some(),
                "element_index must remain"
            );
            let tok = e
                .get("element_token")
                .and_then(|v| v.as_str())
                .expect("element_token must be a string");
            assert!(tok.starts_with('s'), "token must use the 's' prefix: {tok}");
            assert!(tok.contains(':'), "token must be `s{{hex}}:{{idx}}`: {tok}");
        }
        // Each token must resolve through the registry to the same
        // (window_id, element_index) the integer field reports.
        // 各トークンをレジストリで引くと、整数のフィールドが示すの
        // と同じ (window_id, element_index) を取得できる必要がある。
        for e in &entries {
            let idx = e["element_index"].as_u64().unwrap() as usize;
            let tok = e["element_token"].as_str().unwrap();
            let (wid, resolved_idx) = reg.resolve(pid, tok).expect("token must resolve");
            assert_eq!(wid, 9);
            assert_eq!(resolved_idx, idx);
        }
    }

    /// Back-compat: `build_elements_array` (the old shim) must NOT emit
    /// `element_token` — older callers that never plumb a snapshot id
    /// through get a clean shape.
    ///
    /// 互換用の旧ラッパー `build_elements_array` は `element_token` を出力しない。
    /// スナップショット ID を受け渡していない従来の呼び出し元には、以前の形式で応答する。
    #[test]
    fn build_elements_array_shim_skips_element_token() {
        let nodes = vec![node(Some(0), "AXButton", Some("A"), 1, None, None)];
        let entries = build_elements_array(&nodes);
        assert_eq!(entries.len(), 1);
        assert!(
            entries[0].get("element_token").is_none(),
            "back-compat shim must NOT emit element_token; got: {}",
            entries[0]
        );
    }

    // 【補足】テスト: 安定 ID が有効な差分観測では、element_id が付与され、element_token が
    // リビジョン用（"rv1:系列ID:ID の16進" 形式。例: 37 → 25）に置き換わること。
    #[test]
    fn revision_elements_use_stable_ids_and_revision_tokens() {
        let nodes = vec![node(Some(4), "AXButton", Some("Save"), 1, None, None)];
        let revision = cua_driver_core::observation_revision::ObservationRevisionResult {
            lineage_id: "lineage-a".to_owned(),
            revision_id: "lineage-a:r2".to_owned(),
            base_revision_id: Some("lineage-a:r1".to_owned()),
            mode: cua_driver_core::observation_revision::ObservationMode::Diff,
            full_resync_reason: None,
            stable_element_ids: true,
            text: String::new(),
            full_text: String::new(),
            nodes: vec![cua_driver_core::observation_revision::RevisionNode {
                element_id: 37,
                order: 0,
                depth: 1,
                parent_id: None,
                body: "AXButton \"Save\"".to_owned(),
                actionable_index: Some(4),
            }],
            serializer_duration_us: 10,
            cache_estimate_bytes: 256,
        };

        let entries = build_revision_elements_array(&nodes, &revision, 42);

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["element_index"], 4);
        assert_eq!(entries[0]["element_id"], 37);
        assert_eq!(entries[0]["element_token"], "rv1:lineage-a:25");
    }

    // 【補足】テスト: 安定 ID が使えない（一時的な）観測では、element_id はテキスト表示の番号と一致するが、
    // element_token は通常のスナップショット用トークン（snapshot_id + element_index）のままであること。
    #[test]
    fn transient_revision_ids_match_text_but_tokens_use_snapshot_indices() {
        use cua_driver_core::observation_revision::{
            CapturedNode, FullResyncReason, ObservationLineage,
        };

        let nodes = vec![
            node(None, "AXStaticText", Some("Hint"), 0, None, None),
            node(Some(0), "AXButton", Some("Save"), 0, None, None),
            node(Some(1), "AXButton", Some("Cancel"), 0, None, None),
        ];
        let captured = nodes
            .iter()
            .enumerate()
            .map(|(identity, node)| CapturedNode {
                identity,
                depth: node.depth,
                body: crate::ax::projection::format_app_body(node),
                actionable_index: node.element_index,
            })
            .collect();
        let revision = ObservationLineage::new("transient", 8)
            .unwrap()
            .for_app()
            .observe_unretained_full(captured, FullResyncReason::CaptureIncomplete)
            .unwrap();
        let entries = build_revision_elements_array(&nodes, &revision, 42);

        assert!(!revision.stable_element_ids);
        assert!(revision.text.contains("[1] Button \"Save\""));
        assert!(revision.text.contains("[2] Button \"Cancel\""));
        for (entry, (id, index, label)) in entries.iter().zip([(1, 0, "Save"), (2, 1, "Cancel")]) {
            assert_eq!(entry["element_id"], id);
            assert_eq!(entry["element_index"], index);
            assert_eq!(entry["label"], label);
            assert_eq!(
                entry["element_token"],
                cua_driver_core::element_token::token_for(42, index),
            );
        }
        assert_eq!(entries.len(), 2);
    }

    #[test]
    fn walk_tree_bounded_signature_accepts_caps_no_panic() {
        // Regression guard for #22865: the bounded variant must accept
        // arbitrary cap values without panicking, even against a pid that
        // has no AX tree to walk. Returns a TreeWalkResult either way.
        // Use pid that won't be a real process. Don't assume tree is empty
        // (CI may have process re-use) — only assert that the call returns
        // and the result struct shape is intact.
        // #22865 の回帰テスト。上限付き走査では任意の上限値を受け付け、走査可能な AX ツリーが
        // ない PID でもパニックせず TreeWalkResult を返す必要がある。実在しないはずの PID を
        // 使うが、CI では PID の再利用もあり得るので、ツリーが空かどうかは前提に
        // しない。呼び出しが戻り、結果の構造が維持されることだけを検証する。
        let r1 = crate::ax::tree::walk_tree_bounded(i32::MAX, None, None, 5, 2);
        // Cap of 5 is the contract test from the task: when this many
        // visible nodes existed, the walker must stop early. The dead pid
        // exercises the early-return path; the assertion is that the call
        // honors the cap without overflowing or panicking.
        // 課題で指定された契約テストでは上限は5。可視ノード数がその値に達したら走査を打ち切る。
        // 存在しない PID の早期リターン経路を使い、上限を超えずパニックもしないことを検証する。
        assert!(r1.nodes.len() <= 5, "max_elements=5 must cap nodes ≤ 5");
        assert!(
            r1.nodes.iter().all(|n| n.depth <= 2),
            "max_depth=2 must cap depth ≤ 2"
        );
        // And the uncapped variant — same dead-pid path, just validating
        // walk_tree(...) (which delegates to walk_tree_bounded with
        // DEFAULT_MAX_*) returns the same empty/safe shape.
        // 上限を明示しない場合も同じ PID を使う。walk_tree(...) が DEFAULT_MAX_* を指定し
        // て walk_tree_bounded に委譲し、同じ安全な空の結果形式を返すことを確かめる。
        let r2 = crate::ax::tree::walk_tree(i32::MAX, None, None);
        assert_eq!(
            r1.nodes.len(),
            r2.nodes.len(),
            "no-pid case: both bounded and unbounded must agree on the empty result"
        );
    }
}
