//! Structured refusals for the browser-tool surface.
//!
//! The exact-or-refused contract means most failure paths are not
//! protocol errors — they are deliberate, machine-readable refusals the
//! calling agent is expected to branch on. A refusal serializes into
//! `structuredContent` as `{"status":"refused","refusal":{code,...}}`
//! with a stable snake_case `code` from the closed set below.
//!
//! ブラウザーツールが返す構造化した拒否結果。
//!
//! 対象を厳密に確認できない場合は操作を拒否する仕様なので、大半の失敗はプロトコルエラーでは
//! なく、呼び出し元のエージェントが結果に応じて処理を分けるための、機械判読可能な拒否である。
//! 拒否は `structuredContent` に `{"status":"refused","refusal":{code,...}}` として
//! シリアライズする。以下の定義済み集合から、安定したスネークケースの `code` を用いる。

// 【補足】このファイルの役割: ブラウザー操作ツール（browser_* 系 MCP ツール）が「安全に実行できないので断る」
// ときの共通形式を定義する。
// - BrowserRefusalCode: 拒否理由の列挙（閉じた語彙）。AI エージェントはこのコード文字列を見て
//   「browser_prepare を実行し直す」「tab_id を指定して再試行する」などの次の手を選ぶ。
// - BrowserRefusal: コード＋メッセージ＋任意の詳細 JSON。engine.rs / tools.rs / prepare.rs など
//   browser モジュール全体で `Result<T, BrowserRefusal>` のエラー型として使われ、各 OS 向けクレートの
//   プラットフォームアダプター（platform-macos/src/browser/platform.rs など）も同じ型で拒否を返す。
// - to_tool_result(): 最終的に MCP の ToolResult へ変換する。isError を立てない点が設計上の要点
//   （例外ではなく「正常に判定した結果としての拒否」として扱う）。

use serde::Serialize;
use serde_json::Value;

use crate::protocol::ToolResult;

/// Closed vocabulary of browser refusal codes. Additive-only: renaming
/// or removing a code is a breaking change for consumers that branch on
/// it.
///
/// ブラウザーの拒否コードはここで定義したものに限る。既存コードに応じて処理を
/// 分ける利用者がいるため、名称変更や削除は破壊的変更となり、追加だけを認める。
// 【補足】`#[serde(rename_all = "snake_case")]` により、JSON 化すると `BrowserRouteUnavailable` が
// `"browser_route_unavailable"` になる。下の as_str() と同じ文字列を手書きでも持っているため、
// 両者の一致をテスト every_code_serializes_to_the_documented_snake_case_string で保証している。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserRefusalCode {
    /// No CDP route exists for this process (not a browser, or an
    /// engine family without CDP support in v1).
    ///
    /// このプロセスには CDP で操作する経路がない。ブラウザーでは
    /// ないか、v1 では CDP に対応していないエンジンの系統である。
    BrowserRouteUnavailable,
    /// The browser supports CDP but no owned endpoint is available —
    /// run `browser_prepare` explicitly.
    ///
    /// ブラウザーは CDP に対応するが、所有を確認済みのエンドポイントを
    /// 利用できない。明示的に `browser_prepare` を実行する。
    BrowserRequiresSetup,
    /// More than one CDP candidate matched the native window and the
    /// title tie-break could not pick a unique one.
    ///
    /// ネイティブウィンドウに一致する CDP 候補が複数あり、
    /// タイトルで絞り込んでも一つに決められなかった。
    BrowserBindingAmbiguous,
    /// A previously minted binding no longer identifies the same
    /// process/endpoint (fingerprint drift, endpoint change, unknown or
    /// foreign-session target id).
    ///
    /// 以前に発行したバインディングが同じプロセスやエンドポイントを識別しなくなった。識別情報の
    /// 変化、エンドポイントの変更、不明なターゲット ID、別セッションの ID などが該当する。
    BrowserBindingStale,
    /// Revalidation could not prove the CDP target still corresponds to
    /// the bound native window, or mutation was attempted on a
    /// non-exact binding.
    ///
    /// CDP ターゲットとバインド済みネイティブウィンドウの対応が続いていることを再検証で
    /// 確認できなかったか、対象が厳密に確定していないバインディングで変更を試みた。
    BrowserWrongTargetRefused,
    /// The operation needs an explicit `tab_id` and none was given.
    ///
    /// 操作には `tab_id` を明示する必要があるが、指定されていない。
    BrowserTabRequired,
    /// The given `tab_id` is unknown in this session or its CDP target
    /// is gone.
    ///
    /// 指定された `tab_id` がこのセッションでは不明か、
    /// 対応する CDP ターゲットがすでに存在しない。
    BrowserTabNotFound,
    /// The given page ref does not resolve in the tab's live snapshot
    /// namespace (malformed, foreign namespace, or invalidated by
    /// navigation).
    ///
    /// ページ参照をタブの現行スナップショットの名前空間で解決できない。形式が不正、
    /// 別の名前空間に属する、ナビゲーションによって無効になった、のいずれかである。
    BrowserRefStale,
    /// The trusted Input-domain route is unavailable and the caller did
    /// not explicitly request the `dom_event` route.
    ///
    /// 信頼された Input ドメインの経路が利用できず、
    /// 呼び出し元が `dom_event` の経路を明示的に指定していない。
    BrowserInputTrustUnavailable,
    /// The discovered endpoint's ownership proof does not attribute it
    /// to the target process.
    ///
    /// 検出したエンドポイントの所有証明が、対象のプロセスによる所有を示していない。
    BrowserEndpointOwnerMismatch,
    /// The platform adapter requires explicit user/caller consent
    /// before it will prepare an endpoint.
    ///
    /// プラットフォームアダプターがエンドポイントを準備する前に、
    /// 利用者または呼び出し元の明示的な同意が必要である。
    BrowserConsentRequired,
    /// A person explicitly dismissed or denied the browser-owned consent UI.
    ///
    /// ブラウザー自身が表示した同意画面を、人が明示的に閉じたか拒否した。
    BrowserConsentRevoked,
    /// The fixed reconnect attempt/deadline policy was exhausted.
    ///
    /// 規定の再接続の試行回数または制限時間を使い切った。
    BrowserReconnectExhausted,
    /// A typing operation delivered only a proven prefix of the request.
    ///
    /// テキスト入力で、要求された文字列の先頭の一部分だけが届いたことを確認できた。
    BrowserInputIncomplete,
    /// A semantic ref is live, but it does not declare the requested typed
    /// browser action.
    ///
    /// 意味に基づく要素参照は有効だが、要求された型の
    /// ブラウザー操作をサポートすると宣言していない。
    BrowserActionUnavailable,
    /// The live top-level document left the origin set approved in the
    /// capability manifest. Further browser input is paused.
    ///
    /// 現在のトップレベル文書が、権限マニフェストで承認された
    /// オリジンの範囲を外れた。以降のブラウザー入力を一時停止する。
    BrowserOriginOutsideScope,
}

impl BrowserRefusalCode {
    /// The stable wire string for this code.
    ///
    /// このコードを通信に使う際の安定した文字列表現。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::BrowserRouteUnavailable => "browser_route_unavailable",
            Self::BrowserRequiresSetup => "browser_requires_setup",
            Self::BrowserBindingAmbiguous => "browser_binding_ambiguous",
            Self::BrowserBindingStale => "browser_binding_stale",
            Self::BrowserWrongTargetRefused => "browser_wrong_target_refused",
            Self::BrowserTabRequired => "browser_tab_required",
            Self::BrowserTabNotFound => "browser_tab_not_found",
            Self::BrowserRefStale => "browser_ref_stale",
            Self::BrowserInputTrustUnavailable => "browser_input_trust_unavailable",
            Self::BrowserEndpointOwnerMismatch => "browser_endpoint_owner_mismatch",
            Self::BrowserConsentRequired => "browser_consent_required",
            Self::BrowserConsentRevoked => "browser_consent_revoked",
            Self::BrowserReconnectExhausted => "browser_reconnect_exhausted",
            Self::BrowserInputIncomplete => "browser_input_incomplete",
            Self::BrowserActionUnavailable => "browser_action_unavailable",
            Self::BrowserOriginOutsideScope => "browser_origin_outside_scope",
        }
    }
}

/// A structured refusal: stable code + human-readable message +
/// optional machine detail (candidate lists, hints).
///
/// 構造化した拒否結果。安定したコードと人が読めるメッセージに
/// 加え、候補一覧やヒントなど、任意の機械判読可能な詳細を持つ。
// 【補足】`#[serde(skip_serializing_if = "Option::is_none")]` は、detail が None のとき JSON に
// `"detail": null` を出さずキーごと省略する指定（Jackson の @JsonInclude(NON_NULL) に相当）。
#[derive(Debug, Clone, Serialize)]
pub struct BrowserRefusal {
    pub code: BrowserRefusalCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

impl BrowserRefusal {
    // 【補足】拒否を生成する。`impl Into<String>` は &str と String のどちらでも受け取れるようにする書き方
    // （Java のオーバーロードを 1 つにまとめたイメージ）。
    pub fn new(code: BrowserRefusalCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
        }
    }

    // 【補足】ビルダー風に詳細 JSON（候補一覧・ヒント等）を付けて自分自身を返す。
    // 例: `BrowserRefusal::new(code, "msg").with_detail(json!({"hint": "run browser_prepare"}))`
    pub fn with_detail(mut self, detail: Value) -> Self {
        self.detail = Some(detail);
        self
    }

    /// Render as a tool result. NOT an MCP protocol error: the call
    /// executed correctly and its outcome is the refusal, so `isError`
    /// stays unset and agents branch on `structuredContent.status`.
    ///
    /// ツールの結果として表す。呼び出しは正しく実行され、その結果が
    /// 拒否だったので MCP プロトコルエラーではない。`isError` は設定せず、
    /// エージェントは `structuredContent.status` を見て処理を分ける。
    // 【補足】出力は 2 系統:
    //   1. テキスト: `refused (browser_requires_setup): メッセージ` — 構造化出力を読めないクライアント向け。
    //   2. structuredContent: `{"status":"refused","refusal":{"code":...,"message":...,"detail":...}}`。
    pub fn to_tool_result(&self) -> ToolResult {
        let text = format!("refused ({}): {}", self.code.as_str(), self.message);
        ToolResult::text(text).with_structured(serde_json::json!({
            "status": "refused",
            "refusal": self,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】全コードについて、as_str() の手書き文字列と serde による JSON 文字列が一致することを検証する。
    // コードを追加したのに as_str() の綴りを間違えた、といった不整合（＝エージェントの分岐ミス）を防ぐ。
    #[test]
    fn every_code_serializes_to_the_documented_snake_case_string() {
        let all = [
            (
                BrowserRefusalCode::BrowserRouteUnavailable,
                "browser_route_unavailable",
            ),
            (
                BrowserRefusalCode::BrowserRequiresSetup,
                "browser_requires_setup",
            ),
            (
                BrowserRefusalCode::BrowserBindingAmbiguous,
                "browser_binding_ambiguous",
            ),
            (
                BrowserRefusalCode::BrowserBindingStale,
                "browser_binding_stale",
            ),
            (
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "browser_wrong_target_refused",
            ),
            (
                BrowserRefusalCode::BrowserTabRequired,
                "browser_tab_required",
            ),
            (
                BrowserRefusalCode::BrowserTabNotFound,
                "browser_tab_not_found",
            ),
            (BrowserRefusalCode::BrowserRefStale, "browser_ref_stale"),
            (
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                "browser_input_trust_unavailable",
            ),
            (
                BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                "browser_endpoint_owner_mismatch",
            ),
            (
                BrowserRefusalCode::BrowserConsentRequired,
                "browser_consent_required",
            ),
            (
                BrowserRefusalCode::BrowserConsentRevoked,
                "browser_consent_revoked",
            ),
            (
                BrowserRefusalCode::BrowserReconnectExhausted,
                "browser_reconnect_exhausted",
            ),
            (
                BrowserRefusalCode::BrowserInputIncomplete,
                "browser_input_incomplete",
            ),
            (
                BrowserRefusalCode::BrowserActionUnavailable,
                "browser_action_unavailable",
            ),
            (
                BrowserRefusalCode::BrowserOriginOutsideScope,
                "browser_origin_outside_scope",
            ),
        ];
        for (code, wire) in all {
            assert_eq!(code.as_str(), wire);
            // serde and as_str must agree — consumers see the serde form.
            // 利用者が受け取るのは serde の表現なので、serde と as_str が一致しなければならない。
            assert_eq!(serde_json::to_value(code).unwrap(), serde_json::json!(wire));
        }
    }

    // 【補足】to_tool_result() の出力形（isError 未設定、status/refusal の JSON 構造、テキストにコードを含む）
    // が変わっていないことを検証する。エージェント側がこの形に依存して分岐するため、互換性の回帰テスト。
    #[test]
    fn refusal_tool_result_shape_is_stable() {
        let refusal = BrowserRefusal::new(
            BrowserRefusalCode::BrowserRequiresSetup,
            "no owned DevTools endpoint",
        )
        .with_detail(serde_json::json!({"hint": "run browser_prepare"}));
        let result = refusal.to_tool_result();

        // Refusals are outcomes, not protocol errors.
        // 拒否は操作の結果として扱い、プロトコルエラーとはしない。
        assert!(result.is_error.is_none());

        let structured = result.structured_content.expect("structured refusal");
        assert_eq!(structured["status"], "refused");
        assert_eq!(structured["refusal"]["code"], "browser_requires_setup");
        assert_eq!(
            structured["refusal"]["message"],
            "no owned DevTools endpoint"
        );
        assert_eq!(
            structured["refusal"]["detail"]["hint"],
            "run browser_prepare"
        );

        // The human-readable line carries the code for text-only clients.
        // テキスト専用クライアントでも読み取れるよう、人が読むための行にもコードを含める。
        let text = match &result.content[0] {
            crate::protocol::Content::Text { text, .. } => text.clone(),
            other => panic!("expected text content, got {other:?}"),
        };
        assert!(text.contains("browser_requires_setup"), "{text}");
    }

    // 【補足】detail を付けない拒否では JSON に "detail" キー自体が出ないこと（skip_serializing_if の効果）を確認する。
    #[test]
    fn detail_is_omitted_when_absent() {
        let refusal = BrowserRefusal::new(BrowserRefusalCode::BrowserRefStale, "ref p1:2 not live");
        let v = serde_json::to_value(&refusal).unwrap();
        assert!(
            v.get("detail").is_none(),
            "absent detail must not serialize: {v}"
        );
    }
}
