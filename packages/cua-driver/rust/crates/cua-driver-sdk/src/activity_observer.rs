// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Optional content-free activity callbacks for embedding hosts.
//!
//! 埋め込みホストが任意で指定できる、操作内容を含まないアクティビティ通知。

// 【補足】このファイルの役割: CUA ドライバーを自分のアプリに組み込む側（Python/TypeScript SDK
// などの「埋め込みホスト」）が、「どのツールが認可されたか・拒否されたか・セッション開始/終了」
// といった出来事だけを受け取るための通知インターフェース（オブザーバーパターン）を定義する。
// - 通知の発行元: crates/cua-driver-sdk/src/runtime.rs（observer.on_activity(...) を呼ぶ）。
// - 登録口: lib.rs / abi.rs の activity_observer 引数。
// 【補足】`uniffi::Enum` / `uniffi::Record` / `#[uniffi::export(with_foreign)]` は、Rust の型を
// Python・Kotlin・Swift などの他言語から使えるようにバインディングを自動生成する UniFFI の指定。
// with_foreign は「このトレイトを他言語側で実装してよい」（コールバック）という意味。

// 【補足】通知の種類: 認可済み操作／認可拒否／操作失敗／許可（grant）発行・取り消し／セッション開始・終了。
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
// 【補足】unix_ms はイベント時刻（UNIX エポックからのミリ秒）、adapter_ids は操作の種類を
// 表す識別子、risk_class は危険度の区分、refusal_code は拒否時の理由コード。
// 具体的な引数値は意図的に含めないため、ホストがログに保存しても機微情報が漏れない。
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
