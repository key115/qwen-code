use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;

// 【補足】このファイルの役割: MCP ツール `list_windows` の実装（macOS 版）。
// WindowServer（macOS の画面合成サーバー）が把握しているトップレベルウィンドウを列挙し、
// window_id・pid・タイトル・座標・重なり順（z_index）・Space（仮想デスクトップ）情報を JSON で返す。
// AI エージェントはまずこのツールで window_id を見つけ、次に get_window_state（get_window_state.rs）で
// そのウィンドウの AX（Accessibility）ツリーを取得する、という流れで使う。
// 登録: tools/mod.rs で `ListWindowsTool` が ToolRegistry に登録される。
// `window_record_json` は launch_app.rs からも再利用される（起動結果にウィンドウ一覧を載せるため）。

// 【補足】状態を持たないユニット構造体（フィールドなし）。Java でいう「フィールドのないクラス」に相当し、
// `Tool` トレイト（Java のインターフェースに近い）を実装するためだけに存在する。
pub struct ListWindowsTool;

// 【補足】ツール定義（名前・説明・入力 JSON Schema）を初回アクセス時に 1 度だけ生成してキャッシュする。
// `OnceLock` は Java の「スレッドセーフな遅延初期化シングルトン」に相当する。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

// 【補足】`app_context=true` のとき、「今このアプリでユーザーが操作対象にしている画面」の
// ウィンドウを 1 つに特定する。確信が持てなければ None を返し、推測で選ばない。手順:
// 1. AX の AXFocusedWindow / AXMainWindow（ax/bindings.rs の app_window_id_of_pid_with_readiness）から特定を試す。
// 2. 見つからなければ apps/mod.rs の with_app_observation でアプリを再オープン（ウィンドウを作らせる）して再試行。
// 3. それでもだめなら、CG のウィンドウ一覧で その pid の layer 0 ウィンドウが「ちょうど 1 つ」の場合だけ、
//    そのウィンドウの AX 要素を取り、付属シート（保存ダイアログ等）があればそちらを優先して返す。
// readiness_deadline は「アプリの AX が応答可能になるまで待ってよい期限」（呼び出し元ツール全体のタイムアウト由来）。
fn resolve_app_window(
    pid: i32,
    readiness_deadline: Option<std::time::Instant>,
) -> Option<crate::windows::WindowInfo> {
    if let Some(window) =
        crate::ax::bindings::app_window_id_of_pid_with_readiness(pid, readiness_deadline)
            .and_then(crate::windows::window_info_by_id)
    {
        return Some(window);
    }

    if let Some(window) = crate::apps::with_app_observation(pid, readiness_deadline, || {
        crate::ax::bindings::app_window_id_of_pid_with_readiness(pid, readiness_deadline)
            .and_then(crate::windows::window_info_by_id)
    }) {
        return Some(window);
    }

    let mut candidates = crate::windows::all_windows()
        .into_iter()
        .filter(|window| window.pid == pid && window.layer == 0);
    let candidate = candidates.next()?;
    if candidates.next().is_some() {
        return None;
    }
    // 【補足】`unsafe` ブロックは macOS の C API（CoreFoundation / AX）を直接呼ぶため。
    // `copy_remote_window_for_id` が返す参照は Create/Copy ルールで所有権を持つので、使い終わったら
    // `CFRelease` で解放する（解放しないとメモリリーク。Java の GC は効かない）。
    let window_id = unsafe {
        let root = crate::ax::bindings::copy_remote_window_for_id(pid, candidate.window_id, None)?;
        let selected = crate::ax::bindings::app_target_window_id_with_proven_root(
            root,
            Some((pid, candidate.window_id)),
        );
        core_foundation::base::CFRelease(root as core_foundation::base::CFTypeRef);
        selected?
    };
    crate::windows::window_info_by_id(window_id).filter(|window| window.pid == pid)
}

// 【補足】LLM に見せるツール説明と入力スキーマ。description の文面は LLM が読むプロンプトそのものなので
// 変更すると AI の振る舞いが変わる。z_index が null のときに配列順から前後関係を推測しないよう明記している点が重要。
fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "list_windows".into(),
        description: "List all layer-0 top-level windows currently known to WindowServer. \
            With an explicit pid, also includes visible nonzero-layer dialogs verified by AXWindows. \
            Includes off-screen windows (minimized, on another Space, hidden-launched). \
            Use this to find a window_id before calling get_window_state.\n\n\
            Per-record fields: window_id, pid, app_name, title, bounds \
            (x/y/width/height, top-left origin), z_index (integer or null; higher values are \
            closer to the front; null means stacking order is unavailable and callers must not \
            infer one), is_on_screen, space_ids, current_space_id (the active Space on that \
            window's display), and on_current_space. The top-level current_space_id is \
            WindowServer's main/global active Space and can differ from a record's \
            current_space_id when displays use independent Spaces. To select a frontmost candidate, take the \
            maximum integer z_index; if every value is null, use an explicit fallback instead of \
            relying on array order.".into(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "pid": {
                    "type": "integer",
                    "description": "Optional pid filter. When set, only this pid's windows are returned."
                },
                "on_screen_only": {
                    "type": "boolean",
                    "description": "When true, drop windows not on the current Space. Default false."
                },
                "app_context": {
                    "type": "boolean",
                    "description": "Resolve the current application surface using AX focus/main window and attached sheets. Requires pid."
                }
            },
            "additionalProperties": false
        }),
        read_only: true,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for ListWindowsTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】ツール呼び出し本体。処理の流れ:
    // 1. 引数（pid / on_screen_only / app_context）を読み、app_context なのに pid が無ければエラー。
    // 2. windows.rs のスナップショット関数でウィンドウ一覧と現在の Space ID を取得。
    // 3. pid 指定時はその pid に絞り込み、layer が 0 以外の表示中ダイアログも AX で確認して追加する。
    // 4. app_context 時は resolve_app_window で「アプリの操作対象ウィンドウ」を特定し、一覧になければ追加、
    //    各レコードに is_app_target フラグを付ける。
    // 5. テキスト要約と structured（JSON）の両方を返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        let pid_filter: Option<i32> = args.opt_i64("pid").map(|v| v as i32);
        let on_screen_only = args.bool_or("on_screen_only", false);
        let app_context = args.bool_or("app_context", false);
        let readiness_deadline = cua_driver_core::tool::current_ax_readiness_deadline();
        if app_context && pid_filter.is_none() {
            return ToolResult::error("app_context requires pid");
        }

        let enumeration = if on_screen_only {
            crate::windows::visible_windows_with_space_snapshot()
        } else {
            crate::windows::all_windows_with_space_snapshot()
        };
        let current_space_id = enumeration.current_space_id;
        let mut windows = enumeration.windows;

        if let Some(pid) = pid_filter {
            windows.retain(|w| w.pid == pid);
            // 【補足】AX API の呼び出しは同期的でブロックする（最大数秒）ため、`spawn_blocking` で専用スレッドに逃がす。
            // async ランタイム（tokio）のワーカースレッドを塞ぐと他のツール呼び出しが止まってしまうため。
            // `move` クロージャで `windows` の所有権をスレッドに渡し、処理後に戻り値として受け取り直している。
            windows = match tokio::task::spawn_blocking(move || {
                crate::windows::append_visible_dialogs(&mut windows, pid, on_screen_only);
                windows
            })
            .await
            {
                Ok(windows) => windows,
                Err(error) => {
                    return ToolResult::error(format!(
                        "Could not enumerate application dialogs: {error}"
                    ));
                }
            };
        }

        let app_target = if app_context {
            let pid = pid_filter.expect("validated above");
            match tokio::task::spawn_blocking(move || resolve_app_window(pid, readiness_deadline))
                .await
            {
                Ok(target) => target,
                Err(error) => {
                    return ToolResult::error(format!("Could not resolve app window: {error}"))
                }
            }
        } else {
            None
        };
        if let Some(target) = &app_target {
            if !windows
                .iter()
                .any(|window| window.window_id == target.window_id)
            {
                windows.push(target.clone());
            }
        }
        let windows_json: Vec<Value> = windows
            .iter()
            .map(|window| {
                let mut record = window_record_json(window);
                if app_context {
                    record["is_app_target"] = serde_json::json!(app_target
                        .as_ref()
                        .is_some_and(|target| target.window_id == window.window_id));
                }
                record
            })
            .collect();

        ToolResult::text(format!("Found {} window(s).", windows_json.len())).with_structured(
            serde_json::json!({
                "windows": windows_json,
                "current_space_id": current_space_id
            }),
        )
    }
}

// 【補足】WindowInfo 1 件をツール出力用の JSON オブジェクトに変換する。
// `pub(super)` は親モジュール（tools）内だけに公開する可視性で、Java のパッケージプライベートに近い。
// launch_app.rs からも使われるため、フィールドを変えると両ツールの出力形式が変わる。
pub(super) fn window_record_json(w: &crate::windows::WindowInfo) -> Value {
    serde_json::json!({
        "window_id": w.window_id,
        "pid": w.pid,
        "app_name": w.app_name,
        "title": w.title,
        "bounds": {
            "x": w.bounds.x,
            "y": w.bounds.y,
            "width": w.bounds.width,
            "height": w.bounds.height
        },
        "layer": w.layer,
        "z_index": w.z_index,
        "is_on_screen": w.is_on_screen,
        "current_space_id": w.current_space_id,
        "on_current_space": w.on_current_space,
        "space_ids": w.space_ids,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト: window_record_json が z_index・current_space_id・on_current_space を
    // 欠落させずに JSON へ出力することを確認する。これらは LLM が最前面ウィンドウや
    // 現在の Space を判断する根拠になるため、出力から消えると誤操作につながる。
    #[test]
    fn window_record_includes_observed_z_index() {
        let window = crate::windows::WindowInfo {
            window_id: 42,
            pid: 123,
            app_name: "Example".into(),
            title: "Document".into(),
            bounds: crate::windows::WindowBounds {
                x: 1.0,
                y: 2.0,
                width: 300.0,
                height: 200.0,
            },
            layer: 0,
            z_index: 7,
            is_on_screen: true,
            current_space_id: Some(1),
            on_current_space: Some(true),
            space_ids: Some(vec![1]),
        };

        assert_eq!(window_record_json(&window)["z_index"], serde_json::json!(7));
        assert_eq!(
            window_record_json(&window)["current_space_id"],
            serde_json::json!(1)
        );
        assert_eq!(
            window_record_json(&window)["on_current_space"],
            serde_json::json!(true)
        );
    }
}
