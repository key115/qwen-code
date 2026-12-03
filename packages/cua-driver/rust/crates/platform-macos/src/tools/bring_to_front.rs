//! macOS `bring_to_front`.
//!
//! This is the explicit persistent-foreground escape hatch for focus-proxy
//! applications.  A successful native request is only a request receipt: when
//! an exact `window_id` is supplied, the tool independently verifies the
//! process, semantic key window, and WindowServer layer-0 order before it says
//! `activated: true`.
//!
//! macOS の `bring_to_front` ツール。
//!
//! フォーカスを代理するアプリを、明示的に最前面にしたままにするための手段。
//! ネイティブの要求が成功しても、それだけで分かるのは要求が受理されたことだけ。
//! 特定の `window_id` を指定した場合、プロセスの状態、意味上のキーウィンドウ、
//! WindowServer のレイヤー 0 の順序を独立して確認してから `activated: true` を報告する。

// 【補足】このファイルの役割:
// - MCP ツール `bring_to_front`（指定アプリ/ウィンドウを前面に出し、そのままにする）の macOS 実装。
//   cua-driver の多くの操作は「前面を奪わずに」バックグラウンドで行うが、フォーカスを持っていないと
//   入力を受け付けないアプリ（focus-proxy）向けに、明示的に前面化する逃げ道として用意されている。
// - 登録: tools/mod.rs のツール一覧に BringToFrontTool として登録される。
//   raise_exact_ax_window() は tools/drag.rs からも使われる。
// - 重要な設計: OS に「前面にして」と頼んで受理されても、本当に前面になったとは限らない。
//   そのため window_id 指定時は、次の 3 条件を最大 900ms ポーリングして独立に確認する。
//   (1) 対象プロセスが最前面、(2) 対象ウィンドウがフォーカス（キーウィンドウ）、
//   (3) WindowServer のレイヤー 0（通常ウィンドウ）で一番手前。
//   3 つそろえば activated、一部だけなら partial（エラー扱い）、何もなければ failed。

use std::time::{Duration, Instant};

use async_trait::async_trait;
use core_foundation::base::{CFRelease, CFTypeRef};
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
use serde_json::{json, Value};

use crate::ax::bindings::{
    ax_get_window_id, copy_ax_windows, perform_action, set_bool_attr_true,
    AXUIElementCreateApplication, AXUIElementSetMessagingTimeout,
};

pub struct BringToFrontTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

// 【補足】確認待ちの上限 900ms、ポーリング間隔 20ms、条件が 100ms 続けて成立したら成功とみなす
// （一瞬だけ前面になってすぐ別アプリに戻る、といった揺れを成功と誤認しないため）。
const VERIFY_TIMEOUT: Duration = Duration::from_millis(900);
const VERIFY_POLL: Duration = Duration::from_millis(20);
const VERIFY_STABLE: Duration = Duration::from_millis(100);

// 【補足】LLM に提示するツール定義（名前・説明文・入力スキーマ）。説明文は LLM 向けの英語プロンプトなので変更しない。
// 要旨: 「アプリを持続的に前面化する。ほとんどの入力には不要で、前面であり続ける必要がある
// focus-proxy の画面にだけ使う。window_id 指定時の成功は、そのウィンドウがフォーカスかつ
// レイヤー 0 の先頭と独立に確認されたことを意味する。要求の受理だけなら partial。前面を奪う。」
fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "bring_to_front".into(),
        description: "Persistently activate an app and leave it in the foreground. Most input \
             does not need this; use it only for a focus-proxy surface that must remain \
             foreground across interactions. With window_id, success means the exact ordinary \
             macOS window was independently verified as the focused window and first in \
             WindowServer layer-0 order. Request acceptance alone is reported as a partial \
             result, never as activation. This DOES steal foreground."
            .into(),
        input_schema: json!({
            "type": "object",
            "required": ["pid"],
            "properties": {
                "pid": { "type": "integer" },
                "window_id": { "type": "integer" }
            },
            "additionalProperties": false,
        }),
        read_only: false,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

// 【補足】前面化の結果を観測したスナップショット。
// - workspace_frontmost_pid: NSWorkspace が報告する最前面アプリの PID（反映が遅れることがある）。
// - front_process_matches_target: SkyLight（macOS の非公開 API）で見た前面プロセスが対象と一致するか。
//   API が使えないときは None。
// - focused_window_id: 対象プロセスでフォーカスされているウィンドウ（AX で取得）。
// - frontmost_ordinary_window_id: 表示中ウィンドウのうち最も手前（z_index 最大）のもの。
// - target_visible_ordinary: 対象ウィンドウが表示中のレイヤー 0 ウィンドウか。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ExactWindowObservation {
    workspace_frontmost_pid: Option<i32>,
    front_process_matches_target: Option<bool>,
    focused_window_id: Option<u32>,
    frontmost_ordinary_window_id: Option<u32>,
    target_visible_ordinary: bool,
}

impl ExactWindowObservation {
    // 【補足】前面 PID の判定は SkyLight の結果を優先し、SkyLight が使えない（None）ときだけ
    // NSWorkspace の値に頼る。SkyLight が「違う」と言えば、NSWorkspace が古い値を返していても None。
    fn frontmost_pid(self, pid: i32) -> Option<i32> {
        match self.front_process_matches_target {
            Some(true) => Some(pid),
            Some(false) => None,
            None => self.workspace_frontmost_pid,
        }
    }

    fn process_activated(self, pid: i32) -> bool {
        self.frontmost_pid(pid) == Some(pid)
    }

    fn exact_window_focused(self, window_id: u32) -> bool {
        self.focused_window_id == Some(window_id)
    }

    fn exact_window_frontmost_ordinary(self, window_id: u32) -> bool {
        self.target_visible_ordinary && self.frontmost_ordinary_window_id == Some(window_id)
    }

    // 【補足】成功（activated）と言える条件: 3 条件すべてが成立していること。
    fn exact_postcondition(self, pid: i32, window_id: u32) -> bool {
        self.process_activated(pid)
            && self.exact_window_focused(window_id)
            && self.exact_window_frontmost_ordinary(window_id)
    }
}

// 【補足】window_id 指定時の結果分類。Activated=完全成功、Partial=一部の効果のみ、Failed=何も起きなかった。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExactOutcome {
    Activated,
    Partial,
    Failed,
}

// 【補足】観測結果から ExactOutcome を決める純粋関数（テストしやすいよう分離）。
// 3 条件すべて → Activated、要求の受理かいずれか 1 条件でも成立 → Partial、それ以外 → Failed。
fn classify_exact_outcome(
    request_accepted: bool,
    pid: i32,
    window_id: u32,
    observation: ExactWindowObservation,
) -> ExactOutcome {
    if observation.exact_postcondition(pid, window_id) {
        ExactOutcome::Activated
    } else if request_accepted
        || observation.process_activated(pid)
        || observation.exact_window_focused(window_id)
        || observation.exact_window_frontmost_ordinary(window_id)
    {
        ExactOutcome::Partial
    } else {
        ExactOutcome::Failed
    }
}

// 【補足】現在の OS 状態を各 API から読み取り、ExactWindowObservation を作る。
fn observe_exact_window(pid: i32, window_id: u32) -> ExactWindowObservation {
    let windows = crate::windows::visible_windows();
    let target_visible_ordinary = windows
        .iter()
        .any(|window| window.pid == pid && window.window_id == window_id && window.layer == 0);
    let frontmost_ordinary_window_id = windows
        .iter()
        .max_by_key(|window| window.z_index)
        .map(|window| window.window_id);
    ExactWindowObservation {
        workspace_frontmost_pid: crate::apps::frontmost_pid(),
        front_process_matches_target: crate::input::skylight::front_process_matches(pid, window_id),
        focused_window_id: crate::ax::bindings::focused_window_id_of_pid(pid),
        frontmost_ordinary_window_id,
        target_visible_ordinary,
    }
}

// 【補足】3 条件が VERIFY_STABLE（100ms）続けて成立するまでポーリングする。
// 期限（900ms）を過ぎたら、その時点の観測をそのまま返す（判定は呼び出し側の classify に任せる）。
// 同期的に sleep するので、呼び出し中はこのスレッドをブロックする。
fn wait_for_exact_window(pid: i32, window_id: u32) -> ExactWindowObservation {
    let deadline = Instant::now() + VERIFY_TIMEOUT;
    let mut stable_since = None;
    let mut observation;
    loop {
        let now = Instant::now();
        observation = observe_exact_window(pid, window_id);
        if observation.exact_postcondition(pid, window_id) {
            let since = stable_since.get_or_insert(now);
            if now.duration_since(*since) >= VERIFY_STABLE {
                return observation;
            }
        } else {
            stable_since = None;
        }
        if now >= deadline {
            return observation;
        }
        std::thread::sleep(VERIFY_POLL);
    }
}

/// Best-effort completion of the one exact-window request. This addresses only
/// the requested AX window; it never orders every window owned by the process.
///
/// 指定された1つのウィンドウを対象に、要求を可能な範囲で完了させる。対象にするのは
/// この AX ウィンドウだけで、プロセスが所有するすべてのウィンドウを並べ替えることはない。
pub(super) fn raise_exact_ax_window(pid: i32, window_id: u32) -> bool {
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return false;
        }
        let _ = AXUIElementSetMessagingTimeout(app, 0.1);
        let mut target = None;
        for window in copy_ax_windows(app) {
            let _ = AXUIElementSetMessagingTimeout(window, 0.1);
            if target.is_none() && ax_get_window_id(window) == Some(window_id) {
                target = Some(window);
            } else {
                CFRelease(window as CFTypeRef);
            }
        }
        CFRelease(app as CFTypeRef);
        let Some(target) = target else {
            return false;
        };
        // 【補足】AXRaise（手前に出す）、AXMain（メインウィンドウにする）、AXFocused（フォーカスする）を
        // 順に要求し、どれか 1 つでも受理されれば true。戻り値 0 は AX API の成功（kAXErrorSuccess）。
        let raised = perform_action(target, "AXRaise") == 0;
        let main = set_bool_attr_true(target, "AXMain") == 0;
        let focused = set_bool_attr_true(target, "AXFocused") == 0;
        CFRelease(target as CFTypeRef);
        raised || main || focused
    }
}

// 【補足】window_id 指定時のツール結果を組み立てる。LLM が判断に使えるよう、structured には
// status/code に加え、要求の受理（request_accepted）・プロセス前面化（process_activated）・
// ウィンドウ単位の効果（exact_window_effect）・生の観測値（observed）を分けて入れる。
// activated 以外はすべて ToolResult::error（失敗扱い）にする点が重要。
fn exact_result(
    pid: i32,
    window_id: u32,
    path: &'static str,
    request_accepted: bool,
    observation: ExactWindowObservation,
) -> ToolResult {
    let outcome = classify_exact_outcome(request_accepted, pid, window_id, observation);
    let activated = outcome == ExactOutcome::Activated;
    let process_activated = observation.process_activated(pid);
    let frontmost_pid = observation.frontmost_pid(pid);
    let exact_window_focused = observation.exact_window_focused(window_id);
    let exact_window_frontmost_ordinary = observation.exact_window_frontmost_ordinary(window_id);
    let status = match outcome {
        ExactOutcome::Activated => "activated",
        ExactOutcome::Partial => "partial",
        ExactOutcome::Failed => "failed",
    };
    let structured = json!({
        "status": status,
        "code": if activated { "bring_to_front_exact_window_verified" } else { "bring_to_front_exact_window_unverified" },
        "pid": pid,
        "window_id": window_id,
        "activated": activated,
        "path": path,
        "request_accepted": request_accepted,
        "process_activated": process_activated,
        "exact_window_effect": {
            "verified": activated,
            "focused": exact_window_focused,
            "frontmost_ordinary": exact_window_frontmost_ordinary,
            "target_visible_ordinary": observation.target_visible_ordinary,
        },
        "observed": {
            "frontmost_pid": frontmost_pid,
            "workspace_frontmost_pid": observation.workspace_frontmost_pid,
            "front_process_matches_target": observation.front_process_matches_target,
            "focused_window_id": observation.focused_window_id,
            "frontmost_ordinary_window_id": observation.frontmost_ordinary_window_id,
        }
    });
    if activated {
        ToolResult::text(format!(
            "Brought exact window {window_id} for pid {pid} to the foreground."
        ))
        .with_structured(structured)
    } else {
        ToolResult::error(format!(
            "bring_to_front: exact window {window_id} for pid {pid} was not verified \
             as frontmost and focused (request_accepted={request_accepted}, \
             process_activated={process_activated}, focused={exact_window_focused}, \
             frontmost_ordinary={exact_window_frontmost_ordinary})."
        ))
        .with_structured(structured)
    }
}

#[async_trait]
impl Tool for BringToFrontTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】ツール本体。流れ:
    // 1. pid / window_id を検証（範囲外ならエラー）。
    // 2. pid のアプリが動いているか NSRunningApplication で確認。
    // 3. window_id 指定あり: ウィンドウの存在・所有 PID の一致・レイヤー 0 であることを確認し、
    //    SkyLight・Cocoa・AX の 3 系統で前面化を要求 → wait_for_exact_window で検証 → exact_result。
    //    path には「どの系統の要求が受理されたか」を記録する（診断用）。
    // 4. window_id 指定なし: Cocoa でアプリを前面化し、最前面 PID が対象になるまでポーリングする。
    async fn invoke(&self, args: Value) -> ToolResult {
        let pid = match args.get("pid").and_then(Value::as_i64) {
            Some(p) => match libc::pid_t::try_from(p) {
                Ok(pid) => pid,
                Err(_) => {
                    return ToolResult::error(format!(
                        "bring_to_front: `pid` {p} is out of range for a process identifier."
                    ))
                    .with_structured(json!({
                        "code": "bring_to_front_pid_out_of_range",
                        "pid": p,
                    }));
                }
            },
            None => return ToolResult::error("Missing required integer field: pid"),
        };
        let window_id = match args.get("window_id") {
            Some(value) => match value.as_i64().and_then(|value| u32::try_from(value).ok()) {
                Some(window_id) if window_id != 0 => Some(window_id),
                _ => {
                    return ToolResult::error("bring_to_front: window_id is out of range")
                        .with_structured(json!({
                            "code": "bring_to_front_window_id_out_of_range",
                            "pid": pid,
                            "window_id": value,
                            "activated": false,
                            "request_accepted": false,
                        }));
                }
            },
            None => None,
        };

        let Some(app) =
            (unsafe { NSRunningApplication::runningApplicationWithProcessIdentifier(pid) })
        else {
            return ToolResult::error(format!(
                "bring_to_front: no running application for pid {pid} (process not found or exited)."
            ))
            .with_structured(json!({
                "code": "bring_to_front_pid_not_found",
                "pid": pid,
                "activated": false,
                "request_accepted": false,
            }));
        };

        if let Some(window_id) = window_id {
            let Some(window) = crate::windows::window_info_by_id(window_id) else {
                return ToolResult::error(format!(
                    "bring_to_front: window_id {window_id} is stale or unknown."
                ))
                .with_structured(json!({
                    "code": "bring_to_front_window_not_found",
                    "pid": pid,
                    "window_id": window_id,
                    "activated": false,
                    "request_accepted": false,
                }));
            };
            if window.pid != pid {
                return ToolResult::error(format!(
                    "bring_to_front: window_id {window_id} is owned by pid {}, not pid {pid}.",
                    window.pid
                ))
                .with_structured(json!({
                    "code": "bring_to_front_window_pid_mismatch",
                    "pid": pid,
                    "window_id": window_id,
                    "owner_pid": window.pid,
                    "activated": false,
                    "request_accepted": false,
                }));
            }
            if window.layer != 0 {
                return ToolResult::error(format!(
                    "bring_to_front: window_id {window_id} is layer {}, not an ordinary layer-0 window.",
                    window.layer
                ))
                .with_structured(json!({
                    "code": "bring_to_front_window_not_ordinary",
                    "pid": pid,
                    "window_id": window_id,
                    "layer": window.layer,
                    "activated": false,
                    "request_accepted": false,
                }));
            }

            // The persistent kCPSNoWindows request owns process activation
            // without broadly ordering every application window. The separate
            // kCPSUserGenerated sequence then makes only the requested window
            // native-key. Pair both with public Cocoa activation and re-assert
            // only the exact AX window below; the three independent
            // postconditions remain authoritative over every request receipt.
            // kCPSNoWindows の持続的な要求でプロセスをアクティブにし、アプリの全ウィンドウの
            // 並び順は変えない。別の kCPSUserGenerated の手順で指定ウィンドウだけを
            // ネイティブのキーウィンドウにする。両方を Cocoa の公開アクティブ化 API と
            // 組み合わせ、以下では指定された AX ウィンドウだけに状態を再設定する。
            // 最終判定には要求の受理通知より、独立した3つの事後条件を優先する。
            let skylight_process_accepted =
                crate::input::skylight::set_front_process_persistently(pid, window_id);
            let skylight_exact_accepted =
                crate::input::skylight::make_exact_window_key(pid, window_id);
            let cocoa_accepted = unsafe {
                app.activateWithOptions(
                    NSApplicationActivationOptions::NSApplicationActivateAllWindows,
                )
            };
            let ax_window_requested = raise_exact_ax_window(pid, window_id);
            let path = match (
                skylight_process_accepted,
                skylight_exact_accepted,
                cocoa_accepted,
                ax_window_requested,
            ) {
                (true, true, true, true) => "skylight_process_exact_cocoa_ax",
                (true, true, _, _) => "skylight_process_exact",
                (true, false, _, true) => "skylight_process_ax",
                (true, false, _, false) => "skylight_process",
                (false, true, true, true) => "skylight_exact_cocoa_ax",
                (false, true, _, _) => "skylight_exact",
                (false, false, true, true) => "cocoa_ax",
                (false, false, true, false) => "cocoa",
                (false, false, false, true) => "ax",
                (false, false, false, false) => "none",
            };
            let request_accepted = skylight_process_accepted
                || skylight_exact_accepted
                || cocoa_accepted
                || ax_window_requested;
            return exact_result(
                pid,
                window_id,
                path,
                request_accepted,
                wait_for_exact_window(pid, window_id),
            );
        }

        let request_accepted = unsafe {
            app.activateWithOptions(NSApplicationActivationOptions::NSApplicationActivateAllWindows)
        };
        let deadline = Instant::now() + VERIFY_TIMEOUT;
        let activated = loop {
            if crate::apps::frontmost_pid() == Some(pid) {
                break true;
            }
            if Instant::now() >= deadline {
                break false;
            }
            std::thread::sleep(VERIFY_POLL);
        };
        let structured = json!({
            "status": if activated { "activated" } else if request_accepted { "partial" } else { "failed" },
            "code": if activated { "bring_to_front_process_verified" } else { "bring_to_front_process_unverified" },
            "pid": pid,
            "window_id": Value::Null,
            "activated": activated,
            "path": "cocoa",
            "request_accepted": request_accepted,
            "process_activated": activated,
        });
        if activated {
            ToolResult::text(format!("Brought pid {pid} to the foreground."))
                .with_structured(structured)
        } else {
            ToolResult::error(format!(
                "bring_to_front: pid {pid} did not become frontmost (request_accepted={request_accepted})."
            ))
            .with_structured(structured)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用に ExactWindowObservation を引数順で作る補助関数。
    fn observation(
        workspace_frontmost_pid: Option<i32>,
        front_process_matches_target: Option<bool>,
        focused_window_id: Option<u32>,
        frontmost_ordinary_window_id: Option<u32>,
        target_visible_ordinary: bool,
    ) -> ExactWindowObservation {
        ExactWindowObservation {
            workspace_frontmost_pid,
            front_process_matches_target,
            focused_window_id,
            frontmost_ordinary_window_id,
            target_visible_ordinary,
        }
    }

    // 【補足】3 条件すべてがそろったときだけ Activated で、どれか 1 つでも欠ければ Partial になることを検証する。
    // 1 つ目は NSWorkspace が別 PID（9）を返していても SkyLight の一致が優先されるケース。
    #[test]
    fn exact_success_requires_process_focus_and_layer_zero_order() {
        assert_eq!(
            classify_exact_outcome(
                true,
                42,
                7,
                observation(Some(9), Some(true), Some(7), Some(7), true),
            ),
            ExactOutcome::Activated
        );
        for incomplete in [
            observation(Some(42), Some(false), Some(7), Some(7), true),
            observation(Some(42), Some(true), Some(8), Some(7), true),
            observation(Some(42), Some(true), Some(7), Some(8), true),
            observation(Some(42), Some(true), Some(7), Some(7), false),
        ] {
            assert_eq!(
                classify_exact_outcome(true, 42, 7, incomplete),
                ExactOutcome::Partial
            );
        }
    }

    // 【補足】SkyLight が使えない（None）ときだけ NSWorkspace の最前面 PID で判定することを検証する。
    #[test]
    fn process_oracle_falls_back_to_workspace_only_when_skylight_is_unavailable() {
        assert_eq!(
            classify_exact_outcome(
                true,
                42,
                7,
                observation(Some(42), None, Some(7), Some(7), true),
            ),
            ExactOutcome::Activated
        );
        assert_eq!(
            classify_exact_outcome(
                true,
                42,
                7,
                observation(Some(9), None, Some(7), Some(7), true),
            ),
            ExactOutcome::Partial
        );
    }

    // 【補足】要求の受理だけ、あるいは重なり順だけ成立していても Activated にはならず Partial であることを検証する。
    #[test]
    fn request_acceptance_or_z_order_alone_is_only_partial() {
        assert_eq!(
            classify_exact_outcome(
                true,
                42,
                7,
                observation(Some(42), Some(true), Some(8), Some(7), true),
            ),
            ExactOutcome::Partial
        );
        assert_eq!(
            classify_exact_outcome(
                false,
                42,
                7,
                observation(None, Some(false), None, Some(7), true),
            ),
            ExactOutcome::Partial
        );
    }

    // 【補足】要求が受理されず効果も観測されなければ Failed になることを検証する。
    #[test]
    fn no_request_and_no_observed_effect_is_failed() {
        assert_eq!(
            classify_exact_outcome(
                false,
                42,
                7,
                observation(Some(9), Some(false), Some(8), Some(8), true),
            ),
            ExactOutcome::Failed
        );
    }

    // 【補足】Partial の結果 JSON で、要求受理・プロセス前面化・ウィンドウ単位の効果が混同されず
    // 個別に正しく出力され、エラー扱い（is_error=true）になることを検証する。
    #[test]
    fn partial_result_keeps_request_process_and_exact_effect_distinct() {
        let result = exact_result(
            42,
            7,
            "skylight_ax",
            true,
            observation(Some(9), Some(true), Some(8), Some(7), true),
        );
        assert_eq!(result.is_error, Some(true));
        let structured = result.structured_content.expect("structured result");
        assert_eq!(structured["status"], "partial");
        assert_eq!(structured["activated"], false);
        assert_eq!(structured["request_accepted"], true);
        assert_eq!(structured["process_activated"], true);
        assert_eq!(structured["observed"]["frontmost_pid"], 42);
        assert_eq!(structured["observed"]["workspace_frontmost_pid"], 9);
        assert_eq!(structured["observed"]["front_process_matches_target"], true);
        assert_eq!(structured["exact_window_effect"]["focused"], false);
        assert_eq!(
            structured["exact_window_effect"]["frontmost_ordinary"],
            true
        );
        assert_eq!(structured["exact_window_effect"]["verified"], false);
    }

    // 【補足】SkyLight が「対象は前面でない」と確定している場合、NSWorkspace の古い値（42）を
    // frontmost_pid として報告しないこと（null になる）を検証する。SkyLight 不在時は NSWorkspace の値を使う。
    #[test]
    fn structured_frontmost_pid_never_echoes_stale_workspace_state_as_authoritative() {
        let definite_negative = exact_result(
            42,
            7,
            "skylight_ax",
            true,
            observation(Some(42), Some(false), Some(7), Some(7), true),
        )
        .structured_content
        .expect("structured negative result");
        assert_eq!(definite_negative["process_activated"], false);
        assert_eq!(definite_negative["observed"]["frontmost_pid"], Value::Null);
        assert_eq!(definite_negative["observed"]["workspace_frontmost_pid"], 42);

        let fallback = exact_result(
            42,
            7,
            "cocoa_ax",
            true,
            observation(Some(42), None, Some(7), Some(7), true),
        )
        .structured_content
        .expect("structured fallback result");
        assert_eq!(fallback["process_activated"], true);
        assert_eq!(fallback["observed"]["frontmost_pid"], 42);
        assert_eq!(fallback["observed"]["workspace_frontmost_pid"], 42);
    }

    // 【補足】完全に検証できた場合だけがエラーでない結果（is_error=None）になることを検証する。
    #[test]
    fn verified_result_is_the_only_non_error_exact_mapping() {
        let result = exact_result(
            42,
            7,
            "skylight_ax",
            true,
            observation(Some(9), Some(true), Some(7), Some(7), true),
        );
        assert_eq!(result.is_error, None);
        let structured = result.structured_content.expect("structured result");
        assert_eq!(structured["status"], "activated");
        assert_eq!(structured["activated"], true);
        assert_eq!(structured["exact_window_effect"]["verified"], true);
    }
}
