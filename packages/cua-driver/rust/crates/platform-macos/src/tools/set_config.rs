use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::Arc;

use super::{write_driver_config_key, ConfigOverrides, ToolState};

// 【補足】このファイルの役割: macOS 向け CUA ドライバーの `set_config` ツール。
// エージェントや CLI からドライバー設定を変更する。主な対象は次のとおり。
//   - max_image_dimension: スクリーンショット縮小時の最大辺（即時反映。セッション単位の上書きも可）。
//   - experimental_pip / experimental_pip_geometry: ピクチャーインピクチャー（PiP）プレビュー窓の設定
//     （~/.cua-driver/config.json に保存し、デーモン再起動後に反映）。
// tools/mod.rs のツール登録処理で SetConfigTool::new() として登録される。
// 設定の実体は ToolState の config（全体共有、RwLock）と session_config（セッション別上書き）にある。

pub struct SetConfigTool {
    state: Arc<ToolState>,
}

impl SetConfigTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

// 【補足】ツール定義を一度だけ生成してキャッシュする。idempotent=true は「同じ引数で何度呼んでも
// 結果が変わらない」ことを MCP クライアントに伝えるヒント。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "set_config".into(),
        description: "Update cua-driver-rs configuration. Changes to \
            max_image_dimension take effect immediately. The \
            experimental_pip keys are persisted to ~/.cua-driver/config.json and \
            take effect on the next daemon restart (the PiP backend is \
            initialised once at startup).\n\nNote: capture_mode is a per-call \
            param (on get_window_state / click), not a stored setting. Capture \
            modality is selected by each action's target; the old \
            capture_scope config key is retired.".into(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "key": {
                    "type": "string",
                    "description": "Name of a single config field to write ({key, value} shape, \
                        matching the CLI `config set` and the Windows/Linux tools). Pair with `value`. \
                        Equivalent to passing the field directly."
                },
                "value": {
                    "description": "New value for `key`. JSON type depends on the key."
                },
                "max_image_dimension": {
                    "type": "integer",
                    "description": "Max dimension for screenshot resizing (0 = no limit)."
                },
                "experimental_pip": {
                    "type": "boolean",
                    "description": "Enable the experimental picture-in-picture preview window. \
                        Applies on next daemon restart."
                },
                "experimental_pip_geometry": {
                    "type": "string",
                    "description": "Maximum PiP card size + optional initial window position in `WxH` or `WxH+X+Y` \
                        form (e.g. `400x300+24+24`). Applies on next daemon restart."
                }
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for SetConfigTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // 【補足】廃止済みキー capture_scope を指定された場合は、黙って無視せず
        // 代替手段（各アクションの target 指定）を structured で示すエラーを返す。
        if args.get("capture_scope").is_some()
            || args.get("key").and_then(Value::as_str) == Some("capture_scope")
        {
            return ToolResult::error(
                "config key 'capture_scope' is retired; select a window or desktop target on each action",
            )
            .with_structured(serde_json::json!({
                "code": "config_key_retired",
                "key": "capture_scope",
                "replacement": "action.target",
            }));
        }
        // The daemon injects `_session_id` for non-anonymous MCP sessions.
        // Absent => anonymous/global session (CLI one-shot, legacy proxy) =>
        // today's behavior: write the shared global DriverConfig + persist to
        // disk. Present => session-scoped in-memory override only, never
        // touching the global config or the on-disk default, so two concurrent
        // sessions don't clobber each other or the persisted default.
        // 匿名以外の MCP セッションでは、デーモンが `_session_id` を追加する。
        // これがなければ匿名・グローバルセッション（CLI の単発実行、
        // 旧プロキシ）として、従来どおり共通の DriverConfig に書き込んで
        // ディスクに保存する。あればセッションごとにメモリ上だけで上書きし、
        // グローバル設定やディスク上の既定値には触れない。並行する2つの
        // セッションが互いの値や永続化した既定値を上書きするのを防ぐ。
        let session_id = args.opt_str("_session_id");

        // Accept BOTH the direct field and {key,value} shapes.
        // フィールドを直接渡す形式と {key,value} 形式の両方を受け付ける。
        let kv: Option<(String, Value)> = args
            .opt_str("key")
            .and_then(|k| args.get("value").map(|v| (k, v.clone())));
        // 【補足】kv_u64 は「{key,value} 形式で key が name と一致すれば value を u64 で返す」クロージャ。
        // 【注意: 実装との差異】スキーマ説明では {key,value} は「フィールド直接指定と同等」とあるが、
        // 実装で {key,value} 形式を読むのは max_image_dimension だけで、experimental_pip 系は直接指定のみ反映される。
        let kv_u64 = |name: &str| -> Option<u64> {
            kv.as_ref()
                .filter(|(k, _)| k == name)
                .and_then(|(_, v)| v.as_u64())
        };

        // Validate max_image_dimension up front so both branches share the
        // u32 check and we never half-apply.
        // max_image_dimension は先に検査する。両方の分岐で同じ u32 の
        // 範囲検査を使い、設定が一部だけ適用されるのを防ぐ。
        let max_dim: Option<u32> = match args
            .opt_u64("max_image_dimension")
            .or_else(|| kv_u64("max_image_dimension"))
        {
            Some(dim) => match u32::try_from(dim) {
                Ok(d) => Some(d),
                Err(_) => {
                    return ToolResult::error(format!("max_image_dimension {dim} exceeds u32::MAX"))
                }
            },
            None => None,
        };

        // 【補足】effective_dim は応答に表示する「実際に有効な値」。セッション上書きがあればその値、
        // なければグローバル設定の値になる。config は RwLock（読み書きロック）で、
        // read()/write() の unwrap() はロックが毒化（保持中のスレッドがパニック）した場合のみ失敗する。
        let effective_dim = if let Some(sid) = session_id.as_deref() {
            // Session-scoped override: in-memory only, no global write, no disk.
            // セッション単位の上書きはメモリに限り、グローバル設定やディスクには書き込まない。
            self.state.session_config.set(
                sid,
                ConfigOverrides {
                    max_image_dimension: max_dim,
                },
            );
            self.state
                .session_config
                .effective_max_image_dimension(Some(sid), &self.state.config.read().unwrap())
        } else {
            // Anonymous/global session: write the shared global + persist.
            // 匿名・グローバルセッションでは共有のグローバル設定を書き換え、永続化する。
            let mut cfg = self.state.config.write().unwrap();
            if let Some(dim32) = max_dim {
                cfg.max_image_dimension = dim32;
                if let Err(e) = write_driver_config_key(
                    "max_image_dimension",
                    &Value::Number(u64::from(dim32).into()),
                ) {
                    tracing::warn!("set_config: failed to persist max_image_dimension: {e}");
                }
            }
            cfg.max_image_dimension
        };
        // PiP keys persist to the same config.json but take effect only on
        // next daemon restart — the backend is initialised once at startup.
        // PiP のキーも同じ config.json に保存するが、バックエンドの初期化は
        // 起動時の1回だけなので、反映は次回のデーモン再起動時となる。
        let mut pip_note = String::new();
        if let Some(enabled) = args.get("experimental_pip").and_then(|v| v.as_bool()) {
            if let Err(e) = pip_preview::write_config_key("experimental_pip", Value::Bool(enabled))
            {
                return ToolResult::error(format!("failed to persist experimental_pip: {e}"));
            }
            pip_note =
                format!(" — restart qwen-cua-driver for experimental_pip={enabled} to take effect");
        }
        if let Some(geom) = args.opt_str("experimental_pip_geometry") {
            // Validate before persisting so the user gets an immediate error.
            // 保存前に検査し、エラーがあればユーザーにすぐ返す。
            if pip_preview::PipGeometry::parse(&geom).is_none() {
                return ToolResult::error(format!(
                    "experimental_pip_geometry `{geom}` is not a valid WxH or WxH+X+Y string"
                ));
            }
            if let Err(e) = pip_preview::write_config_key(
                "experimental_pip_geometry",
                Value::String(geom.clone()),
            ) {
                return ToolResult::error(format!(
                    "failed to persist experimental_pip_geometry: {e}"
                ));
            }
            if pip_note.is_empty() {
                pip_note = format!(
                    " — restart qwen-cua-driver for experimental_pip_geometry={geom} to take effect"
                );
            }
        }
        let scope_note = if session_id.is_some() {
            " (session-scoped; persisted default unchanged)"
        } else {
            ""
        };
        ToolResult::text(format!(
            "Config updated: max_image_dimension={}{}{}",
            effective_dim, scope_note, pip_note
        ))
        .with_structured(serde_json::json!({
            "version": env!("CARGO_PKG_VERSION"),
            "platform": "macos",
            "max_image_dimension": effective_dim,
        }))
    }
}
