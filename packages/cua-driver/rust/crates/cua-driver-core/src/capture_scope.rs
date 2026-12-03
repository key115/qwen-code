//! Per-session capture/action scope policy.
//!
//! The policy is keyed exclusively by the public, caller-declared `session`
//! argument. Reserved transport mirrors such as `_session_id` must never mint
//! policy state: doing so would let an anonymous proxy connection bypass the
//! per-session contract.
//!
//! セッションごとのキャプチャ・操作範囲のポリシー。
//!
//! ポリシーのキーに使うのは、呼び出し元が公開引数 `session` で
//! 宣言した値だけである。通信層の予約フィールド `_session_id`
//! などからポリシー状態を新規作成してはならない。匿名の
//! プロキシ接続にもセッション別の契約を適用するためである。

// 【補足】このファイルの役割:
// cua-driver（AI エージェントが PC の画面を見て操作するためのドライバー）で、
// 「セッションごとに、ウィンドウ単位の操作だけを許すか、デスクトップ全体の操作も許すか」
// というキャプチャ範囲（capture scope）のポリシーを保持・判定する。
// - プロセス全体で共有する HashMap（SESSION_SCOPES）にセッション ID → 状態を記録する。
// - session_tools.rs の start_session / escalate_session ツールが bind_session() /
//   escalate_session() を呼んで状態を作成・更新する。
// - tool.rs のツール実行前ゲートが enforce_tool() を呼び、範囲外のツール呼び出しを拒否する。
// - session.rs のセッション終了処理が clear_session() / clear_sessions_with_prefix() で状態を消す。
// 【補足】`session` 引数を明示した「旧来のキャプチャ範囲互換契約」を選んだセッションだけが
// 対象で、それ以外のセッションでは enforce_tool() は常に Ok を返す（下の enforce_tool 参照）。

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

// 【補足】契約クレート（cua_driver_contract）の型を別名で再公開している（`pub use ... as ...`）。
// - CaptureScopePolicy: 宣言されたポリシー。Auto（既定）/ Window（ウィンドウ限定で固定）/
//   Desktop（最初からデスクトップ全体）。
// - EffectiveCaptureScope: 現時点で実際に有効な範囲。Window か Desktop の 2 値。
// - EscalationReason: Auto セッションをデスクトップ範囲へ引き上げる理由（監査用）。
pub use cua_driver_contract::{
    CaptureScope as CaptureScopePolicy, EffectiveScope as EffectiveCaptureScope, EscalationReason,
};

// 【補足】1 セッション分のキャプチャ範囲の状態。
// - policy: start_session で宣言したポリシー（セッション中は変更不可）。
// - desktop_unlocked: デスクトップ範囲が有効か。Desktop ポリシーなら最初から true、
//   Auto なら escalate_session() 成功時に true になり、以後 false に戻らない（一方向）。
// - escalation_reason / escalation_detail: 引き上げ理由と補足説明（最大 200 文字）。
// derive の Clone/PartialEq は Java でいう clone()/equals() を自動実装するもの。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCaptureScope {
    pub policy: CaptureScopePolicy,
    pub desktop_unlocked: bool,
    pub escalation_reason: Option<EscalationReason>,
    pub escalation_detail: Option<String>,
}

impl SessionCaptureScope {
    pub fn new(policy: CaptureScopePolicy) -> Self {
        Self {
            policy,
            desktop_unlocked: policy == CaptureScopePolicy::Desktop,
            escalation_reason: None,
            escalation_detail: None,
        }
    }

    // 【補足】宣言ポリシーと引き上げ状態から、今有効な範囲を求める。
    // Auto は引き上げ前は Window、引き上げ後は Desktop として扱う。
    pub fn effective_scope(&self) -> EffectiveCaptureScope {
        match self.policy {
            CaptureScopePolicy::Desktop => EffectiveCaptureScope::Desktop,
            CaptureScopePolicy::Window => EffectiveCaptureScope::Window,
            CaptureScopePolicy::Auto if self.desktop_unlocked => EffectiveCaptureScope::Desktop,
            CaptureScopePolicy::Auto => EffectiveCaptureScope::Window,
        }
    }

    // 【補足】ツール結果の structuredContent に載せる JSON 形式に変換する。
    // 形は output() が返す契約型 SessionStateOutput と同じ。
    pub fn as_json(&self, session: &str) -> Value {
        serde_json::to_value(self.output(session)).expect("session output serializes")
    }

    // 【補足】start_session / get_session_state などの応答に使う契約型へ詰め替える。
    pub fn output(&self, session: &str) -> cua_driver_contract::SessionStateOutput {
        cua_driver_contract::SessionStateOutput {
            session: session.to_owned(),
            capture_scope: self.policy,
            effective_scope: self.effective_scope(),
            desktop_unlocked: self.desktop_unlocked,
            escalation_reason: self.escalation_reason,
            escalation_detail: self.escalation_detail.clone(),
        }
    }
}

// 【補足】プロセス全体で共有するセッション ID → 状態の表。
// OnceLock は「初回アクセス時に一度だけ初期化される static」（Java の遅延初期化シングルトンに相当）、
// Mutex は排他ロック。複数スレッド（tokio のワーカーなど）から同時に触られるため必要。
static SESSION_SCOPES: OnceLock<Mutex<HashMap<String, SessionCaptureScope>>> = OnceLock::new();

fn scopes() -> &'static Mutex<HashMap<String, SessionCaptureScope>> {
    SESSION_SCOPES.get_or_init(|| Mutex::new(HashMap::new()))
}

// 【補足】bind_session() の失敗理由。
// - Ended: そのセッションは既に終了済み（削除印 tombstone がある）。
// - Conflict: 既存セッションと異なるポリシーで再宣言しようとした。ポリシーはセッション終了まで不変。
//   session_tools.rs では "session_policy_conflict" エラーとして利用者へ返される。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BindError {
    Ended,
    Conflict {
        existing: CaptureScopePolicy,
        requested: CaptureScopePolicy,
    },
}

/// Bind a policy to a live session. Omitted policy means "keep the existing
/// policy, or use auto for a new session" so repeated `start_session` calls
/// remain idempotent.
///
/// 実行中のセッションにポリシーを結び付ける。指定を省略したら
/// 既存のポリシーを保ち、新しいセッションなら auto とする。
/// これにより、`start_session` は繰り返し呼び出しても同じ結果になる。
///
/// 【補足】戻り値のタプル `(状態, bool)` の bool は「今回新規作成したか」。
/// 既存セッションなら false、新規なら true。呼び出し元は session_tools.rs の start_session。
/// 終了判定（is_session_ended）をロック取得後に行うのは、escalate_session() と同じく
/// 終了処理との競合で終了済みセッションの状態を作り直さないため。
pub fn bind_session(
    session: &str,
    requested: Option<CaptureScopePolicy>,
) -> Result<(SessionCaptureScope, bool), BindError> {
    let mut registry = scopes().lock().unwrap();
    if crate::session::is_session_ended(session) {
        return Err(BindError::Ended);
    }
    if let Some(existing) = registry.get(session) {
        if let Some(requested) = requested {
            if existing.policy != requested {
                return Err(BindError::Conflict {
                    existing: existing.policy,
                    requested,
                });
            }
        }
        return Ok((existing.clone(), false));
    }
    let state = SessionCaptureScope::new(requested.unwrap_or_default());
    registry.insert(session.to_owned(), state.clone());
    Ok((state, true))
}

// 【補足】状態のコピーを返す（ロックを長く握らないよう clone する）。未登録なら None。
pub fn get_session(session: &str) -> Option<SessionCaptureScope> {
    scopes().lock().unwrap().get(session).cloned()
}

// 【補足】セッション終了時に session.rs から呼ばれ、状態を破棄する。
pub fn clear_session(session: &str) {
    scopes().lock().unwrap().remove(session);
}

// 【補足】ID が指定の接頭辞で始まるセッションをまとめて破棄し、削除件数を返す。
// session.rs の forget_ended_sessions_with_prefix() から、ランタイム世代を破棄するときに
// その世代に属するセッションを一括で片付けるために呼ばれる。
pub fn clear_sessions_with_prefix(prefix: &str) -> usize {
    let mut registry = scopes().lock().unwrap();
    let before = registry.len();
    registry.retain(|session, _| !session.starts_with(prefix));
    before - registry.len()
}

// 【補足】escalate_session() の失敗理由。
// - Ended: 終了済みセッション。 - NotStarted: start_session でポリシーが宣言されていない。
// - WindowStrict: Window ポリシー（ウィンドウ限定で固定）なので引き上げ不可。
// - DesktopAlreadyActive: 既にデスクトップ範囲が有効（Desktop ポリシー、または引き上げ済み）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EscalateError {
    Ended,
    NotStarted,
    WindowStrict,
    DesktopAlreadyActive,
}

// 【補足】Auto セッションをウィンドウ範囲からデスクトップ範囲へ引き上げる（escalate_session ツール用）。
// エージェントがウィンドウ単位の操作手段を使い切っても目的を達成できない場合に呼ぶ想定。
// 引き上げは一方向で、以後そのセッションではウィンドウ範囲のツールが使えなくなる
// （元に戻すにはセッションを終了して新しい ID で始め直す）。
// detail は最大 200 文字に切り詰めて保存する（chars() で文字単位に数えるので
// UTF-8 のマルチバイト文字の途中で切れることはない）。
pub fn escalate_session(
    session: &str,
    reason: EscalationReason,
    detail: Option<&str>,
) -> Result<SessionCaptureScope, EscalateError> {
    let mut registry = scopes().lock().unwrap();
    // This check deliberately happens while holding the scope lock. If an end
    // races with escalation, either this write wins first and end removes it,
    // or the tombstone wins first and this write is rejected. A late action
    // can therefore never resurrect an unlocked session.
    // この検査はスコープのロックを保持したまま行う。終了と権限の
    // 引き上げが競合したとき、先に書き込めば終了処理がその状態を
    // 削除し、先に削除印が付けば書き込みを拒否する。遅れて届いた
    // 操作によって制限解除済みのセッションが復活することはない。
    if crate::session::is_session_ended(session) {
        return Err(EscalateError::Ended);
    }
    let Some(state) = registry.get_mut(session) else {
        return Err(EscalateError::NotStarted);
    };
    if state.desktop_unlocked {
        return Err(EscalateError::DesktopAlreadyActive);
    }
    match state.policy {
        CaptureScopePolicy::Window => return Err(EscalateError::WindowStrict),
        CaptureScopePolicy::Desktop => return Err(EscalateError::DesktopAlreadyActive),
        CaptureScopePolicy::Auto => {}
    }
    state.desktop_unlocked = true;
    state.escalation_reason = Some(reason);
    state.escalation_detail = detail.map(|value| value.chars().take(200).collect());
    Ok(state.clone())
}

// 【補足】ツール呼び出し 1 回が必要とする範囲の分類。
// - Window: 特定ウィンドウを対象にする操作・取得。
// - Desktop: 画面全体を対象にする操作・取得。
// - Unscoped: 範囲と無関係（クリップボードやアプリ起動など）で、どのセッションでも許可。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolScope {
    Window,
    Desktop,
    Unscoped,
}

// 【補足】引数次第でウィンドウ対象にもデスクトップ対象にもなる入力系ツールの一覧。
// tool_scope() で `scope` 引数とウィンドウ指定の有無から実際の範囲を判定する。
fn is_scoped_action(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "click"
            | "double_click"
            | "right_click"
            | "scroll"
            | "drag"
            | "mouse_drag"
            | "parallel_mouse_drag"
            | "move_cursor"
            | "type_text"
            | "type_text_chars"
            | "press_key"
            | "key_down"
            | "key_up"
            | "hotkey"
            | "set_value"
            | "paste"
            | "select_text"
    )
}

// 【補足】ツール名と引数から、その呼び出しが必要とする範囲を判定する。判定順:
// 1. 画面全体の情報を返すツール（get_desktop_state など）→ Desktop
// 2. ウィンドウの状態取得・スクリーンショット・browser_* 系（browser_prepare /
//    browser_download を除く）→ Window
// 3. mouse_button_down/up → 常に Window（デスクトップ範囲の実装がないため）
// 4. 入力系ツール → `scope: "desktop"` かつ pid/window_id/要素指定がないときだけ Desktop、
//    それ以外は Window
// 5. 上記以外 → Unscoped
// 例: click {"scope":"desktop","x":4,"y":5} は Desktop、click {"pid":42,"x":4,"y":5} は Window。
fn tool_scope(tool_name: &str, args: &Value) -> ToolScope {
    if matches!(
        tool_name,
        "get_desktop_state" | "get_screen_size" | "get_cursor_position"
    ) {
        return ToolScope::Desktop;
    }
    if matches!(
        tool_name,
        "get_window_state"
            | "verify_state"
            | "get_accessibility_tree"
            | "get_app_state"
            | "screenshot"
            | "screenshot_compat"
            | "zoom"
            | "page"
    ) || tool_name == "get_browser_state"
        || (tool_name.starts_with("browser_")
            && !matches!(tool_name, "browser_prepare" | "browser_download"))
    {
        return ToolScope::Window;
    }
    if matches!(tool_name, "mouse_button_down" | "mouse_button_up") {
        // These stateful primitives only deliver to a window or to the window
        // retained by a prior button-down; neither implements desktop scope.
        // 状態を持つこれらの操作が入力を送るのは、対象ウィンドウか、直前にボタンを押した
        // とき保持したウィンドウだけである。どちらもデスクトップスコープには対応しない。
        return ToolScope::Window;
    }
    if is_scoped_action(tool_name) {
        let explicit_desktop = args.get("scope").and_then(Value::as_str) == Some("desktop");
        let has_window_target = args.get("pid").is_some()
            || args.get("window_id").is_some()
            || args.get("element_index").is_some()
            || args.get("element_token").is_some();
        if explicit_desktop && !has_window_target {
            ToolScope::Desktop
        } else {
            ToolScope::Window
        }
    } else {
        ToolScope::Unscoped
    }
}

// 【補足】enforce_tool() が拒否したときの情報。code は機械判定用のエラーコード
// （desktop_escalation_required / desktop_scope_disabled / window_scope_disabled）、
// message はエージェントに次の行動を伝える説明文、state は拒否時点のセッション状態。
// tool.rs でツールのエラー結果に変換される。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeViolation {
    pub code: &'static str,
    pub message: String,
    pub state: SessionCaptureScope,
}

impl ScopeViolation {
    pub fn as_json(&self, session: &str) -> Value {
        let mut value = self.state.as_json(session);
        if let Some(object) = value.as_object_mut() {
            object.insert("code".to_owned(), Value::String(self.code.to_owned()));
        }
        value
    }
}

/// Enforce modality only for a session that explicitly opted into the
/// deprecated capture-scope compatibility contract. Lifecycle-only explicit
/// and implicit sessions select modality per call and carry no capture state.
///
/// 非推奨のキャプチャ範囲の互換契約を明示的に選んだセッションにだけ、
/// 入力方式の制約を適用する。ライフサイクルだけを管理する明示的・暗黙の
/// セッションはキャプチャ状態を持たず、呼び出しごとに方式を選ぶ。
///
/// 【補足】tool.rs のツール実行前ゲートから毎回呼ばれる。処理の流れ:
/// 1. セッション管理系ツール自体は常に許可（制約するとセッションを終了できなくなる）。
/// 2. `session` 引数がない・空・"default" なら許可（互換契約を選んでいない）。
/// 3. bind_session() で状態が登録されていなければ許可。
/// 4. 有効範囲（セッション側）と必要範囲（ツール側）の組み合わせで判定する。
///    一致または Unscoped → 許可 / Auto かつ未引き上げで Desktop ツール → 引き上げ要求 /
///    Window 固定で Desktop ツール → 禁止 / Desktop 有効中に Window ツール → 禁止。
///
/// `let Some(x) = ... else { return ...; };` は Rust の let-else 構文で、
/// パターンに合わなければ else 側で早期 return する（Java のガード節に相当）。
pub fn enforce_tool(tool_name: &str, args: &Value) -> Result<(), ScopeViolation> {
    if matches!(
        tool_name,
        "start_session"
            | "end_session"
            | "escalate_session"
            | "get_session"
            | "list_sessions"
            | "get_session_state"
    ) {
        return Ok(());
    }
    let Some(session) = args
        .get("session")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && *value != "default")
    else {
        return Ok(());
    };
    let Some(state) = get_session(session) else {
        return Ok(());
    };
    match (state.effective_scope(), tool_scope(tool_name, args)) {
        (_, ToolScope::Unscoped)
        | (EffectiveCaptureScope::Window, ToolScope::Window)
        | (EffectiveCaptureScope::Desktop, ToolScope::Desktop) => Ok(()),
        (EffectiveCaptureScope::Desktop, ToolScope::Window)
            if state.policy == CaptureScopePolicy::Auto
                && tool_name == "mouse_button_up"
                && ["pid", "window_id", "x", "y", "from_zoom"]
                    .iter()
                    .all(|key| args.get(key).is_none_or(Value::is_null)) =>
        {
            // Releasing a button held before one-way desktop escalation is
            // cleanup when it cannot retarget or reposition the release.
            // Strict desktop sessions have no window phase and therefore do
            // not receive this exception.
            // デスクトップへ一方向にスコープを広げる前に押した
            // ボタンは、解放先や解放位置を変更できない場合に限り、
            // 後始末として放せる。厳格なデスクトップセッションには
            // ウィンドウ限定の段階がないため、この例外は適用しない。
            Ok(())
        }
        (EffectiveCaptureScope::Window, ToolScope::Desktop)
            if state.policy == CaptureScopePolicy::Auto =>
        {
            Err(ScopeViolation {
                code: "desktop_escalation_required",
                message: format!(
                    "desktop-scope tool '{tool_name}' is locked for auto session '{session}'; exhaust the window action ladder, verify each attempt, then call escalate_session"
                ),
                state,
            })
        }
        (EffectiveCaptureScope::Window, ToolScope::Desktop) => Err(ScopeViolation {
            code: "desktop_scope_disabled",
            message: format!(
                "desktop-scope tool '{tool_name}' is disabled for strict window session '{session}'"
            ),
            state,
        }),
        (EffectiveCaptureScope::Desktop, ToolScope::Window) => {
            let message = if state.policy == CaptureScopePolicy::Auto {
                format!(
                    "window-scope tool '{tool_name}' is disabled because escalation to desktop scope is permanent for session '{session}'; to recover, call end_session for session '{session}', then call start_session with a new session id"
                )
            } else {
                format!(
                    "window-scope tool '{tool_name}' is disabled while session '{session}' is in desktop scope"
                )
            };
            Err(ScopeViolation {
                code: "window_scope_disabled",
                message,
                state,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 【補足】SESSION_SCOPES はプロセス全体で共有される static なので、並列実行される
    // テスト同士が状態を汚し合わないよう、テストごとに一意なセッション ID を作る。
    fn fresh(prefix: &str) -> String {
        format!("capture-scope-{prefix}-{}", std::process::id())
    }

    // 【補足】3 種のポリシーが互いに独立して判定されること、Auto は引き上げ前は
    // デスクトップツールを「引き上げ要求」で拒否し、引き上げ後は逆にウィンドウツールを
    // 拒否する（一方向）ことを検証する。
    #[test]
    fn sessions_are_isolated_and_auto_escalates_one_way() {
        let auto = fresh("auto");
        let desktop = fresh("desktop");
        let window = fresh("window");
        bind_session(&auto, Some(CaptureScopePolicy::Auto)).unwrap();
        bind_session(&desktop, Some(CaptureScopePolicy::Desktop)).unwrap();
        bind_session(&window, Some(CaptureScopePolicy::Window)).unwrap();

        assert_eq!(
            enforce_tool("get_desktop_state", &json!({"session": auto}))
                .unwrap_err()
                .code,
            "desktop_escalation_required"
        );
        assert!(enforce_tool("get_desktop_state", &json!({"session": desktop})).is_ok());
        assert_eq!(
            enforce_tool("get_desktop_state", &json!({"session": window}))
                .unwrap_err()
                .code,
            "desktop_scope_disabled"
        );

        escalate_session(&auto, EscalationReason::ForegroundIneffective, None).unwrap();
        assert!(enforce_tool("get_desktop_state", &json!({"session": auto})).is_ok());
        assert_eq!(
            enforce_tool("get_window_state", &json!({"session": auto, "pid": 1}))
                .unwrap_err()
                .code,
            "window_scope_disabled"
        );
        assert_eq!(
            get_session(&desktop).unwrap().effective_scope(),
            EffectiveCaptureScope::Desktop
        );
    }

    // 【補足】引き上げ済み Auto セッションの拒否メッセージが「引き上げは永続的で、
    // 回復には end_session → 新 ID で start_session が必要」とエージェントに伝えること、
    // および JSON 出力の形（理由・詳細・code を含む）を固定する。
    #[test]
    fn escalated_auto_session_reports_permanent_scope_and_recovery() {
        let session = fresh("auto-recovery");
        bind_session(&session, Some(CaptureScopePolicy::Auto)).unwrap();
        escalate_session(
            &session,
            EscalationReason::ForegroundIneffective,
            Some("window ladder exhausted"),
        )
        .unwrap();

        let violation = enforce_tool("get_window_state", &json!({"session": session})).unwrap_err();
        assert_eq!(violation.code, "window_scope_disabled");
        assert_eq!(
            violation.message,
            format!(
                "window-scope tool 'get_window_state' is disabled because escalation to desktop scope is permanent for session '{session}'; to recover, call end_session for session '{session}', then call start_session with a new session id"
            )
        );
        assert_eq!(
            violation.as_json(&session),
            json!({
                "session": session,
                "capture_scope": "auto",
                "effective_scope": "desktop",
                "desktop_unlocked": true,
                "escalation_reason": "foreground_ineffective",
                "escalation_detail": "window ladder exhausted",
                "code": "window_scope_disabled"
            })
        );
    }

    // 【補足】稼働中のセッションを別ポリシーで再宣言すると Conflict になる（ポリシー不変の保証）。
    #[test]
    fn conflicting_live_rebind_is_rejected() {
        let session = fresh("conflict");
        bind_session(&session, Some(CaptureScopePolicy::Window)).unwrap();
        assert_eq!(
            bind_session(&session, Some(CaptureScopePolicy::Desktop)),
            Err(BindError::Conflict {
                existing: CaptureScopePolicy::Window,
                requested: CaptureScopePolicy::Desktop,
            })
        );
    }

    // 【補足】通信層の予約フィールド `_session_id` だけではポリシー状態が作られず、
    // 判定にも使われないこと（モジュール冒頭の説明どおり）を検証する。
    #[test]
    fn transport_mirror_does_not_create_policy() {
        let session = fresh("mirror");
        assert!(enforce_tool("get_desktop_state", &json!({"_session_id": session})).is_ok());
        assert!(get_session(&session).is_none());
    }

    // 【補足】引き上げ理由の詳細文が 200 文字に切り詰められる（応答肥大化の防止）。
    #[test]
    fn escalation_detail_is_bounded() {
        let session = fresh("detail");
        bind_session(&session, Some(CaptureScopePolicy::Auto)).unwrap();
        let state =
            escalate_session(&session, EscalationReason::Other, Some(&"x".repeat(500))).unwrap();
        assert_eq!(state.escalation_detail.unwrap().chars().count(), 200);
    }

    // 【補足】Window/Desktop 固定ポリシーの制約が、状態取得系（perception）にも
    // 操作系（click など）にも同じように効くことを検証する。
    #[test]
    fn strict_modes_apply_symmetrically_to_perception_and_actions() {
        let window = fresh("strict-window-actions");
        let desktop = fresh("strict-desktop-actions");
        bind_session(&window, Some(CaptureScopePolicy::Window)).unwrap();
        bind_session(&desktop, Some(CaptureScopePolicy::Desktop)).unwrap();

        assert_eq!(
            enforce_tool(
                "click",
                &json!({"session": window, "scope": "desktop", "x": 4, "y": 5})
            )
            .unwrap_err()
            .code,
            "desktop_scope_disabled"
        );
        assert_eq!(
            enforce_tool("get_cursor_position", &json!({"session": window}))
                .unwrap_err()
                .code,
            "desktop_scope_disabled"
        );
        assert!(enforce_tool("get_screen_size", &json!({"session": desktop})).is_ok());
        assert_eq!(
            enforce_tool(
                "click",
                &json!({"session": desktop, "pid": 42, "x": 4, "y": 5})
            )
            .unwrap_err()
            .code,
            "window_scope_disabled"
        );
    }

    // 【補足】mouse_button_down/up は常に Window 扱いで、`scope: "desktop"` を付けても
    // Desktop 固定セッションでは使えないことを検証する。
    #[test]
    fn mouse_button_actions_respect_strict_scope() {
        let window = fresh("strict-window-mouse-buttons");
        let desktop = fresh("strict-desktop-mouse-buttons");
        bind_session(&window, Some(CaptureScopePolicy::Window)).unwrap();
        bind_session(&desktop, Some(CaptureScopePolicy::Desktop)).unwrap();

        for tool_name in ["mouse_button_down", "mouse_button_up"] {
            assert!(enforce_tool(
                tool_name,
                &json!({"session": window, "pid": 42, "window_id": 7, "x": 4, "y": 5})
            )
            .is_ok());
            assert_eq!(
                enforce_tool(
                    tool_name,
                    &json!({"session": desktop, "pid": 42, "window_id": 7, "x": 4, "y": 5})
                )
                .unwrap_err()
                .code,
                "window_scope_disabled"
            );
        }
        assert_eq!(
            enforce_tool(
                "mouse_button_up",
                &json!({"session": desktop, "scope": "desktop"})
            )
            .unwrap_err()
            .code,
            "window_scope_disabled"
        );
    }

    // 【補足】引き上げ前に押したマウスボタンを、引き上げ後でも「位置・対象を指定しない
    // mouse_button_up」なら放せる例外を検証する。押しっぱなしで取り残されるのを防ぐため。
    // 位置や対象を指定した場合（値が null でないもの）は従来どおり拒否される。
    #[test]
    fn auto_escalation_preserves_mouse_button_cleanup() {
        let session = fresh("auto-mouse-button-cleanup");
        bind_session(&session, Some(CaptureScopePolicy::Auto)).unwrap();
        let window_args = json!({"session": session, "pid": 42, "window_id": 7, "x": 4, "y": 5});

        assert!(enforce_tool("mouse_button_down", &window_args).is_ok());
        escalate_session(&session, EscalationReason::ForegroundIneffective, None).unwrap();
        assert_eq!(
            enforce_tool("mouse_button_down", &window_args)
                .unwrap_err()
                .code,
            "window_scope_disabled"
        );
        assert_eq!(
            enforce_tool("mouse_button_up", &window_args)
                .unwrap_err()
                .code,
            "window_scope_disabled"
        );
        for positioned_args in [
            json!({"session": session, "x": 8, "y": 9}),
            json!({"session": session, "scope": "desktop", "x": 8, "y": 9}),
        ] {
            assert_eq!(
                enforce_tool("mouse_button_up", &positioned_args)
                    .unwrap_err()
                    .code,
                "window_scope_disabled"
            );
        }
        assert!(enforce_tool("mouse_button_up", &json!({"session": session})).is_ok());
        assert!(enforce_tool(
            "mouse_button_up",
            &json!({
                "session": session,
                "pid": null,
                "window_id": null,
                "x": null,
                "y": null,
                "from_zoom": null
            })
        )
        .is_ok());
    }

    // 【補足】セッション終了と引き上げを別スレッドで同時に走らせ（Barrier で開始を揃える）、
    // どちらが先に勝っても終了後に状態が復活しないことを検証する。
    // 最後に revive_session() で再開すると、まっさらな状態で別ポリシーを宣言できることも確認する。
    #[test]
    fn end_racing_escalation_never_resurrects_legacy_scope_state() {
        use std::sync::{Arc, Barrier};

        let session = fresh("end-escalate-race");
        bind_session(&session, Some(CaptureScopePolicy::Auto)).unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let escalation_session = session.clone();
        let escalation_barrier = barrier.clone();
        let escalation = std::thread::spawn(move || {
            escalation_barrier.wait();
            escalate_session(
                &escalation_session,
                EscalationReason::ForegroundIneffective,
                None,
            )
        });
        let end_session = session.clone();
        let end_barrier = barrier.clone();
        let end = std::thread::spawn(move || {
            end_barrier.wait();
            crate::session::fire_session_end(&end_session)
        });
        barrier.wait();
        let _ = escalation.join().unwrap();
        assert!(end.join().unwrap());

        assert!(crate::session::is_session_ended(&session));
        assert!(get_session(&session).is_none());
        assert!(
            enforce_tool("get_window_state", &json!({"session": session})).is_ok(),
            "the compatibility helper must not recreate cleared capture state; the canonical lifecycle gate rejects the ended session"
        );

        assert!(crate::session::revive_session(&session));
        let (fresh_state, created) =
            bind_session(&session, Some(CaptureScopePolicy::Window)).unwrap();
        assert!(created);
        assert_eq!(fresh_state.policy, CaptureScopePolicy::Window);
        assert!(!fresh_state.desktop_unlocked);
    }
}
