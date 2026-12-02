// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Optional content-free activity callbacks for embedding hosts.
//!
//! 埋め込みホストが任意で指定できる、操作内容を含まないアクティビティ通知。

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum DriverActivityKind {
    AuthorizedAction,
    AuthorizationRefused,
    ActionFailed,
    GrantIssued,
    GrantRevoked,
    SessionStarted,
    SessionEnded,
}

/// A content-free lifecycle event emitted after native authorization decides
/// a call. It never carries arguments, page text, paths, typed input, images,
/// or raw resource identities.
///
/// ネイティブ側で呼び出しの認可判断が終わると通知する、操作内容を
/// 含まないライフサイクルイベント。引数、ページのテキスト、パス、
/// 入力した文字、画像、加工していないリソース識別情報はいずれも含めない。
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct DriverActivityEvent {
    pub kind: DriverActivityKind,
    pub unix_ms: u64,
    pub tool_name: String,
    pub adapter_ids: Vec<String>,
    pub risk_class: String,
    pub public_session: Option<String>,
    pub refusal_code: Option<String>,
}

/// Optional observer implemented by trusted embedding-host code.
///
/// Observations are informational and cannot grant authority or change a tool
/// result. Implementations should return quickly and hand off expensive work.
///
/// 信頼済みの埋め込みホストが任意で実装するオブザーバー。
///
/// 通知は情報提供専用で、権限を付与したりツールの結果を書き換えたりは
/// できない。重い処理は別途実行し、コールバックから速やかに戻ること。
#[uniffi::export(with_foreign)]
pub trait DriverActivityObserver: Send + Sync {
    fn on_activity(&self, event: DriverActivityEvent);
}
