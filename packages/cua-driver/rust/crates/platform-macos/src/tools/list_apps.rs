use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;

// 【補足】このファイルの役割: MCP ツール `list_apps` の実装（macOS 版）。
// 実行中のアプリと、/Applications 等にインストール済みだが未起動のアプリを 1 つの配列にまとめて返す。
// 実際の列挙・整形ロジックは apps/mod.rs の list_all_apps() / format_app_list() にあり、
// このファイルは「ツール定義（LLM 向け説明・入力スキーマ）」と「呼び出しの橋渡し」だけを担う。
// 登録: tools/mod.rs で ToolRegistry に登録される。
pub struct ListAppsTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

// 【補足】ツール定義を OnceLock で 1 度だけ生成する。description は LLM が読む説明文で、
// 「ウィンドウ単位の情報は list_windows」「起動だけなら launch_app を直接」と使い分けを誘導している。
// read_only / idempotent = true は「副作用がなく何度呼んでも同じ」ことを示すヒント（権限判定などで参照される）。
fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "list_apps".into(),
        description: "List macOS apps — both currently running and installed-but-not-running — \
            with per-app state flags:\n\n\
            - running: is a process for this app live? (pid is 0 when false)\n\
            - active: is it the system-frontmost app? (implies running)\n\
            - launch_path: filesystem path to the `.app` bundle, when known. \
            Pass this to `launch_app` to start the app cold.\n\
            - kind: `\"desktop\"` for `.app` bundles on macOS.\n\
            - last_used: RFC3339 timestamp from the bundle's filesystem mtime, \
            when readable; otherwise null.\n\n\
            Standalone running entries include Regular- and Accessory-policy apps, \
            including menu-bar apps outside the installed-app directories. \
            Prohibited-policy background helpers outside installed apps stay excluded. Installed \
            apps come from scanning /Applications, /Applications/Utilities, \
            ~/Applications, /System/Applications, and /System/Applications/Utilities.\n\n\
            Use this for \"is X installed?\" as well as \"is X running?\". For \
            per-window state — on-screen, on-current-Space, minimized, \
            window titles — call list_windows instead. For just opening an \
            app — running or not — call launch_app({bundle_id: ...}) directly; \
            list_apps is not a prerequisite."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "running_only": { "type": "boolean", "description": "Return only live applications, including menu-bar accessory apps." }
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
impl Tool for ListAppsTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let running_only = args
            .get("running_only")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        // 【補足】アプリ一覧の取得はディレクトリ走査や macOS API 呼び出しを含みブロックするため、
        // spawn_blocking で tokio のワーカースレッド外で実行する。スレッドがパニックした場合は
        // `unwrap_or_default()` で空配列にフォールバックする（エラーにはしない）。
        let apps = tokio::task::spawn_blocking(move || {
            let mut apps = crate::apps::list_all_apps();
            if running_only {
                apps.retain(|app| app.running);
            }
            apps
        })
        .await
        .unwrap_or_default();
        let text = crate::apps::format_app_list(&apps);
        // Single flat array. Each entry is the unified shape — existing
        // fields (`pid`, `name`, `bundle_id`, `running`, `active`) are
        // unchanged for backwards compatibility; the new fields
        // (`launch_path`, `kind`, `last_used`, `windows`) are additive.
        // 1つの平坦な配列を返し、全項目の構造をそろえる。互換性のため既存の `pid`、
        // `name`、`bundle_id`、`running`、`active` はそのまま保持し、
        // `launch_path`、`kind`、`last_used`、`windows` を追加した。
        let structured = serde_json::json!({
            "apps": apps.iter().map(|a| serde_json::json!({
                "pid": a.pid,
                "name": a.name,
                "bundle_id": a.bundle_id,
                "active": a.active,
                "running": a.running,
                "launch_path": a.launch_path,
                "kind": a.kind,
                "last_used": a.last_used,
                // 【補足】windows は常に空配列。形だけ他プラットフォーム版と揃えており、
                // ウィンドウ情報が必要なら list_windows を呼ぶ設計【推測】。
                "windows": Vec::<serde_json::Value>::new(),
            })).collect::<Vec<_>>()
        });
        ToolResult::text(text).with_structured(structured)
    }
}
