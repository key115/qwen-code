//! Normalized tool response — the common shape both transports return.
//!
//! 正規化したツール応答。どちらの通信方式もこの共通形式で結果を返す。

// 【補足】このファイルの役割: テストで cua-driver のツール（click, get_window_state など）を
// 呼んだ結果を、通信方式に依存しない 1 つの型 ToolResponse にまとめる。
// cua-driver は同じツールを「MCP サーバー（JSON-RPC）」と「CLI コマンド」の 2 通りで呼べるので、
// テストは両方で同じ検証を書きたい。mcp.rs（McpDriver）は from_mcp で、cli.rs（CLI 実行）は
// new で ToolResponse を作り、テスト本体は text()/structured()/is_error() などだけを見る。
// serde_json::Value は JSON を表す列挙型（Java でいう Jackson の JsonNode に近い）。

use serde_json::Value;

/// A tool-call result, normalized across the MCP and CLI transports.
///
/// MCP returns `{"result":{"content":[{"text":…}],"structuredContent":{…},
/// "isError":bool}}`; the CLI prints `structuredContent` (or the text) directly.
/// Each transport builds a `ToolResponse` with the same accessors below, so test
/// assertions never branch on transport.
///
/// MCP と CLI の間で形式の違いを吸収したツール呼び出しの結果。
///
/// MCP は `{"result":{"content":[{"text":…}],"structuredContent":{…}, "isError":bool}}` を
/// 返し、CLI は `structuredContent` またはテキストを直接出力する。
/// どちらも以下の共通の取得メソッドを持つ `ToolResponse` を
/// 作るので、テストの検証処理が通信方式によって分岐することはない。
pub struct ToolResponse {
    /// Human-readable text (the MCP `content[0].text`, or CLI stdout).
    ///
    /// 人が読むためのテキスト。MCP の `content[0].text` または CLI の標準出力。
    text: String,
    /// The structured payload (`structuredContent`), or `Null` if none.
    ///
    /// 構造化されたペイロード（`structuredContent`）。存在しなければ `Null`。
    structured: Value,
    /// Whether the call reported an error.
    ///
    /// 呼び出しでエラーが報告されたかどうか。
    is_error: bool,
    /// The raw underlying value, for the rare assertion that needs it.
    ///
    /// 応答の元の値。これ自体を検証する場合に使う。
    pub raw: Value,
}

impl ToolResponse {
    pub(crate) fn new(text: String, structured: Value, is_error: bool, raw: Value) -> Self {
        Self {
            text,
            structured,
            is_error,
            raw,
        }
    }

    /// Build from an MCP JSON-RPC response envelope.
    ///
    /// MCP の JSON-RPC 応答エンベロープから構築する。
    // 【補足】取り出しの優先順:
    //   text  = result.content[0].text → error.message → error（文字列の場合）→ 空文字
    //   is_error = result.isError が true、または error キーが存在する
    // `raw["a"]["b"]` は存在しないキーでも panic せず Null を返すので、欠けた応答でも安全に辿れる。
    // ツール実行の失敗は isError、JSON-RPC 自体の失敗（不正メソッドなど）は error で返るため両方を見る。
    pub(crate) fn from_mcp(raw: Value) -> Self {
        let text = raw["result"]["content"][0]["text"]
            .as_str()
            .or_else(|| raw["error"]["message"].as_str())
            .or_else(|| raw["error"].as_str())
            .unwrap_or("")
            .to_string();
        let structured = raw["result"]["structuredContent"].clone();
        let is_error =
            raw["result"]["isError"].as_bool().unwrap_or(false) || raw.get("error").is_some();
        Self::new(text, structured, is_error, raw)
    }

    /// The result text. Empty string when absent.
    ///
    /// 結果のテキスト。存在しなければ空文字列。
    pub fn text(&self) -> &str {
        &self.text
    }

    /// The structured payload. `Null` when the tool returned none — index into
    /// it directly (`resp.structured()["screen_width"]`).
    ///
    /// 構造化ペイロード。ツールが返さなかったときは `Null`。
    /// `resp.structured()["screen_width"]` のように直接インデックスを指定できる。
    pub fn structured(&self) -> &Value {
        &self.structured
    }

    /// The full accessibility tree text from `get_window_state`.
    ///
    /// Older/direct MCP responses often put the rendered tree in the text content,
    /// while daemon-proxied responses carry a short summary in text and the tree
    /// in `structuredContent.tree_markdown`.
    ///
    /// `get_window_state` が返すアクセシビリティツリーの全文。
    ///
    /// 古い MCP や直接実行型の MCP は、レンダリング済みツリーをテキストコンテンツに
    /// 含めることが多い。デーモンを経由する応答は短い概要をテキストに
    /// 格納し、ツリーを `structuredContent.tree_markdown` に格納する。
    // 【補足】tree_markdown が無い・空なら text にフォールバックする。こうしておくと、
    // 直接実行／デーモン経由のどちらで動かしてもテストは同じ tree_text() で全文を得られる。
    pub fn tree_text(&self) -> &str {
        self.structured
            .get("tree_markdown")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.text)
    }

    /// Whether the call errored (MCP `isError`/`error`, or CLI nonzero exit).
    ///
    /// エラーになったかどうか。MCP では `isError` または `error`、CLI ではゼロ以外の終了コードで判定する。
    pub fn is_error(&self) -> bool {
        self.is_error
    }

    // ── Action-result accessors ───────────────────────────────────────────────
    // Action tools expose only the narrow public truth contract. Tests assert
    // the stable semantic route/effect instead of depending on platform
    // transport names or a lossy verification boolean.
    // ── アクション結果の取得 ── アクションツールが公開する
    // のは、実行記録で裏付けられる限られた項目だけである。
    // テストでは安定した経路と効果を確認し、プラットフォーム固有の
    // 伝送手段名や、情報を十分に表せない検証フラグに依存しない。

    /// The strongest effect the driver can substantiate for an action.
    ///
    /// ドライバーが根拠を示せる範囲で、最も確度の高いアクションの効果。
    pub fn action_effect(&self) -> Option<&str> {
        self.structured.get("effect").and_then(Value::as_str)
    }

    /// The stable semantic route used by the action.
    ///
    /// 実際のアクションに使われた経路を表す安定した名称。
    pub fn action_route(&self) -> Option<&str> {
        self.structured.get("route").and_then(Value::as_str)
    }

    /// The delivery mode the driver actually used, when applicable.
    ///
    /// 配信モードが適用される場合に、ドライバーが実際に使ったモード。
    pub fn action_delivery_mode(&self) -> Option<&str> {
        self.structured
            .get("delivery")
            .and_then(|delivery| delivery.get("mode"))
            .and_then(Value::as_str)
    }

    /// `get_window_state` degraded flag: an AX walk that ran but returned zero
    /// actionable elements (non-AX surface / tree not ready). `false` when absent.
    ///
    /// `get_window_state` の縮退フラグ。AX ツリーを走査したものの、操作可能な要素が一つも
    /// 得られなかった状態（AX 非対応の画面または未準備のツリー）を示す。省略時は `false`。
    pub fn degraded(&self) -> bool {
        self.structured
            .get("degraded")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    /// Snapshot handle paired with numeric element indices. Element-targeted
    /// calls in the 0.17 contract must send this value with `element_index`.
    ///
    /// 数値で指定する要素インデックスと対になるスナップショットのハンドル。0.17 の
    /// 契約では、要素を対象にする呼び出しはこの値を `element_index` とともに送信する。
    // 【補足】snapshot_id が無ければ panic（expect）させる。get_window_state の応答に必須の値であり、
    // 欠けていればテストを即座に失敗させるのが正しい、という判断。
    // 典型的な流れ: get_window_state で snapshot_id と要素一覧を得る → click などに
    // snapshot_id と element_index を渡す（古いスナップショットの番号で誤操作しないための対）。
    pub fn snapshot_id(&self) -> &str {
        self.structured
            .get("snapshot_id")
            .and_then(Value::as_str)
            .expect("get_window_state response must carry snapshot_id")
    }
}

// 【補足】単体テスト: JSON-RPC の error がオブジェクト（{message}）でも単なる文字列でも、
// is_error が true になりエラーメッセージが text() で取れることを確認する。
// 実装やバージョンによって error の形が揺れても、テストの失敗理由を読めるようにするため。
#[cfg(test)]
mod tests {
    use super::ToolResponse;

    #[test]
    fn mcp_error_text_accepts_object_and_string_envelopes() {
        let object = ToolResponse::from_mcp(serde_json::json!({
            "error": { "message": "object error" }
        }));
        assert!(object.is_error());
        assert_eq!(object.text(), "object error");

        let string = ToolResponse::from_mcp(serde_json::json!({
            "error": "string error"
        }));
        assert!(string.is_error());
        assert_eq!(string.text(), "string error");
    }
}
