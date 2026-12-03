//! Shared, serde-friendly value types for the browser-tool surface.
//!
//! These types cross the core ↔ platform-adapter boundary, so they are
//! deliberately conservative: plain data, explicit proof fields (never
//! implicit booleans buried in strings), and `serde` derives throughout
//! so adapters and structured tool output share one shape.
//!
//! ブラウザーツールで共用する、serde で扱いやすい値型。
//!
//! コアとプラットフォームアダプターの境界をまたぐため、単純なデータ形式を意識して
//! いる。判定の根拠は明示的なフィールドで表し、文字列に真偽値を暗黙に埋め込まない。
//! すべてに `serde` の derive を使い、アダプターとツールの構造化出力で形をそろえる。

// 【補足】このファイルの役割: ブラウザー操作ツールで使う「ただのデータ」型をまとめた定義ファイル
// （Java でいう DTO / record 群に相当）。ロジックはほぼ持たない。
// - 各 OS のアダプター（platform-macos/src/browser/platform.rs、platform-linux/src/browser_platform.rs 等）が
//   これらの値を作って返し、コア側（binding.rs のウィンドウ対応付け、grant.rs / reconnect.rs の
//   プロセス同一性チェック、tools.rs のツール実装）がそれを検証する。
// - 設計の要点は「証明（proof）を値として明示的に持たせる」こと。たとえば「このウィンドウは
//   この PID のものだ」を bool 1 個ではなく、確認方法（method）と所有 PID を持つ構造体で表し、
//   コアが自分で照合できるようにしている。曖昧なら操作を拒否する安全側の設計。
// - Rust 構文メモ: `#[derive(Serialize, Deserialize)]` は serde（Java の Jackson に近い）で JSON との
//   相互変換コードを自動生成する指定。`#[serde(rename_all = "snake_case")]` は enum の値を
//   `"google_chrome"` のような snake_case 文字列で JSON 化する指定。`Option<T>` は null 許容の値
//   （Java の Optional / nullable に相当）。

use serde::{Deserialize, Serialize};

/// A rectangle in screen coordinates. Platform adapters MUST normalize
/// native window bounds into the same coordinate space CDP's
/// `Browser.getWindowBounds` reports (device-independent pixels, origin
/// at the top-left of the primary display) before handing them to core —
/// correlation compares the two spaces directly.
///
/// 画面座標系での矩形。プラットフォームアダプターは、ネイティブウィンドウの
/// 境界をコアに渡す前に、CDP の `Browser.getWindowBounds` が
/// 返す座標系（主ディスプレイの左上を原点とするデバイス非依存ピクセル）に
/// 正規化する必要がある。対応付けでは両者を直接比較するためである。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    /// Whether every edge of `self` is within `tolerance` device pixels of
    /// `other`. Tolerance absorbs shadow/inset differences between the
    /// native window server rect and CDP's outer window rect.
    ///
    /// `self` の各辺が `other` の対応する辺から `tolerance` デバイスピクセル以内に
    /// あるか。許容差はネイティブのウィンドウサーバーの矩形と CDP の
    /// ウィンドウの外枠との間で、影や余白により生じる違いを吸収する。
    ///
    /// 【補足】binding.rs のウィンドウ対応付け処理から呼ばれ、CDP 側のウィンドウ矩形と
    /// ネイティブ側の矩形を比べる。境界ちょうど（差 == tolerance）は一致扱い（`<=`）。
    pub fn approx_eq(&self, other: &Rect, tolerance: f64) -> bool {
        (self.x - other.x).abs() <= tolerance
            && (self.y - other.y).abs() <= tolerance
            && (self.width - other.width).abs() <= tolerance
            && (self.height - other.height).abs() <= tolerance
    }
}

/// Rendering-engine family of a classified browser process.
///
/// 分類したブラウザープロセスのレンダリングエンジンの系統。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserEngineFamily {
    Chromium,
    Gecko,
    Webkit,
    Unknown,
}

/// Browser product identity attested by the platform adapter. Engine family
/// alone is insufficient for acting setup because Chromium products expose
/// different internal URLs and accessibility labels.
///
/// プラットフォームアダプターが確認したブラウザー製品の識別情報。
/// Chromium 系でも製品によって内部 URL やアクセシビリティのラベルが
/// 異なるため、実際に設定を操作する場合はエンジンの系統だけでは足りない。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BrowserProduct {
    GoogleChrome,
    Chromium,
    MicrosoftEdge,
    Brave,
    Vivaldi,
    Opera,
    Arc,
    Electron,
    Firefox,
    Safari,
    #[default]
    Other,
}

/// Platform adapter's verdict on whether a pid is a browser and which
/// engine family it belongs to. `supports_cdp` is the gate for the whole
/// browser-tool route in v1 (Chromium-family only).
///
/// PID がブラウザーか、どのエンジンの系統かに関する
/// プラットフォームアダプターの判定。v1 では `supports_cdp` を条件に
/// ブラウザーツールの経路全体を有効にし、対応は Chromium 系に限る。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserClassification {
    pub is_browser: bool,
    pub engine: BrowserEngineFamily,
    /// Stable product identity used for product-specific setup policy.
    ///
    /// 製品別の設定方針に使用する安定した製品識別情報。
    ///
    /// 【補足】`#[serde(default)]` により、古いアダプターが JSON にこのフィールドを含めなくても
    /// 逆シリアライズが失敗せず、`BrowserProduct::Other`（`#[default]` 指定の値）になる。
    #[serde(default)]
    pub product_kind: BrowserProduct,
    /// Human-readable product name, e.g. "Google Chrome", "Microsoft Edge".
    ///
    /// 「Google Chrome」「Microsoft Edge」など、人が読める製品名。
    pub product: Option<String>,
    /// Release channel when known, e.g. "stable", "canary".
    ///
    /// 判明している場合は「stable」「canary」などのリリースチャネル。
    pub channel: Option<String>,
    /// Whether this browser can expose a DevTools (CDP) endpoint at all.
    ///
    /// このブラウザーが DevTools（CDP）エンドポイントを公開可能かどうか。
    pub supports_cdp: bool,
}

/// How a platform adapter proved that a native window belongs to a pid.
///
/// ネイティブウィンドウがある PID に属すると、プラットフォームアダプターが確かめた方法。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeOwnershipMethod {
    /// The OS window server reports the window's owning pid directly.
    ///
    /// OS のウィンドウサーバーが、そのウィンドウを所有する PID を直接報告した。
    WindowServerOwner,
    /// The accessibility tree ties the window element to the pid.
    ///
    /// アクセシビリティツリーが、そのウィンドウの要素と PID を関連付けている。
    AccessibilityOwner,
    /// Some other platform-attested mechanism (documented in `detail`).
    ///
    /// プラットフォームで確認できるその他の方法。`detail` に記載する。
    PlatformAttested,
}

/// Explicit proof that a native window is owned by a specific process.
///
/// 特定のプロセスがネイティブウィンドウを所有していることを明示する根拠。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeOwnershipProof {
    pub method: NativeOwnershipMethod,
    /// Pid the OS attributes the window to. Core refuses when this does
    /// not equal the caller-supplied pid.
    ///
    /// OS がウィンドウの所有者とする PID。呼び出し元の
    /// 指定する PID と一致しない場合、コアは処理を拒否する。
    pub owner_pid: i64,
    pub detail: Option<String>,
}

/// Native window metadata used for exact CDP-window correlation.
///
/// ネイティブウィンドウと CDP ウィンドウを厳密に対応付けるためのメタデータ。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeWindowInfo {
    pub pid: i64,
    pub window_id: u64,
    pub title: String,
    /// Bounds normalized to CDP's coordinate space — see [`Rect`].
    ///
    /// CDP の座標系に正規化した境界。[`Rect`] を参照。
    pub bounds: Rect,
    /// Whether the platform can attest that `bounds` are complete and in
    /// the normalized coordinate space. False forces title-only,
    /// read-only correlation even if the numeric values happen to match.
    ///
    /// プラットフォームが `bounds` の完全性と正規化済みの座標系であることを確認できるか。
    /// 偽の場合は、数値がたまたま合っても、タイトルだけで照合して読み取り専用に制限する。
    pub geometry_exact: bool,
    pub ownership: NativeOwnershipProof,
}

/// How a platform adapter proved that a loopback DevTools endpoint is
/// owned by the target browser process (and not an unrelated listener).
///
/// ループバック上の DevTools エンドポイントを対象のブラウザープロセスが所有し、
/// 無関係なリスナーではないことを、プラットフォームアダプターが確かめた方法。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndpointOwnershipMethod {
    /// The listening loopback socket's owning pid was resolved via the
    /// OS socket table and matches the browser pid (or a child of it).
    ///
    /// ループバックで待ち受けるソケットの所有 PID を OS のソケットテーブルで
    /// 特定し、ブラウザーの PID またはその子プロセスの PID と一致した。
    ListeningSocketPid,
    /// The port was read from the profile's `DevToolsActivePorts` file
    /// belonging to the browser's own user-data dir.
    ///
    /// ブラウザー自身のユーザーデータディレクトリにあるプロファイル
    /// の `DevToolsActivePorts` ファイルからポートを読み取った。
    DevtoolsActivePortsFile,
    /// The driver itself launched the browser with the debugging port,
    /// so ownership is known by construction.
    ///
    /// ドライバー自身がデバッグポートを指定してブラウザーを起動した
    /// ので、どのプロセスのものかは起動方法から確定している。
    SpawnedByDriver,
    /// Some other platform-attested mechanism (documented in `detail`).
    ///
    /// プラットフォームで確認できるその他の方法。`detail` に記載する。
    PlatformAttested,
}

/// Explicit proof of DevTools-endpoint ownership.
///
/// DevTools エンドポイントの所有者を明示する根拠。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EndpointOwnershipProof {
    pub method: EndpointOwnershipMethod,
    /// Stable process identity the platform attributed the endpoint to. For a
    /// platform-proven browser process tree this is the authorized tree root;
    /// `listener_pid` may retain the exact child socket owner. Core refuses
    /// with `browser_endpoint_owner_mismatch` when this does not equal the
    /// target pid.
    ///
    /// プラットフォームがエンドポイントの帰属先とした安定したプロセスの
    /// 識別情報。プラットフォームで確認したブラウザーのプロセスツリーでは、
    /// 承認済みのツリーのルートがこれに当たる。`listener_pid` には、ソケットを
    /// 実際に所有する子プロセスを別途記録できる。ここでの PID が対象の PID と
    /// 一致しない場合、コアは `browser_endpoint_owner_mismatch` で処理を拒否する。
    pub owner_pid: i64,
    /// Exact process that owned the listening socket when the platform can
    /// prove it separately from the stable authorization root. Isolated
    /// browser launch uses this to follow a promoted runtime process without
    /// weakening later endpoint authorization to exact-listener equality.
    ///
    /// 待受ソケットを実際に所有していたプロセス。安定した承認の基準となるルートと
    /// は別に、プラットフォームで確認できる場合に保持する。分離したブラウザーの
    /// 起動時に使い、後から行うエンドポイントの承認を単なるリスナーの一致に
    /// まで緩めることなく、実行主体になったプロセスを追跡できるようにする。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listener_pid: Option<i64>,
    pub detail: Option<String>,
}

/// A discovered, owned DevTools browser endpoint. `ws_url` must be a
/// loopback `ws://` URL — core validates this before connecting.
///
/// 検出され、所有者を確認できた DevTools のブラウザーエンドポイント。`ws_url` は
/// ループバックの `ws://` URL でなければならず、コアが接続前に検証する。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OwnedEndpoint {
    /// Browser-level WebSocket URL, e.g.
    /// `ws://127.0.0.1:9222/devtools/browser/<uuid>`.
    ///
    /// ブラウザーレベルの WebSocket URL。例は `ws://127.0.0.1:9222/devtools/browser/<uuid>`。
    pub ws_url: String,
    pub http_port: Option<u16>,
    pub ownership: EndpointOwnershipProof,
}

/// A point-in-time identity fingerprint for a process. Used to detect
/// pid reuse between binding and mutation.
///
/// ある時点でのプロセスの識別情報。バインドしてから状態を
/// 変更するまでに PID が再利用されたことを検出する。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessFingerprint {
    pub pid: i64,
    /// OS process start time in platform-native ticks/units. The unit is
    /// opaque to core — only equality matters.
    ///
    /// OS が報告するプロセスの開始時刻。各プラットフォーム固有のティックや単位で
    /// 表し、コアでは単位を解釈せず等しいかどうかだけを比較する。
    pub start_time: Option<u64>,
    /// Executable path when the platform can resolve it.
    ///
    /// プラットフォームで解決できた場合の実行ファイルのパス。
    pub executable: Option<String>,
}

impl ProcessFingerprint {
    /// Whether `other` plausibly identifies the same process instance.
    /// Any field known on both sides must match exactly; a field unknown
    /// on either side is not treated as a match signal, so two
    /// fingerprints that share only the pid still match ONLY if neither
    /// side ever learned a start time / executable. This is the
    /// conservative reading: a platform that can report start times will
    /// always report them, so a disagreement or a newly-missing value
    /// means the process identity can no longer be proven.
    ///
    /// `other` が同じプロセスのインスタンスを示していると判断できるか。双方で判明し
    /// ているフィールドはすべて完全に一致する必要がある。どちらか一方で不明な値は
    /// 一致の根拠にならず、PID だけが共通する二つの識別情報は、双方とも一度も
    /// 開始時刻や実行ファイルを把握していない場合に限って一致する。これは安全側の
    /// 解釈で、開始時刻を取得できるプラットフォームは毎回それを報告するため、
    /// 値の相違や、以前はあった値の欠落があれば、もはや同じプロセスと確認できない。
    ///
    /// 【補足】PID は OS がプロセス終了後に別プロセスへ再割り当てしうるため、PID だけで
    /// 「同じブラウザー」と判断すると、無関係なプロセスを操作してしまう危険がある。
    /// grant.rs（操作許可の記録）や reconnect.rs（再接続時の確認）がこの関数で同一性を確かめる。
    /// 判定手順:
    ///   1. PID が違えば不一致。
    ///   2. 開始時刻: 両方あり値が違う → 不一致。片方だけある → 不一致（情報が欠けた＝証明不能）。
    ///   3. 実行ファイル: 両方あり値が違う → 不一致。片方だけ不明なら判定材料にしない。
    ///   4. それ以外は一致。
    /// Rust 構文メモ: `match (&a, &b)` はタプルに対するパターンマッチで、`if a != b` はガード条件。
    /// `_ => {}` は「その他は何もしない」（Java の switch の default に相当）。
    pub fn matches(&self, other: &ProcessFingerprint) -> bool {
        if self.pid != other.pid {
            return false;
        }
        match (&self.start_time, &other.start_time) {
            (Some(a), Some(b)) if a != b => return false,
            (Some(_), None) | (None, Some(_)) => return false,
            _ => {}
        }
        match (&self.executable, &other.executable) {
            (Some(a), Some(b)) if a != b => return false,
            _ => {}
        }
        true
    }
}

/// How well a native window was correlated to a CDP target.
///
/// ネイティブウィンドウと CDP ターゲットの対応を、どの程度確かに判定できたか。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BindingQuality {
    /// Unique bounds correlation or an independently attested one-native /
    /// one-CDP-window cardinality proof. The only quality that permits mutation.
    ///
    /// 境界で一意に照合できたか、独立した根拠からネイティブ側と CDP 側にそれぞれウィンドウが
    /// 一つだけと確認できた状態。変更操作を許可するのは、この確度の場合だけである。
    Exact,
    /// Title-only correlation. Read-only: mutations are refused.
    ///
    /// タイトルだけが一致した状態。読み取り専用で、変更操作は拒否する。
    Heuristic,
}

// 【補足】単体テスト。`#[cfg(test)]` はテストビルド（`cargo test`）時だけコンパイルされる指定で、
// Java でいう src/test 側のクラスを同じファイル内に置く Rust の慣習。
// - rect_tolerance_is_inclusive: 許容差の境界値（ちょうど等しい／わずかに超える）を確認する。
// - fingerprint_*: PID 再利用の検出規則（ProcessFingerprint::matches）が安全側に倒れることを確認する。
// - endpoint_listener_pid_*: 新しく追加した `listener_pid` が旧形式 JSON と互換であることを確認する。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rect_tolerance_is_inclusive() {
        let a = Rect::new(0.0, 0.0, 800.0, 600.0);
        let b = Rect::new(8.0, 0.0, 800.0, 600.0);
        assert!(a.approx_eq(&b, 8.0), "diff exactly at tolerance matches");
        assert!(!a.approx_eq(&b, 7.9), "diff beyond tolerance refuses");
    }

    #[test]
    fn fingerprint_pid_reuse_is_detected() {
        let bound = ProcessFingerprint {
            pid: 100,
            start_time: Some(11111),
            executable: Some("/opt/chrome".into()),
        };
        let same = bound.clone();
        assert!(bound.matches(&same));

        // Same pid, different start time — classic pid reuse.
        // PID は同じだが開始時刻が異なる。典型的な PID の再利用である。
        let reused = ProcessFingerprint {
            start_time: Some(22222),
            ..bound.clone()
        };
        assert!(!bound.matches(&reused));

        // Start time became unknowable — identity can't be proven anymore.
        // 開始時刻が分からなくなったため、もう同じプロセスであることは証明できない。
        let degraded = ProcessFingerprint {
            start_time: None,
            ..bound.clone()
        };
        assert!(!bound.matches(&degraded));

        let other_pid = ProcessFingerprint {
            pid: 101,
            ..bound.clone()
        };
        assert!(!bound.matches(&other_pid));

        let other_exe = ProcessFingerprint {
            executable: Some("/opt/other".into()),
            ..bound
        };
        assert!(!bound.matches(&other_exe));
    }

    #[test]
    fn fingerprint_with_no_known_fields_matches_only_on_pid() {
        let a = ProcessFingerprint {
            pid: 5,
            start_time: None,
            executable: None,
        };
        let b = a.clone();
        assert!(a.matches(&b));
    }

    // 【補足】`listener_pid` を持たない旧形式の JSON も読めること（`#[serde(default)]`）、
    // None のときは JSON に出力されないこと（`skip_serializing_if`）、Some なら出力されることを検証する。
    // アダプターとコアのバージョンがずれても通信形式（wire format）が壊れないことを保証するため。
    #[test]
    fn endpoint_listener_pid_is_wire_compatible_and_optional() {
        let legacy = serde_json::json!({
            "method": "listening_socket_pid",
            "owner_pid": 42,
            "detail": "legacy proof"
        });
        let proof: EndpointOwnershipProof =
            serde_json::from_value(legacy).expect("deserialize legacy endpoint proof");
        assert_eq!(proof.owner_pid, 42);
        assert_eq!(proof.listener_pid, None);
        assert!(serde_json::to_value(&proof)
            .expect("serialize endpoint proof")
            .get("listener_pid")
            .is_none());

        let with_listener = EndpointOwnershipProof {
            listener_pid: Some(43),
            ..proof
        };
        assert_eq!(
            serde_json::to_value(with_listener).expect("serialize listener proof")["listener_pid"],
            43
        );
    }
}
