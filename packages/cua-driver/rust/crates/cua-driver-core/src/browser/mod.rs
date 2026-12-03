//! Platform-agnostic browser-tool v1 core.
//!
//! Typed browser inspection, preparation, navigation, input, dialog, upload,
//! and download tools over an exact-or-refused binding model:
//!
//! - The native entrypoint is `pid + window_id`. Browser target ids,
//!   tab ids, and page refs (`p<snapshot>:<index>`) are opaque,
//!   session-scoped capabilities minted by core.
//! - Mutation is permitted only for **exact** bindings (unique
//!   bounds-correlated, optionally title-tie-broken). Heuristic
//!   bindings are read-only; everything else is a structured refusal
//!   with a stable code (see [`refusal::BrowserRefusalCode`]).
//! - Core owns schemas, semantics, CDP target handling, the target/ref
//!   store, lifecycle cleanup and correlation. Platform adapters
//!   implement [`platform::BrowserPlatform`] for process identity,
//!   endpoint ownership, native window metadata, classification and
//!   explicit setup — without depending on core internals.
//!
//! Wiring (per platform crate):
//! ```ignore
//! let engine = BrowserEngine::new(Arc::new(MyPlatformAdapter::new()));
//! register_browser_tools(&engine, &mut registry);
//! ```
//!
//! The legacy `crate::page` contract remains separate because its first-page
//! and URL-hint semantics predate exact browser capabilities. Its CDP paths
//! nevertheless reuse the pooled, loopback-validated WebSocket transport in
//! [`cdp_ws`] so the repository has one event-capable demultiplexer.
//!
//! v2 DOM-ref slice: snapshots compose shadow DOM (piercing, minus
//! user-agent roots), same-process iframes (via `contentDocument`),
//! and — only when the capability is proven live — OOPIF child targets
//! auto-attached beneath the bound tab's own session. Every ref
//! carries its frame's document identity (frame id + loader id), which
//! is re-proven before any mutation; frames whose identity or
//! capability cannot be proven are omitted or refused, never guessed.
//!
//! プラットフォームに依存しない、ブラウザーツール v1 のコア。
//!
//! 対象を厳密に確定できなければ拒否するバインディング方式で、ブラウザーの調査、準備、
//! ナビゲーション、入力、ダイアログ、アップロード、ダウンロードに使う型付きツールを提供する。
//!
//! ネイティブ側の指定には `pid + window_id` を使う。ブラウザーの
//! ターゲット ID、タブ ID、ページ参照（`p<snapshot>:<index>`）は、
//! コアが発行する内部構造に依存しないセッション単位の操作権限である。
//! 状態の変更を許すのは、境界で一意に照合でき、必要に応じてタイトルで候補を
//! 絞った厳密なバインディングだけである。推定によるものは読み取り専用とし、その他は
//! 安定したコードを含む構造化した拒否結果を返す（[`refusal::BrowserRefusalCode`] を参照）。
//! コアはスキーマ、挙動の定義、CDP ターゲットの処理、ターゲットと参照のストア、
//! 終了時の後片付け、対応付けを担当する。プラットフォームアダプターはコアの内部実装に
//! 依存せず [`platform::BrowserPlatform`] を実装し、プロセスの識別、エンドポイントの
//! 所有者、ネイティブウィンドウのメタデータ、分類、明示的なセットアップを扱う。
//!
//! 各プラットフォームのクレートでの接続方法は、上のコード例を参照。
//!
//! 従来の `crate::page` の契約は、最初のページや URL のヒントに基づく動作が
//! 厳密なブラウザー権限の導入前から存在するため、別に保つ。一方、CDP の
//! 経路では [`cdp_ws`] の接続プールとループバックの検証を備えた WebSocket
//! トランスポートを再利用し、イベントを振り分ける処理をリポジトリ内で一元化する。
//!
//! v2 の DOM 参照では、スナップショットにシャドウ DOM（境界をまたいで取得し、
//! ユーザーエージェントのルートを除外）、同一プロセスの iframe（`contentDocument` 経由）、
//! およびバインド済みのタブ自身のセッション配下で自動接続した OOPIF 子ターゲットを
//! 組み合わせる。OOPIF を含めるのは、その能力が実際に有効と確認できる場合だけである。
//! すべての参照がフレームの文書の識別情報（フレーム ID とローダー ID）を保持し、変更操作の
//! 前に再確認する。識別情報や能力を裏付けられないフレームは除外または拒否し、推測で補わない。

// 【補足】このファイルの役割: `browser` モジュールの入口（Java のパッケージ宣言＋公開 API の窓口に相当）。
// - `pub mod` / `mod` でサブモジュールを宣言する。`mod`（pub なし）はクレート外から見えない内部実装、
//   `#[cfg(test)]` 付きはテストビルド時だけコンパイルされる（mock_cdp はテスト用の偽 CDP サーバー）。
// - `pub use` で主要な型を再エクスポートし、利用側が `cua_driver_core::browser::BrowserEngine` のように
//   短いパスで参照できるようにする。
// - 主な利用側: 各 OS 向けクレート（platform-macos/src/tools/mod.rs、platform-linux/src/tools/impl_.rs、
//   platform-windows/src/tools/impl_.rs）が `BrowserEngine::new(...)` と `register_browser_tools(...)` を呼び、
//   ブラウザー操作ツール群を MCP ツールレジストリに登録する。
// - 用語: CDP = Chrome DevTools Protocol（Chrome 系ブラウザーを外部から操作する WebSocket ベースのプロトコル）。
//   「バインディング」= ネイティブウィンドウ（pid + window_id）と CDP ターゲット（タブ）の対応付け。

pub mod binding;
pub mod cdp_ws;
pub mod download;
pub mod engine;
mod grant;
#[cfg(test)]
pub(crate) mod mock_cdp;
mod mutation;
pub mod platform;
pub mod pointer;
mod prepare;
mod reconnect;
pub mod refusal;
mod semantic;
mod setup_descriptor;
pub mod store;
pub mod tools;
pub mod types;
#[cfg(test)]
mod v2_tests;

pub use engine::BrowserEngine;
pub use platform::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserPlatform, BrowserVisualAction,
    BrowserVisualActionKind, ExistingProfileSetupOutcome, ExistingProfileSetupRequest,
    PrepareAction, PrepareAttachment, PrepareAttachmentKind, PrepareOutcome, PrepareProfile,
    PrepareProfileMode, PrepareRequest, PrepareSideEffects, PrepareStrategy,
};
pub use refusal::{BrowserRefusal, BrowserRefusalCode};
pub use setup_descriptor::{
    existing_profile_setup_descriptor, BrowserSetupDescriptor, EXISTING_PROFILE_SETUP_READY_TIMEOUT,
};
pub use tools::register_browser_tools;
pub use types::{
    BindingQuality, BrowserClassification, BrowserEngineFamily, BrowserProduct,
    EndpointOwnershipMethod, EndpointOwnershipProof, NativeOwnershipMethod, NativeOwnershipProof,
    NativeWindowInfo, OwnedEndpoint, ProcessFingerprint, Rect,
};

// 【補足】ブラウザー系ツールの入力 JSON スキーマで使う `session` プロパティの定義を返す。
// 共通の説明文（cua_driver_contract::MULTI_CALL_SESSION_DESCRIPTION）に、ブラウザーのターゲット・タブ・参照は
// 解決済みのライフサイクルセッションに属する、という一文を足している。
// この説明は LLM（エージェント）がツールを呼ぶときに読むため、「同じセッションラベルを毎回付ける」ことを促す役割がある。
// `pub(crate)` は「このクレート内だけ公開」（Java のパッケージプライベートに近い）。
pub(crate) fn session_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "string",
        "description": format!(
            "{} Browser targets, tabs, and refs belong to the resolved lifecycle session.",
            cua_driver_contract::MULTI_CALL_SESSION_DESCRIPTION
        )
    })
}

// 【補足】`session` が必須のツール（download.rs、pointer.rs など）向けのスキーマ。
// 省略可能な場合の「Omit it ...」のような文言を含めず、ターゲットを所有するラベルが必須であることを明示する。
pub(crate) fn required_session_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "string",
        "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. This tool requires the label that owns its browser target, tab, and refs."
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】説明文に「短い公開セッションラベルを使う」「毎回繰り返す」という命名ガイダンスと、
    // ブラウザー固有の説明（ターゲット・タブ・参照がセッションに属する）が両方含まれることを確認する。
    // 共通文言が変わってもブラウザー向けの注意書きが失われないようにするための回帰テスト。
    #[test]
    fn browser_session_schema_keeps_naming_and_capability_guidance_together() {
        let schema = session_schema();
        let description = schema["description"]
            .as_str()
            .expect("browser session description");
        assert!(description.contains("prefer a short public session label"));
        assert!(description.contains("repeat it on every call that accepts it"));
        assert!(description.contains("Browser targets, tabs, and refs"));
    }

    // 【補足】必須版のスキーマが「省略してよい（Omit it）」と LLM に誤って案内しないことを確認する。
    // 省略されるとターゲットの所有セッションを特定できず、ツール呼び出しが拒否されてしまうため。
    #[test]
    fn required_browser_session_schema_does_not_suggest_omission() {
        let schema = required_session_schema();
        let description = schema["description"]
            .as_str()
            .expect("required browser session description");
        assert!(description.contains("prefer a short public session label"));
        assert!(description.contains("repeat it on every call that accepts it"));
        assert!(description.contains("requires the label"));
        assert!(!description.contains("Omit it"));
    }
}
