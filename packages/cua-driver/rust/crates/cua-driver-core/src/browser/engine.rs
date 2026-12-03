//! BrowserEngine — the semantic core behind the five browser tools.
//!
//! Owns the target/ref store, the CDP connection pool, and every
//! exact-or-refused decision. The platform adapter is consulted for OS
//! identity only; nothing here trusts a cached fact across a mutation
//! boundary — [`BrowserEngine::revalidate_for_mutation`] re-proves the
//! full chain (process fingerprint → native ownership/bounds → endpoint
//! ownership → CDP target type/window) before any input or navigation,
//! and [`BrowserEngine::frame_session_for_mutation`] additionally
//! re-proves the ref's frame/document identity (frame id + loader id,
//! and for OOPIFs the child target attached beneath the proven tab)
//! before the ref is touched.
//!
//! Snapshot composition (v2 DOM-ref slice):
//! - Shadow DOM is composed into the main-frame walk (`pierce: true`),
//!   skipping user-agent shadow roots.
//! - Same-process iframes are walked via `contentDocument` and their
//!   refs carry the child frame's identity from `Page.getFrameTree`.
//! - OOPIFs are reached only when `Target.setAutoAttach` capability-
//!   tests successfully on the tab's own session; child sessions are
//!   accepted solely from `Target.attachedToTarget` events scoped to
//!   that session (containment beneath the proven tab target).
//! - Whenever a frame's identity cannot be proven, its content is
//!   omitted from the snapshot — never guessed.
//!
//! BrowserEngine は、五つのブラウザーツールの挙動を定義するコア。
//!
//! ターゲットと参照のストア、CDP の接続プール、対象を厳密に確認できなければ拒否するすべての
//! 判定を所有する。プラットフォームアダプターに問い合わせるのは OS の識別情報だけで、変更操作を
//! またいでキャッシュ済みの事実を信用しない。[`BrowserEngine::revalidate_for_mutation`] は
//! 入力やナビゲーションの前に、プロセスの識別情報、ネイティブウィンドウの所有者と
//! 境界、エンドポイントの所有者、CDP ターゲットの種類とウィンドウという一連の根拠を
//! すべて確認し直す。さらに [`BrowserEngine::frame_session_for_mutation`] は、
//! 参照先に触る前にフレームと文書の識別情報（フレーム ID とローダー ID、
//! OOPIF の場合は確認済みタブ配下に接続した子ターゲット）を再検証する。
//!
//! v2 の DOM 参照で使うスナップショットの構成。
//! シャドウ DOM は `pierce: true` を指定してメインフレームの走査に
//! 組み込み、ユーザーエージェントのシャドウルートは除外する。
//! 同一プロセスの iframe は `contentDocument` を介して走査し、その
//! 参照には `Page.getFrameTree` で取得した子フレームの識別情報を含める。
//! OOPIF に到達できるのは、タブ自身のセッションで `Target.setAutoAttach` による機能検査が
//! 成功した場合だけである。そのセッションを対象とした `Target.attachedToTarget` イベントが
//! 通知した子セッションだけを受け付け、確認済みタブのターゲット配下に限定する。
//! フレームの識別情報を証明できなければ、その内容を
//! スナップショットから除外し、推測で補わない。

// 【補足】このファイルの役割: ブラウザー操作ツール群（tools.rs で登録）の中核ロジック `BrowserEngine`。
// - 生成: 各 OS クレート（platform-macos/src/tools/mod.rs 等）が `BrowserEngine::new(platform)` で 1 つ作り、
//   tools.rs の `register_browser_tools()` に渡す。ツールのハンドラーは engine の各メソッドを呼ぶ。
// - 主な流れ（エージェントがブラウザーを操作するとき）:
//   1) `bind_native(pid, window_id)` でネイティブウィンドウと CDP のタブを厳密に対応付け、ターゲット ID を発行
//   2) `snapshot_tab` / `snapshot_tab_semantic` でページの DOM / アクセシビリティツリーを取得し、操作対象の参照（ref）を発行
//   3) クリック・入力など変更操作の前に `revalidate_for_mutation` と `frame_session_for_mutation` で
//      「まだ同じプロセス・同じウィンドウ・同じタブ・同じ文書か」を全て再確認する
//   4) `lock_mutation` で同じタブへの同時操作を直列化してから CDP コマンドを送る
// - 「推測しない（never guessed）」が設計の基本方針。確認できないものは拒否（BrowserRefusal）として返す。
//   誤ったタブ・ウィンドウに入力してしまう事故（ユーザーの別作業を壊す等）を防ぐため。
// - 用語: OOPIF = Out-Of-Process iframe（別プロセスで描画される iframe。CDP では別ターゲット・別セッションになる）、
//   loader id = 文書の読み込みごとに変わる ID（ナビゲーションで別の文書になったことを検出できる）。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::session::register_scoped_session_end_hook;

use super::binding::{
    cardinality_exact_candidate, correlate, selected_tab_target_id, BindingOutcome,
    CdpWindowCandidate,
};
use super::cdp_ws::{CdpConnection, CdpPool};
use super::grant::{ExistingProfileGrant, ExistingProfileGrants, GrantLookup};
use super::mutation::{MutationGates, MutationKey};
use super::platform::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserPlatform, BrowserVisualAction,
    BrowserVisualActionKind,
};
use super::prepare::ManagedBrowsers;
use super::reconnect::ReconnectGates;
use super::refusal::{BrowserRefusal, BrowserRefusalCode};
use super::semantic::{
    build_dom_index, build_layout_index, compose_accessibility_tree, parse_viewport,
    OmissionCounts, SemanticDocument, SemanticNode, DEFAULT_SEMANTIC_NODE_BUDGET,
    SEMANTIC_COMPUTED_STYLES,
};
use super::store::{
    format_ref, BrowserStore, FrameIdentity, FrameKind, FrameRef, RefEntry, SemanticContinuation,
    SnapshotRecord, TabRecord, TargetRecord,
};
use super::types::{
    BindingQuality, BrowserClassification, BrowserEngineFamily, NativeWindowInfo, OwnedEndpoint,
    Rect,
};

/// Bounds tolerance (device pixels) for native ↔ CDP window correlation.
/// Absorbs window-shadow and DIP-rounding differences.
///
/// ネイティブウィンドウと CDP ウィンドウを対応付ける際の境界の許容差。
/// 単位はデバイスピクセルで、ウィンドウの影と DIP の丸めによるずれを吸収する。
pub const BOUNDS_TOLERANCE_PX: f64 = 8.0;

/// Cap on refs minted per snapshot — keeps snapshots bounded on
/// pathological pages. The truncation is reported in the tool output.
///
/// スナップショット一つで発行する参照数の上限。極端に要素が多いページでも
/// スナップショットの大きさを抑えられる。打ち切った場合はツールの出力で知らせる。
pub const MAX_REFS_PER_SNAPSHOT: usize = 300;
/// Hard cap for decoded tab screenshots returned through MCP. This bounds a
/// compromised or malformed endpoint before its response reaches consumers.
///
/// MCP が返す、デコード後のタブのスクリーンショットに設ける厳格な上限。不正または
/// 侵害されたエンドポイントからの応答を、利用者に届く前にこの範囲に制限する。
const MAX_BROWSER_SCREENSHOT_BYTES: usize = 16 * 1024 * 1024;

// 【補足】エンジン本体の状態。
// - platform: OS 依存処理（platform.rs の BrowserPlatform 実装）
// - store: 発行したターゲット・タブ・参照の記録（store.rs）
// - pool: CDP WebSocket 接続のプール（cdp_ws.rs）。同じエンドポイントへの接続を共有する
// - managed_browsers: ドライバーが自分で起動した分離ブラウザーの管理（prepare.rs）
// - existing_profile_grants: 本人のプロファイルへの接続許可（grant.rs）
// - approval_broker / protected_resource_ownership: 保護リソースへの同意取得と所有管理（crate::consent）
// - mutation_gates / reconnect_gates: タブ単位の変更操作ロック、再接続の直列化
// - session_end_hook: セッション終了時の後片付けフックの登録（drop 時に登録解除される）
pub struct BrowserEngine {
    pub(crate) platform: Arc<dyn BrowserPlatform>,
    pub(crate) store: BrowserStore,
    pub(crate) pool: CdpPool,
    pub(crate) managed_browsers: ManagedBrowsers,
    pub(crate) existing_profile_grants: ExistingProfileGrants,
    pub(crate) approval_broker: Arc<crate::consent::ApprovalBroker>,
    pub(crate) protected_resource_ownership: Arc<crate::consent::ProtectedResourceOwnershipStore>,
    mutation_gates: MutationGates,
    reconnect_gates: ReconnectGates,
    session_end_hook: Mutex<Option<crate::session::SessionEndHookRegistration>>,
}

fn refuse(code: BrowserRefusalCode, msg: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, msg)
}

// 【補足】セッションの権限マニフェスト（どのオリジンの操作を許すかの宣言）に照らして、
// 現在のトップレベル URL を操作してよいか判定する。マニフェストが無ければ安全側で拒否する。
fn authorize_live_browser_origin(
    manifest: Option<&crate::session_manifest::SessionManifest>,
    live_url: &str,
) -> Result<(), BrowserRefusal> {
    let manifest = manifest.ok_or_else(|| {
        refuse(
            BrowserRefusalCode::BrowserOriginOutsideScope,
            "the capability manifest is unavailable",
        )
    })?;
    manifest
        .authorize_browser_url(live_url)
        .map_err(|error| refuse(BrowserRefusalCode::BrowserOriginOutsideScope, error))
}

// 【補足】保護された同意（protected consent）の範囲キーとして使う「オリジン文字列」を作る。
// 例: `https://example.com/a?b` → `https://example.com`。about:blank はそのまま。
// file: / data: のようにオリジンが "null" になるものは `file:sha256:<URL のハッシュ>` の形にする（下の英語コメント参照）。
fn protected_live_origin_scope(raw: &str) -> Result<String, BrowserRefusal> {
    if raw.trim() == "about:blank" {
        return Ok("about:blank".to_owned());
    }
    let parsed = url::Url::parse(raw).map_err(|_| {
        refuse(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the live top-level browser URL is invalid",
        )
    })?;
    let origin = parsed.origin().ascii_serialization();
    if origin != "null" {
        return Ok(origin);
    }

    // Opaque origins (for example file: and data:) cannot safely share one
    // generic "null" grant. Bind them to a one-way document digest without
    // sending the full path/query/fragment to the consent provider.
    // file: や data: などの不透明なオリジンに対する許可を、一律に「null」として
    // 共有するのは安全でない。文書の一方向ダイジェストに結び付け、パス、
    // クエリー、フラグメントの全体が同意プロバイダーに送られないようにする。
    let digest = Sha256::digest(raw.as_bytes());
    let digest = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!("{}:sha256:{digest}", parsed.scheme()))
}

// 【補足】通信・プロトコル上の失敗を「経路が使えない（BrowserRouteUnavailable）」拒否に変換するヘルパー。
fn route_err(context: &str, err: impl std::fmt::Display) -> BrowserRefusal {
    refuse(
        BrowserRefusalCode::BrowserRouteUnavailable,
        format!("{context}: {err}"),
    )
}

// 【補足】CDP で操作できないブラウザー（Firefox = Gecko、Safari = WebKit 等）に対する拒否結果を作る。
// detail に必要なプロトコルや制約の種類を機械可読な形で入れ、エージェントが理由を判断できるようにする。
pub(super) fn unsupported_engine_refusal(
    classification: &BrowserClassification,
    operation: &'static str,
) -> BrowserRefusal {
    let (message, protocol, limitation) = match classification.engine {
        BrowserEngineFamily::Gecko => (
            "Firefox browser tools require a WebDriver BiDi or Remote Agent route; attaching to an ordinary running profile is not supported",
            "webdriver_bidi",
            "remote_agent_requires_launch_time_enablement",
        ),
        BrowserEngineFamily::Webkit => (
            "Safari browser tools require a WebKit-native automation route; Safari does not expose an attachable CDP endpoint for an ordinary running profile",
            "webkit_automation",
            "no_attachable_runtime_endpoint",
        ),
        BrowserEngineFamily::Chromium => (
            "this Chromium-family browser does not expose a supported CDP route",
            "cdp",
            "cdp_unavailable",
        ),
        BrowserEngineFamily::Unknown => (
            "this browser engine has no supported typed browser route",
            "unknown",
            "engine_route_unavailable",
        ),
    };
    BrowserRefusal::new(BrowserRefusalCode::BrowserRouteUnavailable, message).with_detail(json!({
        "operation": operation,
        "engine_family": classification.engine,
        "product": classification.product_kind,
        "required_protocol": protocol,
        "limitation": limitation,
    }))
}

/// Everything revalidation proves before a mutation proceeds. The
/// `record`/`tab` evidence rides along for future callers even though
/// the v1 tools only need the attached connection.
///
/// 変更を進める前に再検証で確認できた事柄の一式。v1 のツールが使うのは接続済みの
/// コネクションだけだが、将来の利用のため `record` と `tab` の根拠も一緒に持つ。
#[allow(dead_code)]
pub(crate) struct ValidatedTab {
    pub conn: Arc<CdpConnection>,
    pub record: TargetRecord,
    pub tab: TabRecord,
    /// Live native metadata from this mutation's revalidation, rather than
    /// the bind-time geometry retained in `record`.
    ///
    /// `record` が保持するバインド時の位置情報の代わりに、今回の
    /// 変更操作の再検証で取得した現在のネイティブメタデータを使う。
    pub native: NativeWindowInfo,
    /// Flattened CDP session id attached to the tab's target.
    ///
    /// タブのターゲットへフラットモードで接続した CDP セッションの ID。
    pub cdp_session: String,
}

// 【補足】ページ内（ビューポート）の座標を画面座標に変換する。エージェントのカーソル表示
// （visualize_browser_action）用で、入力の送信には使わない。
// 計算: 画面 X = ウィンドウ左端 + (ウィンドウ幅 − ビューポート幅)/2 + viewport_x、
//       画面 Y = ウィンドウ上端 + (ウィンドウ高 − ビューポート高) + viewport_y（上部のタブ・アドレスバー分をずらす）。
// 座標が範囲外・非有限・計算が不自然な場合は None（表示しない）を返す。
fn viewport_point_to_screen(
    native: Rect,
    metrics: &Value,
    viewport_x: f64,
    viewport_y: f64,
) -> Option<(f64, f64)> {
    if !viewport_x.is_finite() || !viewport_y.is_finite() {
        return None;
    }
    let viewport = metrics
        .get("cssVisualViewport")
        .or_else(|| metrics.get("cssLayoutViewport"))?;
    let width = viewport.get("clientWidth")?.as_f64()?;
    let height = viewport.get("clientHeight")?.as_f64()?;
    if !width.is_finite()
        || !height.is_finite()
        || width <= 0.0
        || height <= 0.0
        || viewport_x < 0.0
        || viewport_y < 0.0
        || viewport_x > width
        || viewport_y > height
    {
        return None;
    }

    // CDP viewport coordinates and native/CDP window bounds are all DIPs.
    // Chromium centers the content viewport horizontally and places its
    // browser chrome above it. A negative inset means the geometry is not
    // trustworthy enough for visual feedback, so skip rather than mislead.
    // CDP のビューポート座標とネイティブまたは CDP のウィンドウ境界は、
    // すべて DIP 単位である。Chromium はコンテンツのビューポートを水平方向に
    // 中央揃えし、ブラウザーの操作部分をその上に配置する。余白が負なら表示の
    // 根拠として位置情報の信頼性が足りないため、誤った位置を示さず表示を省く。
    let horizontal_inset = (native.width - width) / 2.0;
    let top_inset = native.height - height;
    if !horizontal_inset.is_finite()
        || !top_inset.is_finite()
        || horizontal_inset < -1.0
        || top_inset < -1.0
    {
        return None;
    }
    Some((
        native.x + horizontal_inset.max(0.0) + viewport_x,
        native.y + top_inset.max(0.0) + viewport_y,
    ))
}

/// Whether a CDP error is Chromium's "method not implemented" shape.
/// Everything else stays a hard failure — a transient error must never
/// be misread as a capability gap.
///
/// CDP エラーが Chromium の「メソッド未実装」の形式かどうか。それ以外は通常の
/// 失敗として扱う。一時的なエラーを機能がないことと取り違えてはならない。
fn is_method_unsupported(error: &anyhow::Error) -> bool {
    error.to_string().contains("(-32601)")
}

// 【補足】以下 3 つは DOM.getDocument の失敗を分類する関数。巨大・深すぎる DOM でシリアライズに失敗した場合や
// タイムアウトした場合は、取得する深さ（depth）を浅くして再試行する「フォールバック」の対象になる
// （semantic_document() で使用）。それ以外のエラーは本物の失敗として扱う。
fn is_semantic_document_size_error(error: &anyhow::Error) -> bool {
    let message = error.to_string().to_ascii_lowercase();
    [
        "maximum depth",
        "object reference chain is too long",
        "message is too large",
        "serialization",
    ]
    .iter()
    .any(|needle| message.contains(needle))
}

fn is_semantic_document_fallback_error(error: &anyhow::Error) -> bool {
    if is_semantic_document_size_error(error) {
        return true;
    }
    is_semantic_document_timeout_error(error)
}

fn is_semantic_document_timeout_error(error: &anyhow::Error) -> bool {
    let message = error.to_string().to_ascii_lowercase();
    message.contains("cdp dom.getdocument timed out after")
}

// 【補足】DOM 取得のフォールバック用の深さの候補（大きい順に試す）。タイムアウト時はより浅い候補から始める。
// HYDRATION 系は、浅く取得して子が欠けたノードを後から追加取得（hydrate）する際の深さと回数上限。
// SCAN_NODES は欠けたノードを探す走査の上限ノード数（巨大ページで走査が終わらないのを防ぐ）。
const SEMANTIC_DOM_FALLBACK_DEPTHS: &[i64] = &[256, 128, 64, 32, 16, 8, 4, 2, 1];
const SEMANTIC_DOM_TIMEOUT_FALLBACK_DEPTHS: &[i64] = &[8, 4, 2, 1];
const SEMANTIC_DOM_HYDRATION_DEPTH: i64 = 8;
const MAX_SEMANTIC_DOM_HYDRATION_CALLS: usize = 64;
const MAX_SEMANTIC_DOM_SCAN_NODES: usize = 50_000;

// 【補足】scan_dom_coverage の走査結果。truncated = 子が省略されたノードの backendNodeId 一覧、
// visited_nodes = 訪問ノード数、budget_exhausted = 上限に達して走査を打ち切ったか。
#[derive(Default)]
struct DomCoverageScan {
    truncated: Vec<i64>,
    visited_nodes: usize,
    budget_exhausted: bool,
}

// 【補足】DOM.getDocument の JSON を再帰的に走査し、`childNodeCount`（本来の子の数）より `children`
// （実際に含まれる子）が少ないノード＝深さ制限で切り詰められたノードを集める。後で追加取得する対象になる。
fn scan_dom_coverage(value: &Value, scan: &mut DomCoverageScan) {
    if scan.budget_exhausted {
        return;
    }
    match value {
        Value::Array(values) => {
            for value in values {
                scan_dom_coverage(value, scan);
            }
        }
        Value::Object(object) => {
            if object.contains_key("nodeType") {
                scan.visited_nodes += 1;
                if scan.visited_nodes > MAX_SEMANTIC_DOM_SCAN_NODES {
                    scan.budget_exhausted = true;
                    return;
                }
                let expected = object
                    .get("childNodeCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let present = object
                    .get("children")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                if expected > present {
                    if let Some(backend_node_id) =
                        object.get("backendNodeId").and_then(Value::as_i64)
                    {
                        scan.truncated.push(backend_node_id);
                    }
                }
            }
            for value in object.values() {
                scan_dom_coverage(value, scan);
            }
        }
        _ => {}
    }
}

// 【補足】JSON ツリー内で backendNodeId が一致するノードを、追加取得した完全なノードで置き換える。
// 置き換えに成功したら true。`any` は最初に true になった時点で走査を止める。
fn replace_dom_node(value: &mut Value, backend_node_id: i64, replacement: &Value) -> bool {
    match value {
        Value::Array(values) => values
            .iter_mut()
            .any(|value| replace_dom_node(value, backend_node_id, replacement)),
        Value::Object(object) => {
            if object.get("backendNodeId").and_then(Value::as_i64) == Some(backend_node_id) {
                *value = replacement.clone();
                return true;
            }
            object
                .values_mut()
                .any(|value| replace_dom_node(value, backend_node_id, replacement))
        }
        _ => false,
    }
}

/// Result of one tab snapshot: minted refs plus what was (and was not)
/// composable.
///
/// 一つのタブのスナップショット結果。発行した参照に
/// 加え、組み込めた内容と組み込めなかった内容を示す。
pub(crate) struct SnapshotOutcome {
    pub snapshot_id: u64,
    pub url: String,
    pub refs: Vec<(String, RefEntry)>,
    pub truncated: bool,
    pub oopif: OopifStatus,
}

// 【補足】セマンティック（アクセシビリティ寄り）スナップショットで一覧に出す参照。external は `p<snapshot>:<index>` 形式の外部向け ref。
pub(crate) struct SemanticListedRef {
    pub external: String,
    pub node: SemanticNode,
}

// 【補足】snapshot_tab_semantic() の結果。outline はページ構造のテキスト表現、refs は操作可能な要素、
// content_refs は本文などの内容要素、complete=false のときは continuation（続きを取得するためのトークン）が付く。
// omissions は予算や可視性などで省略したノード数の内訳。
pub(crate) struct SemanticSnapshotOutcome {
    pub snapshot_id: u64,
    pub url: String,
    pub title: String,
    pub outline: String,
    pub refs: Vec<SemanticListedRef>,
    pub content_refs: Vec<SemanticListedRef>,
    pub complete: bool,
    pub scope: &'static str,
    pub selected_nodes: usize,
    pub total_nodes: usize,
    pub omissions: OmissionCounts,
    pub continuation: Option<String>,
    pub oopif: OopifStatus,
}

// 【補足】タブのスクリーンショット結果。画像ピクセルと CSS 座標の比率（pixel_to_css_scale_*）を持たせ、
// エージェントが画像上の位置を CSS 座標に換算できるようにする。
pub(crate) struct BrowserTabScreenshot {
    pub data_base64: String,
    pub width: u32,
    pub height: u32,
    pub viewport_css_width: f64,
    pub viewport_css_height: f64,
    pub pixel_to_css_scale_x: f64,
    pub pixel_to_css_scale_y: f64,
}

#[derive(Debug, Clone, Copy)]
struct BrowserScreenshotViewport {
    page_x: f64,
    page_y: f64,
    width: f64,
    height: f64,
}

// 【補足】Page.getLayoutMetrics の結果から可視ビューポート（スクロール位置と大きさ）を取り出し、検証する。
// 値の欠落・非有限値・負のオフセット・0 以下のサイズは不正な応答として拒否する。
fn browser_screenshot_viewport(
    metrics: &Value,
) -> Result<BrowserScreenshotViewport, BrowserRefusal> {
    let viewport = metrics
        .get("cssVisualViewport")
        .or_else(|| metrics.get("visualViewport"))
        .ok_or_else(|| {
            route_err(
                "Page.getLayoutMetrics returned malformed data",
                "missing visual viewport metrics",
            )
        })?;
    let number = |field: &str| {
        viewport
            .get(field)
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
            .ok_or_else(|| {
                route_err(
                    "Page.getLayoutMetrics returned malformed data",
                    format!("missing or non-finite visual viewport field {field}"),
                )
            })
    };
    let page_x = number("pageX")?;
    let page_y = number("pageY")?;
    let width = number("clientWidth")?;
    let height = number("clientHeight")?;
    if page_x < 0.0 || page_y < 0.0 {
        return Err(route_err(
            "Page.getLayoutMetrics returned malformed data",
            "visual viewport page offsets must be non-negative",
        ));
    }
    if width <= 0.0 || height <= 0.0 {
        return Err(route_err(
            "Page.getLayoutMetrics returned malformed data",
            "visual viewport dimensions must be positive",
        ));
    }
    Ok(BrowserScreenshotViewport {
        page_x,
        page_y,
        width,
        height,
    })
}

/// Whether OOPIF content could be composed into the snapshot.
///
/// OOPIF の内容をスナップショットに組み込めたかどうか。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OopifStatus {
    /// Capability proven; `n` child frames were snapshotted beneath the
    /// tab's own session.
    ///
    /// 機能が利用可能と確認でき、タブ自身のセッション配下に
    /// ある `n` 個の子フレームをスナップショットに収録した。
    Attached(usize),
    /// The capability (auto-attach and/or frame-tree identity) could
    /// not be proven — OOPIF content was omitted, not guessed.
    ///
    /// 自動接続またはフレームツリーの識別情報、あるいはその両方について
    /// 機能を裏付けられなかった。OOPIF の内容は推測せず除外した。
    Unsupported,
}

impl OopifStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Attached(_) => "attached",
            Self::Unsupported => "unsupported",
        }
    }

    pub fn frames(&self) -> usize {
        match self {
            Self::Attached(n) => *n,
            Self::Unsupported => 0,
        }
    }
}

/// One CDP session's local frame tree: frame id → loader id. OOPIF
/// children live in their own sessions and do NOT appear here — each
/// session proves exactly its own frames.
///
/// 一つの CDP セッションのローカルフレームツリーで、フレーム ID と
/// ローダー ID を対応付ける。OOPIF の子はそれぞれ独自のセッションに存在し、
/// ここには現れない。各セッションが確認するのは自身のフレームだけである。
pub(crate) struct LocalFrameTree {
    main_frame_id: String,
    frames: HashMap<String, String>,
}

impl LocalFrameTree {
    fn main_identity(&self) -> FrameIdentity {
        FrameIdentity {
            frame_id: self.main_frame_id.clone(),
            loader_id: self.frames[&self.main_frame_id].clone(),
        }
    }

    fn identity_of(&self, frame_id: &str) -> Option<FrameIdentity> {
        self.frames.get(frame_id).map(|loader_id| FrameIdentity {
            frame_id: frame_id.to_owned(),
            loader_id: loader_id.clone(),
        })
    }

    /// Whether a snapshot-time identity still names a live document.
    ///
    /// スナップショット時点の識別情報が、現在も存在する同じ文書を指すかどうか。
    fn proves(&self, identity: &FrameIdentity) -> bool {
        self.frames.get(&identity.frame_id) == Some(&identity.loader_id)
    }

    // 【補足】全フレームの識別情報を返す。`sort_by_key(... != main)` で false（＝メインフレーム）が先頭に来る。
    fn identities(&self) -> Vec<FrameIdentity> {
        let mut identities = self
            .frames
            .iter()
            .map(|(frame_id, loader_id)| FrameIdentity {
                frame_id: frame_id.clone(),
                loader_id: loader_id.clone(),
            })
            .collect::<Vec<_>>();
        identities.sort_by_key(|identity| identity.frame_id != self.main_frame_id);
        identities
    }
}

/// Parse a `Page.getFrameTree` result. Frames missing an id or loader
/// id are omitted (their refs will be omitted / refused, never
/// guessed); a malformed root fails the whole parse.
///
/// `Page.getFrameTree` の結果を解析する。ID またはローダー ID が
/// ないフレームは除外し、その参照も除外するか拒否し、推測は
/// 行わない。ルートの形式が壊れていれば解析全体を失敗にする。
fn parse_frame_tree(v: &Value) -> Option<LocalFrameTree> {
    // 【補足】関数内関数。frameTree を再帰的にたどって frame id → loader id を登録する。
    // 子の解析失敗は `let _ =` で無視（その子だけ除外）し、ルートの失敗だけを全体の失敗にする。
    fn walk(node: &Value, frames: &mut HashMap<String, String>) -> Option<String> {
        let frame = node.get("frame")?;
        let id = frame.get("id").and_then(Value::as_str)?.to_owned();
        let loader = frame.get("loaderId").and_then(Value::as_str)?.to_owned();
        frames.insert(id.clone(), loader);
        if let Some(children) = node.get("childFrames").and_then(Value::as_array) {
            for child in children {
                let _ = walk(child, frames);
            }
        }
        Some(id)
    }
    let mut frames = HashMap::new();
    let main_frame_id = walk(v.get("frameTree")?, &mut frames)?;
    Some(LocalFrameTree {
        main_frame_id,
        frames,
    })
}

pub(crate) enum FrameTreeError {
    /// The endpoint does not implement `Page.getFrameTree` (embedded
    /// engines). Frame identity is unprovable; composition degrades to
    /// the v1 main-frame-only behavior.
    ///
    /// エンドポイントが `Page.getFrameTree` を実装していない（埋め込みエンジン）。
    /// フレーム識別情報が裏付けられないので、v1 と同じメインフレーム限定の構成に戻る。
    Unsupported,
    /// A real failure (transport, malformed reply).
    ///
    /// トランスポートの障害や応答の形式不正など、実際の失敗。
    Failed(anyhow::Error),
}

/// One OOPIF child target attached (flattened) beneath a tab session.
///
/// タブのセッション配下にフラットモードで接続した、一つの OOPIF 子ターゲット。
pub(crate) struct AttachedChildFrame {
    pub session_id: String,
    pub target_id: String,
    #[allow(dead_code)]
    pub url: String,
}

pub(crate) enum AttachError {
    /// `Target.setAutoAttach` is not implemented on this session.
    ///
    /// このセッションでは `Target.setAutoAttach` を実装していない。
    Unsupported,
    Failed(anyhow::Error),
}

impl BrowserEngine {
    /// Create the engine and wire session-end cleanup for the
    /// capability store. Platform crates call this once and register
    /// the five tools via `register_browser_tools`.
    ///
    /// エンジンを作り、セッションの終了時に権限ストアを片付ける処理を登録する。プラットフォーム別の
    /// クレートはこれを1回呼び、`register_browser_tools` 経由で五つのツールを登録する。
    pub fn new(platform: Arc<dyn BrowserPlatform>) -> Arc<Self> {
        Self::new_with_runtime_services(
            platform,
            Arc::new(crate::consent::ApprovalBroker::unavailable()),
            Arc::new(crate::consent::ProtectedResourceOwnershipStore::default()),
        )
    }

    /// Create an engine with a provider installed by a trusted embedding host
    /// or platform adapter. Ordinary MCP/CLI callers cannot register or replace
    /// this provider after daemon startup.
    ///
    /// 信頼された埋め込みホストまたはプラットフォームアダプターが設定した
    /// プロバイダーを使ってエンジンを作る。通常の MCP や CLI の呼び出し元は、
    /// デーモンの起動後にこのプロバイダーを登録したり入れ替えたりできない。
    pub fn new_with_protected_consent_provider(
        platform: Arc<dyn BrowserPlatform>,
        provider: Option<Arc<dyn crate::consent::ProtectedConsentProvider>>,
    ) -> Arc<Self> {
        Self::new_with_runtime_services(
            platform,
            Arc::new(crate::consent::ApprovalBroker::new(provider)),
            Arc::new(crate::consent::ProtectedResourceOwnershipStore::default()),
        )
    }

    /// Create an engine using the runtime-owned broker shared by every
    /// protected resource adapter.
    ///
    /// 保護対象リソースのすべてのアダプターが共有する、
    /// ランタイム所有の仲介機構を使用してエンジンを作る。
    pub fn new_with_approval_broker(
        platform: Arc<dyn BrowserPlatform>,
        approval_broker: Arc<crate::consent::ApprovalBroker>,
    ) -> Arc<Self> {
        Self::new_with_runtime_services(
            platform,
            approval_broker,
            Arc::new(crate::consent::ProtectedResourceOwnershipStore::default()),
        )
    }

    // 【補足】全コンストラクターが最終的に呼ぶ本体。
    // 1) 各ストア・プールを初期化して Arc に包む
    // 2) セッション終了フックを登録する。フックは `Weak`（弱参照）でエンジンを持つので、エンジンが破棄されていれば何もしない
    //    （Arc の循環参照によるメモリリークを避けるため）
    // 3) フック内容: そのセッションのターゲット・参照を消し、起動した分離ブラウザーを片付け、既存プロファイル許可を破棄して
    //    CDP 接続を解放し、保護された同意を取り消す。非同期の解放処理は tokio ランタイムがあれば別タスクで実行する
    pub fn new_with_runtime_services(
        platform: Arc<dyn BrowserPlatform>,
        approval_broker: Arc<crate::consent::ApprovalBroker>,
        protected_resource_ownership: Arc<crate::consent::ProtectedResourceOwnershipStore>,
    ) -> Arc<Self> {
        let engine = Arc::new(Self {
            platform,
            store: BrowserStore::new(),
            pool: CdpPool::new(),
            managed_browsers: Default::default(),
            existing_profile_grants: ExistingProfileGrants::new(),
            approval_broker,
            protected_resource_ownership,
            mutation_gates: MutationGates::new(),
            reconnect_gates: ReconnectGates::new(),
            session_end_hook: Mutex::new(None),
        });
        let weak: Weak<Self> = Arc::downgrade(&engine);
        let registration = register_scoped_session_end_hook(move |session_id| {
            if let Some(engine) = weak.upgrade() {
                engine.store.remove_session(session_id);
                engine.cleanup_prepared_session(session_id);
                for grant in engine.existing_profile_grants.remove_session(session_id) {
                    engine.pool.release_claim_marker(&grant.endpoint_ws_url);
                    if let Some(protected) = grant.protected_consent.as_ref() {
                        protected.revoke();
                    }
                    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                        let engine = engine.clone();
                        runtime.spawn(async move {
                            engine
                                .pool
                                .release_existing(&grant.endpoint_ws_url, grant.generation)
                                .await;
                            if let Some(protected) = grant.protected_consent.as_ref() {
                                engine.approval_broker.revoke(protected).await;
                            }
                        });
                    }
                }
            }
        });
        *engine.session_end_hook.lock().unwrap() = Some(registration);
        engine
    }

    // ── Endpoint / CDP plumbing ─────────────────────────────────────────
    // エンドポイントと CDP 接続の内部処理。

    // 【補足】既存プロファイルの許可を取得する。期限切れなら CDP 接続と同意を片付けたうえで
    // 「同意が必要（BrowserConsentRequired）」として拒否し、エージェントに再承認を促す。
    pub(crate) async fn existing_profile_grant(
        &self,
        session: &str,
        transport_session: Option<&str>,
        pid: i64,
    ) -> Result<Option<ExistingProfileGrant>, BrowserRefusal> {
        match self
            .existing_profile_grants
            .lookup(session, transport_session, pid)
        {
            GrantLookup::Missing => Ok(None),
            GrantLookup::Live(grant) => Ok(Some(grant)),
            GrantLookup::Expired(grant) => {
                self.pool.release_claim_marker(&grant.endpoint_ws_url);
                self.pool
                    .release_existing(&grant.endpoint_ws_url, grant.generation)
                    .await;
                if let Some(protected) = grant.protected_consent.as_ref() {
                    self.approval_broker.revoke(protected).await;
                }
                Err(refuse(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "the existing-profile grant expired; approve this attachment again",
                ))
            }
        }
    }

    // 【補足】許可を明示的に取り消し、関連する CDP 接続と保護された同意も解放する。
    pub(crate) async fn revoke_existing_profile_grant(
        &self,
        session: &str,
        transport_session: Option<&str>,
        pid: i64,
    ) {
        if let Some(grant) = self
            .existing_profile_grants
            .revoke(session, transport_session, pid)
        {
            self.pool.release_claim_marker(&grant.endpoint_ws_url);
            self.pool
                .release_existing(&grant.endpoint_ws_url, grant.generation)
                .await;
            if let Some(protected) = grant.protected_consent.as_ref() {
                self.approval_broker.revoke(protected).await;
            }
        }
    }

    // 【補足】プールから CDP 接続を取得する（無ければ新規接続）。失敗したら 1 回だけ作り直す。
    pub(crate) async fn connect(&self, ws_url: &str) -> Result<Arc<CdpConnection>, BrowserRefusal> {
        match self.pool.get(ws_url).await {
            Ok(conn) => Ok(conn),
            Err(first_err) => {
                // One redial after eviction covers a browser restart on
                // the same port; a second failure is a real refusal.
                // 接続をプールから取り除いた後、再接続を1回試すことで同じポートでの
                // ブラウザー再起動に対応する。2回目の失敗はそのまま拒否結果となる。
                self.pool.evict(ws_url).await;
                self.pool
                    .get(ws_url)
                    .await
                    .map_err(|_| route_err("cannot connect to owned DevTools endpoint", first_err))
            }
        }
    }

    // 【補足】本人の既存プロファイルへの CDP 接続を取得する。切断されていれば上限付きで再接続する。
    // 手順:
    //   1) 有効な許可を取得（無ければ同意が必要として拒否）。プールに現在の世代の接続があればそれを返す
    //   2) reconnect_gates で「再接続の代表（leader）」になる。同時に来た他の呼び出しは待たされ、
    //      ロック取得後に再確認して、代表が作った接続をそのまま使う（ブラウザーへの重複接続を防ぐ）
    //   3) 最大 32 秒・残り再接続回数の範囲でループ:
    //      a) 許可した時と同じ Chromium プロセスか（分類・フィンガープリント）を再確認。違えば許可を取り消して拒否
    //      b) エンドポイントを再検証し、所有 pid と WebSocket URL が許可時と一致するか確認
    //      c) 世代を進め（bump_generation）、古い世代で発行したターゲットを無効化してから再接続
    //      d) 500ms 以内に繋がらなければ、ブラウザーが「接続を許可しますか」プロンプトを出している可能性があるので
    //         handle_existing_profile_consent() で処理してから再接続の完了を待つ
    //   4) 回数・時間を使い切ったら許可を取り消し、再接続上限（BrowserReconnectExhausted）で拒否する
    // `tokio::select!` は複数の非同期処理のうち先に完了した方の分岐を実行する（Java の CompletableFuture.anyOf に近い）。
    async fn connect_existing_profile(
        &self,
        session: &str,
        transport_session: Option<&str>,
        pid: i64,
    ) -> Result<(Arc<CdpConnection>, ExistingProfileGrant), BrowserRefusal> {
        let grant = self
            .existing_profile_grant(session, transport_session, pid)
            .await?
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "no live existing-profile grant remains for this browser session",
                )
            })?;
        if let Ok(conn) = self
            .pool
            .get_existing(&grant.endpoint_ws_url, grant.generation)
            .await
        {
            return Ok((conn, grant));
        }

        // One leader owns endpoint reproof and bounded redial. Followers
        // re-check the generation after acquiring this gate and reuse its
        // socket rather than opening another browser-level connection.
        // 代表となる一つの処理が、エンドポイントの再検証と上限付きの再接続を
        // 担当する。後続の処理はこのガードを取得してから世代を確認し直し、
        // ブラウザーレベルの接続を別に開かず、そのソケットを再利用する。
        let _leader = self
            .reconnect_gates
            .lock(&grant.fingerprint, &grant.endpoint_ws_url)
            .await;
        let mut grant = self
            .existing_profile_grant(session, transport_session, pid)
            .await?
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "the existing-profile grant ended while reconnecting",
                )
            })?;
        if let Ok(conn) = self
            .pool
            .get_existing(&grant.endpoint_ws_url, grant.generation)
            .await
        {
            return Ok((conn, grant));
        }

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(32);
        let mut last_error = None;
        while tokio::time::Instant::now() < deadline && grant.reconnect_attempts_remaining > 0 {
            if grant.pid != pid || grant.browser != "chromium" {
                self.revoke_existing_profile_grant(session, transport_session, pid)
                    .await;
                return Err(refuse(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "the reconnect request no longer matches the approved browser identity",
                ));
            }
            let classification = self.platform.classify_browser(pid).await?;
            if !classification.supports_cdp
                || classification.engine != super::types::BrowserEngineFamily::Chromium
            {
                self.revoke_existing_profile_grant(session, transport_session, pid)
                    .await;
                return Err(refuse(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "the approved process is no longer a supported Chromium browser",
                ));
            }
            let fingerprint = self.platform.process_fingerprint(pid).await?;
            if !grant.fingerprint.matches(&fingerprint) {
                self.revoke_existing_profile_grant(session, transport_session, pid)
                    .await;
                return Err(refuse(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "the browser process changed; existing-profile attachment needs fresh approval",
                ));
            }
            let endpoint = self
                .platform
                .reprove_existing_profile_endpoint(pid, &grant.endpoint_ws_url)
                .await?
                .ok_or_else(|| {
                    refuse(
                        BrowserRefusalCode::BrowserRequiresSetup,
                        "the approved browser endpoint disappeared during reconnect",
                    )
                })?;
            if endpoint.ownership.owner_pid != pid {
                return Err(refuse(
                    BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                    "the reconnect endpoint is not owned by the approved browser process",
                ));
            }
            if endpoint.ws_url != grant.endpoint_ws_url {
                self.revoke_existing_profile_grant(session, transport_session, pid)
                    .await;
                return Err(refuse(
                    BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                    "the browser DevTools endpoint changed during reconnect",
                ));
            }

            let old_generation = grant.generation;
            let new_generation =
                self.existing_profile_grants
                    .bump_generation(session, transport_session, pid)?;
            self.store
                .invalidate_endpoint_generation(pid, old_generation);
            let attempt = super::grant::MAX_RECONNECT_ATTEMPTS
                .saturating_sub(grant.reconnect_attempts_remaining)
                .saturating_add(1);
            let mut reconnect = Box::pin(self.pool.reconnect_existing(
                &endpoint.ws_url,
                old_generation,
                new_generation,
            ));
            let reconnected = tokio::select! {
                result = &mut reconnect => result,
                _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => {
                    match self.platform.handle_existing_profile_consent(BrowserConsentRequest {
                        pid,
                        window_id: grant.window_id,
                        attempt,
                    }).await {
                        Ok(BrowserConsentOutcome::Accepted | BrowserConsentOutcome::NotPresent) => {
                            reconnect.await
                        }
                        Err(error) => {
                            // The reconnect future may be waiting on browser
                            // consent. Cancel it before grant revocation so no
                            // socket-pool resource can outlive this refusal.
                            // 再接続の Future はブラウザーの同意待ちの場合がある。この拒否の後も
                            // ソケットプールのリソースが残らないよう、許可の取り消し前にキャンセルする。
                            drop(reconnect);
                            if error.code == BrowserRefusalCode::BrowserConsentRevoked {
                                self.revoke_existing_profile_grant(session, transport_session, pid)
                                    .await;
                            }
                            return Err(error);
                        }
                    }
                }
            };
            match reconnected {
                Ok(conn) => {
                    grant = self
                        .existing_profile_grant(session, transport_session, pid)
                        .await?
                        .expect("grant exists after successful generation bump");
                    return Ok((conn, grant));
                }
                Err(error) => {
                    last_error = Some(error.to_string());
                    grant = self
                        .existing_profile_grant(session, transport_session, pid)
                        .await?
                        .expect("grant exists while reconnect budget remains");
                }
            }
        }
        self.revoke_existing_profile_grant(session, transport_session, pid)
            .await;
        Err(refuse(
            BrowserRefusalCode::BrowserReconnectExhausted,
            "the bounded existing-profile reconnect attempts did not establish a proven browser socket",
        )
        .with_detail(json!({
            "attempt_limit": super::grant::MAX_RECONNECT_ATTEMPTS,
            "last_error": last_error.map(|_| "connection_failed"),
            "retryable": false,
        })))
    }

    // 【補足】ターゲット記録に対応する CDP 接続を返す。generation == 0 はドライバー管理のエンドポイント
    // （許可不要）で、それ以外は既存プロファイル接続。再接続で世代が変わっていたら、古いターゲットは
    // 別接続のものとして BrowserBindingStale で拒否し、get_browser_state の再実行を促す。
    async fn connection_for_record(
        &self,
        session: &str,
        record: &TargetRecord,
    ) -> Result<Arc<CdpConnection>, BrowserRefusal> {
        if record.generation == 0 {
            return self.connect(&record.ws_url).await;
        }
        let (conn, grant) = self
            .connect_existing_profile(
                session,
                record.grant_transport_session.as_deref(),
                record.pid,
            )
            .await?;
        if grant.generation != record.generation {
            return Err(refuse(
                BrowserRefusalCode::BrowserBindingStale,
                "the browser reconnected and invalidated this target; re-run get_browser_state",
            ));
        }
        Ok(conn)
    }

    /// Discover + ownership-check the endpoint for `pid`.
    ///
    /// `pid` のエンドポイントを検出し、所有者を確認する。
    pub(crate) async fn owned_endpoint(&self, pid: i64) -> Result<OwnedEndpoint, BrowserRefusal> {
        let endpoint = self
            .platform
            .discover_owned_endpoint(pid)
            .await?
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserRequiresSetup,
                    format!(
                        "no owned DevTools endpoint for pid {pid} — run browser_prepare \
                     explicitly to set one up"
                    ),
                )
            })?;
        if endpoint.ownership.owner_pid != pid {
            return Err(refuse(
                BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                format!(
                    "endpoint ownership proof attributes the endpoint to pid {} but the \
                     target is pid {pid}",
                    endpoint.ownership.owner_pid
                ),
            ));
        }
        Ok(endpoint)
    }

    /// Re-prove the endpoint exposed by an explicitly approved existing
    /// profile. This route is intentionally separate from driver-managed
    /// endpoint discovery: Chrome's per-instance remote-debugging toggle can
    /// expose a PID-owned listener whose exact WebSocket path is available
    /// only through the browser's default-profile DevToolsActivePort file.
    ///
    /// 明示的に承認された既存プロファイルが公開するエンドポイントを再検証する。この経路は、
    /// ドライバーが管理するエンドポイントの検出とは意図的に分けている。Chrome のインスタンス単位の
    /// リモートデバッグ切り替えでは、PID が所有するリスナーの正確な WebSocket パスが、ブラウザーの
    /// 既定プロファイルにある DevToolsActivePort ファイルからしか得られない場合があるためである。
    async fn existing_profile_endpoint(
        &self,
        pid: i64,
        expected_ws_url: &str,
    ) -> Result<OwnedEndpoint, BrowserRefusal> {
        let endpoint = self
            .platform
            .reprove_existing_profile_endpoint(pid, expected_ws_url)
            .await?
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserRequiresSetup,
                    "the approved existing-profile DevTools endpoint is no longer available",
                )
            })?;
        if endpoint.ownership.owner_pid != pid {
            return Err(refuse(
                BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                "the existing-profile endpoint is not owned by the approved browser process",
            ));
        }
        Ok(endpoint)
    }

    /// List page-type CDP targets with their window geometry.
    ///
    /// ページ型の CDP ターゲットを、対応するウィンドウの位置とサイズとともに列挙する。
    async fn window_candidates(
        &self,
        conn: &CdpConnection,
    ) -> Result<Vec<CdpWindowCandidate>, BrowserRefusal> {
        let targets = conn
            .call(None, "Target.getTargets", json!({}))
            .await
            .map_err(|e| route_err("Target.getTargets failed", e))?;
        let infos = targets
            .get("targetInfos")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    "Target.getTargets returned no targetInfos array",
                )
            })?;

        // 【補足】page 型のターゲット（通常のタブ）だけを対象にし、DevTools 自身の画面（devtools://）は除外する。
        // 各タブについて Browser.getWindowForTarget / getWindowBounds で所属ウィンドウの位置・サイズを取得し、
        // binding.rs の correlate() がネイティブウィンドウの境界と突き合わせる材料にする。
        let mut out = Vec::new();
        for info in infos {
            if info.get("type").and_then(Value::as_str) != Some("page") {
                continue;
            }
            let url = info
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if url.starts_with("devtools://") {
                continue;
            }
            let target_id = info
                .get("targetId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| {
                    refuse(
                        BrowserRefusalCode::BrowserRouteUnavailable,
                        "Target.getTargets returned a page without targetId",
                    )
                })?;
            let title = info
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();

            let window_geometry = match conn
                .call(
                    None,
                    "Browser.getWindowForTarget",
                    json!({ "targetId": target_id }),
                )
                .await
            {
                Ok(win) => {
                    let window_id =
                        win.get("windowId").and_then(Value::as_i64).ok_or_else(|| {
                            refuse(
                                BrowserRefusalCode::BrowserRouteUnavailable,
                                "Browser.getWindowForTarget returned no windowId",
                            )
                        })?;
                    let bounds_v = conn
                        .call(
                            None,
                            "Browser.getWindowBounds",
                            json!({ "windowId": window_id }),
                        )
                        .await
                        .map_err(|error| {
                            route_err(
                                "Browser.getWindowBounds failed while proving the native window",
                                error,
                            )
                        })?;
                    let b = bounds_v.get("bounds").ok_or_else(|| {
                        refuse(
                            BrowserRefusalCode::BrowserRouteUnavailable,
                            "Browser.getWindowBounds returned no bounds object",
                        )
                    })?;
                    let number = |field: &str| {
                        b.get(field).and_then(Value::as_f64).ok_or_else(|| {
                            refuse(
                                BrowserRefusalCode::BrowserRouteUnavailable,
                                format!("Browser.getWindowBounds returned no numeric {field}"),
                            )
                        })
                    };
                    Some((
                        window_id,
                        Rect::new(
                            number("left")?,
                            number("top")?,
                            number("width")?,
                            number("height")?,
                        ),
                    ))
                }
                // Electron's browser endpoint can omit this Browser-domain
                // method entirely. Retain only that explicit unsupported
                // shape; every transient/vanished-target error fails the
                // whole proof rather than shrinking it to a false unique set.
                // Electron のブラウザーエンドポイントは、Browser ドメインのこの
                // メソッド自体を備えていない場合がある。未対応と明示された場合だけを
                // 例外として扱い、一時的な障害やターゲット消失では確認全体を失敗させる。
                // 候補集合を誤って縮め、残り一つを唯一の候補と取り違えないためである。
                Err(error) if is_method_unsupported(&error) => None,
                Err(error) => {
                    return Err(route_err(
                        "Browser.getWindowForTarget failed while proving the native window",
                        error,
                    ));
                }
            };
            out.push(CdpWindowCandidate {
                cdp_target_id: target_id,
                cdp_window_id: window_geometry.map(|(window_id, _)| window_id),
                title,
                url,
                bounds: window_geometry.map(|(_, bounds)| bounds),
            });
        }
        Ok(out)
    }

    /// Attach (flattened) to a tab's target and return the CDP session id.
    ///
    /// タブのターゲットにフラットモードで接続し、CDP のセッション ID を返す。
    async fn attach(
        &self,
        conn: &CdpConnection,
        cdp_target_id: &str,
    ) -> Result<String, BrowserRefusal> {
        let attached = conn
            // 【補足】flatten: true は「フラットモード」。1 本の WebSocket 上で sessionId 付きメッセージとして
            // 子セッションを多重化する方式（タブごとに別接続を張らずに済む）。
            .call(
                None,
                "Target.attachToTarget",
                json!({ "targetId": cdp_target_id, "flatten": true }),
            )
            .await
            .map_err(|e| {
                refuse(
                    BrowserRefusalCode::BrowserTabNotFound,
                    format!("cannot attach to tab target {cdp_target_id}: {e}"),
                )
            })?;
        attached
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserTabNotFound,
                    format!("attach to {cdp_target_id} returned no sessionId"),
                )
            })
    }

    // ── Binding (get_browser_state, pid + window_id mode) ──────────────
    // バインディング。get_browser_state で pid と window_id を指定するモード。

    /// Classify, inspect, discover, correlate — and mint a target
    /// capability on success. `session` must already be explicit.
    ///
    /// 分類、調査、検出、対応付けを順に行い、成功したらターゲットの
    /// 操作権限を発行する。`session` はすでに明示されている必要がある。
    pub(crate) async fn bind_native(
        &self,
        session: &str,
        transport_session: Option<&str>,
        pid: i64,
        window_id: u64,
    ) -> Result<(String, TargetRecord), BrowserRefusal> {
        // 【補足】bind_native の流れ（get_browser_state ツールから呼ばれる）:
        //   1) pid がブラウザーか・CDP 対応か（Firefox/Safari は不可）を分類
        //   2) ネイティブウィンドウ情報とプロセスのフィンガープリントを取得
        //   3) 既存プロファイル許可があればその接続先を、無ければドライバー管理のエンドポイントを使って CDP 接続
        //   4) 全タブの位置・サイズを取得し、ネイティブウィンドウと突き合わせ（correlate）
        //      - Exact: 境界が一意に一致 → 変更操作可
        //      - Heuristic: タイトルだけで一致 → 「そのプロセスのウィンドウが 1 つだけ」と証明できれば Exact に昇格、
        //        できなければ読み取り専用
        //      - Ambiguous / None: 拒否（推測しない）
        //   5) 同じ CDP ウィンドウ内のタブをすべて TabRecord として登録し、ターゲット ID を発行して store に保存
        let class = self.platform.classify_browser(pid).await?;
        if !class.is_browser {
            return Err(refuse(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("pid {pid} is not a recognized browser process"),
            ));
        }
        if !class.supports_cdp {
            return Err(unsupported_engine_refusal(&class, "bind_native_window"));
        }

        let native = self.native_window_checked(pid, window_id).await?;
        let fingerprint = self.platform.process_fingerprint(pid).await?;
        let mut grant = self
            .existing_profile_grant(session, transport_session, pid)
            .await?;
        let endpoint = if let Some(live_grant) = &grant {
            self.existing_profile_endpoint(pid, &live_grant.endpoint_ws_url)
                .await?
        } else {
            self.owned_endpoint(pid).await?
        };
        // 【補足】許可を出した時点のプロセス・エンドポイント・ウィンドウと 1 つでも違えば、許可の前提が崩れたので拒否する。
        if let Some(grant) = &grant {
            if !grant.fingerprint.matches(&fingerprint)
                || grant.endpoint_ws_url != endpoint.ws_url
                || grant.window_id != window_id
            {
                return Err(refuse(
                    BrowserRefusalCode::BrowserBindingStale,
                    "the approved browser process, endpoint, or native window changed; approve the existing profile again",
                ));
            }
        }
        let conn = if grant.is_some() {
            let (conn, live_grant) = self
                .connect_existing_profile(session, transport_session, pid)
                .await?;
            grant = Some(live_grant);
            conn
        } else {
            self.connect(&endpoint.ws_url).await?
        };
        let candidates = self.window_candidates(&conn).await?;

        let correlation = correlate(&native, &candidates, BOUNDS_TOLERANCE_PX);
        let (candidate, quality) = match correlation {
            BindingOutcome::Bound {
                candidate,
                quality: BindingQuality::Exact,
            } => (candidate, BindingQuality::Exact),
            BindingOutcome::Bound {
                candidate,
                quality: BindingQuality::Heuristic,
            } => {
                let only_native_window = self
                    .platform
                    .is_only_exact_native_window(pid, window_id)
                    .await?;
                match cardinality_exact_candidate(&native.title, &candidates, only_native_window) {
                    Some(exact) => (exact, BindingQuality::Exact),
                    None => (candidate, BindingQuality::Heuristic),
                }
            }
            BindingOutcome::Ambiguous(candidate_count) => {
                return Err(refuse(
                    BrowserRefusalCode::BrowserBindingAmbiguous,
                    "multiple CDP targets match the native window and the title \
                     tie-break cannot pick a unique one",
                )
                .with_detail(json!({ "candidate_count": candidate_count })));
            }
            BindingOutcome::None => {
                let only_native_window = self
                    .platform
                    .is_only_exact_native_window(pid, window_id)
                    .await?;
                match cardinality_exact_candidate(&native.title, &candidates, only_native_window) {
                    Some(exact) => (exact, BindingQuality::Exact),
                    None => {
                        return Err(refuse(
                            BrowserRefusalCode::BrowserWrongTargetRefused,
                            format!(
                                "no CDP target correlates with native window {window_id} of \
                                 pid {pid} — refusing rather than guessing"
                            ),
                        ));
                    }
                }
            }
        };

        // Tabs = page targets living in the bound CDP window. Selection is a
        // separate proof from native-window correlation: a representative CDP
        // target is only a window handle and must never be reported as active.
        // タブは、バインド済み CDP ウィンドウ内のページターゲットに対応する。選択状態の
        // 証明はネイティブウィンドウとの対応付けとは別である。代表の CDP ターゲットは
        // ウィンドウのハンドルにすぎず、アクティブなタブとして報告してはならない。
        let selected_cdp_target_id =
            selected_tab_target_id(&native.title, &candidates, candidate.cdp_window_id);
        let mut tabs = HashMap::new();
        for c in candidates.iter().filter(|c| match candidate.cdp_window_id {
            Some(window_id) => c.cdp_window_id == Some(window_id),
            None => c.cdp_target_id == candidate.cdp_target_id,
        }) {
            let tab_id = self.store.mint_tab_id();
            tabs.insert(
                tab_id.clone(),
                TabRecord {
                    tab_id,
                    cdp_target_id: c.cdp_target_id.clone(),
                    title: c.title.clone(),
                    url: c.url.clone(),
                    active: selected_cdp_target_id.map(|selected| selected == c.cdp_target_id),
                    generation: grant.as_ref().map_or(0, |grant| grant.generation),
                    snapshots: HashMap::new(),
                },
            );
        }

        let record = TargetRecord {
            target_id: String::new(),
            pid,
            window_id,
            ws_url: endpoint.ws_url.clone(),
            endpoint_owner_pid: endpoint.ownership.owner_pid,
            generation: grant.as_ref().map_or(0, |grant| grant.generation),
            grant_transport_session: grant.as_ref().map(|grant| grant.transport_session.clone()),
            fingerprint,
            native_title: native.title.clone(),
            native_bounds: native.bounds,
            cdp_target_id: candidate.cdp_target_id.clone(),
            cdp_window_id: candidate.cdp_window_id,
            quality,
            tabs,
        };
        let target_id = self.store.mint_target(session, record.clone());
        let record = self.store.get_target(session, &target_id)?;
        Ok((target_id, record))
    }

    // 【補足】プラットフォームからネイティブウィンドウ情報を取得し、その所有 pid が要求した pid と一致することを確認する。
    pub(crate) async fn native_window_checked(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<NativeWindowInfo, BrowserRefusal> {
        let native = self.platform.native_window(pid, window_id).await?;
        if native.ownership.owner_pid != pid {
            return Err(refuse(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!(
                    "native ownership proof attributes window {window_id} to pid {} — \
                     not the requested pid {pid}",
                    native.ownership.owner_pid
                ),
            ));
        }
        Ok(native)
    }

    // ── Revalidation (before every mutation) ────────────────────────────
    // 変更操作の前に毎回行う再検証。

    /// Re-prove the entire binding chain for a mutation on one tab.
    /// Exact-or-refused: heuristic bindings never reach the mutation
    /// path.
    ///
    /// 一つのタブの変更に先立ち、バインディングの根拠を最初から最後まで再確認する。対象を
    /// 厳密に確認できなければ拒否し、推定だけのバインディングが変更経路に進むことはない。
    pub(crate) async fn revalidate_for_mutation(
        &self,
        session: &str,
        target_id: &str,
        tab_id: Option<&str>,
    ) -> Result<ValidatedTab, BrowserRefusal> {
        // 【補足】revalidate_for_mutation はクリック・入力・ナビゲーション等のツール（tools.rs / pointer.rs など）が
        // 変更操作の直前に必ず呼ぶ。以下の番号付きの確認をすべて通過した場合だけ ValidatedTab を返す。
        // 事前チェック: Exact なバインディングか、tab_id が指定されているか、接続世代が一致しているか。
        let record = self.store.get_target(session, target_id)?;

        if record.quality != BindingQuality::Exact {
            return Err(refuse(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "this binding is heuristic (title-only) — mutations require an exact \
                 bounds- or cardinality-correlated binding",
            ));
        }

        let tab_id = tab_id.ok_or_else(|| {
            refuse(
                BrowserRefusalCode::BrowserTabRequired,
                "this operation requires an explicit tab_id from get_browser_state",
            )
        })?;
        let tab = record.tabs.get(tab_id).cloned().ok_or_else(|| {
            refuse(
                BrowserRefusalCode::BrowserTabNotFound,
                format!("tab {tab_id} is not known for target {target_id}"),
            )
        })?;

        if record.generation != tab.generation {
            return Err(refuse(
                BrowserRefusalCode::BrowserBindingStale,
                "the tab capability belongs to an older browser connection generation",
            ));
        }
        if record.generation > 0 {
            let grant = self
                .existing_profile_grant(
                    session,
                    record.grant_transport_session.as_deref(),
                    record.pid,
                )
                .await?
                .ok_or_else(|| {
                    refuse(
                        BrowserRefusalCode::BrowserConsentRequired,
                        "the existing-profile grant ended; approve and bind the browser again",
                    )
                })?;
            if grant.generation != record.generation {
                return Err(refuse(
                    BrowserRefusalCode::BrowserBindingStale,
                    "the browser connection generation changed; re-run get_browser_state",
                ));
            }
        }

        // 1. Process fingerprint — pid reuse / restart detection.
        // 1. プロセスの識別情報で PID の再利用や再起動を検出する。
        let fp_now = self.platform.process_fingerprint(record.pid).await?;
        if !record.fingerprint.matches(&fp_now) {
            return Err(refuse(
                BrowserRefusalCode::BrowserBindingStale,
                format!(
                    "process fingerprint for pid {} changed since binding — the browser \
                     restarted or the pid was reused",
                    record.pid
                ),
            ));
        }

        // 2. Native window still exists and is still owned by the pid.
        // 2. ネイティブウィンドウがまだ存在し、引き続き同じ PID が所有している。
        let native = self
            .native_window_checked(record.pid, record.window_id)
            .await?;

        // 3. Endpoint still owned and unchanged.
        // 3. エンドポイントの所有者が変わらず、エンドポイント自体にも変更がない。
        let endpoint = if record.generation > 0 {
            self.existing_profile_endpoint(record.pid, &record.ws_url)
                .await?
        } else {
            self.owned_endpoint(record.pid).await?
        };
        if endpoint.ws_url != record.ws_url {
            return Err(refuse(
                BrowserRefusalCode::BrowserBindingStale,
                "the owned DevTools endpoint changed since binding — re-run \
                 get_browser_state",
            ));
        }

        // 4. CDP target still a page in the bound CDP window, with either
        //    matching geometry or the same singleton cardinality proof.
        // 4. CDP ターゲットが引き続きバインド済みの CDP ウィンドウ内のページであり、
        // 位置とサイズが一致するか、ウィンドウが一つだけであることを同じ根拠で確認できる。
        let conn = self.connection_for_record(session, &record).await?;
        let candidates = self.window_candidates(&conn).await?;
        let live = candidates
            .iter()
            .find(|c| c.cdp_target_id == tab.cdp_target_id)
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserTabNotFound,
                    format!("tab {tab_id} no longer has a live CDP page target"),
                )
            })?;
        if let Some(bound_window_id) = record.cdp_window_id {
            if live.cdp_window_id != Some(bound_window_id) {
                return Err(refuse(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    "the tab moved to a different browser window since binding",
                ));
            }
            let geometry_matches = live
                .bounds
                .is_some_and(|bounds| bounds.approx_eq(&native.bounds, BOUNDS_TOLERANCE_PX));
            let correlation_still_exact = if geometry_matches {
                true
            } else {
                let only_native_window = self
                    .platform
                    .is_only_exact_native_window(record.pid, record.window_id)
                    .await?;
                cardinality_exact_candidate(&native.title, &candidates, only_native_window)
                    .is_some_and(|candidate| candidate.cdp_window_id == Some(bound_window_id))
            };
            if !correlation_still_exact {
                return Err(refuse(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    "CDP window no longer has an exact geometry or singleton-cardinality \
                     correlation with the native window — refusing to mutate it",
                ));
            }
        } else if candidates.len() != 1
            || live.cdp_window_id.is_some()
            || self
                .platform
                .is_only_exact_native_window(record.pid, record.window_id)
                .await?
                != Some(true)
        {
            return Err(refuse(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the embedded browser is no longer provably single-page and single-window",
            ));
        }

        // 【補足】5. タブにアタッチして CDP セッションを得る。権限マニフェスト付きのセッション（委譲された作業など）なら、
        // 現在のトップレベル URL がマニフェストの許可オリジン内であることも確認する。
        let cdp_session = self.attach(&conn, &tab.cdp_target_id).await?;
        let dispatch_context = crate::tool::current_dispatch_authorization_context();
        if dispatch_context
            .as_deref()
            .is_some_and(|context| context.capability_manifest().is_some())
        {
            let live_url = self.live_top_level_url(&conn, &cdp_session).await?;
            // A browser mutation admitted for a delegated session must use
            // that exact session's capability manifest. Falling back to the
            // process compatibility manifest would let a missing task-local
            // context borrow unrelated authority.
            // 委譲セッションとして受け付けたブラウザー操作は、そのセッション自身の
            // 権限マニフェストを使わなければならない。プロセスの互換用マニフェストを代用すると、
            // タスク固有のコンテキストが欠けているときに無関係な権限を借りてしまう。
            let manifest = dispatch_context
                .as_deref()
                .ok_or_else(|| {
                    refuse(
                        BrowserRefusalCode::BrowserOriginOutsideScope,
                        "the browser authorization context is unavailable",
                    )
                })?
                .capability_manifest();
            authorize_live_browser_origin(manifest, &live_url)?;
        }
        Ok(ValidatedTab {
            conn,
            record,
            tab,
            native,
            cdp_session,
        })
    }

    // 【補足】Page.getFrameTree でメインフレームの現在の URL を取得する（リダイレクト後の実際の URL を確認するため）。
    async fn live_top_level_url(
        &self,
        conn: &CdpConnection,
        cdp_session: &str,
    ) -> Result<String, BrowserRefusal> {
        let frame_tree = conn
            .call(Some(cdp_session), "Page.getFrameTree", json!({}))
            .await
            .map_err(|error| {
                route_err("could not prove the live top-level browser document", error)
            })?;
        frame_tree
            .pointer("/frameTree/frame/url")
            .and_then(Value::as_str)
            .filter(|url| !url.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserOriginOutsideScope,
                    "the live top-level browser origin could not be proven",
                )
            })
    }

    // 【補足】保護された操作（同意が必要な操作）の前に、タブを再検証し、その時点のオリジンを
    // 同意の範囲キー（protected_live_origin_scope）として返す。
    pub(crate) async fn attest_protected_tab(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
    ) -> Result<(ValidatedTab, String), BrowserRefusal> {
        let validated = self
            .revalidate_for_mutation(session, target_id, Some(tab_id))
            .await?;
        let live_url = self
            .live_top_level_url(&validated.conn, &validated.cdp_session)
            .await?;
        let live_origin = protected_live_origin_scope(&live_url)?;
        Ok((validated, live_origin))
    }

    /// Animate platform-owned browser feedback without coupling it to input
    /// delivery. Only main-frame viewport points are mapped: child-frame CDP
    /// coordinates are not necessarily in the top-level viewport space, and a
    /// misleading cursor is worse than no cursor.
    ///
    /// 入力の配送とは独立に、プラットフォームが所有するブラウザーの
    /// 視覚的なフィードバックをアニメーションで示す。変換するのはメインフレームの
    /// ビューポートの点だけで、子フレームの CDP 座標はトップレベルのビューポートと
    /// 同じ座標系とは限らない。誤ったカーソル表示より非表示の方がよい。
    pub(crate) async fn visualize_browser_action(
        &self,
        session: &str,
        validated: &ValidatedTab,
        cdp_session: &str,
        viewport_x: f64,
        viewport_y: f64,
        kind: BrowserVisualActionKind,
    ) {
        // `document.visibilityState` distinguishes the selected tab without
        // focusing its native window or invoking any CDP activation command.
        // Treat an unavailable or malformed proof as inactive: omitting
        // feedback is safer than drawing a cursor over another tab.
        // `document.visibilityState` を使えば、ネイティブウィンドウに
        // フォーカスを移さず、CDP のアクティブ化コマンドも呼ばずに選択中のタブを
        // 区別できる。確認できない場合や形式不正なら非アクティブとして扱う。
        // 別のタブの上にカーソルを描くよりフィードバックを省く方が安全である。
        let tab_is_active = validated
            .conn
            .call(
                Some(&validated.cdp_session),
                "Runtime.evaluate",
                json!({
                    "expression": "document.visibilityState === 'visible'",
                    "returnByValue": true,
                    "awaitPromise": false,
                }),
            )
            .await
            .ok()
            .and_then(|result| result.pointer("/result/value").and_then(Value::as_bool))
            .unwrap_or(false);

        let screen_point = if cdp_session == validated.cdp_session {
            validated
                .conn
                .call(Some(cdp_session), "Page.getLayoutMetrics", json!({}))
                .await
                .ok()
                .and_then(|metrics| {
                    viewport_point_to_screen(
                        validated.native.bounds,
                        &metrics,
                        viewport_x,
                        viewport_y,
                    )
                })
        } else {
            // Child-frame coordinates are not necessarily in the top-level
            // viewport. Still update active-tab gating, but do not guess a
            // pointer position.
            // 子フレームの座標はトップレベルのビューポートの座標とは限らない。
            // アクティブタブの表示可否は更新するが、ポインターの位置を推測してはならない。
            None
        };
        // 【補足】表示処理の失敗はツール結果に影響させない（戻り値なし）。カーソル表示は見た目だけの補助機能のため。
        let (screen_x, screen_y) = screen_point
            .map(|(x, y)| (Some(x), Some(y)))
            .unwrap_or((None, None));
        self.platform
            .visualize_browser_action(BrowserVisualAction {
                session: session.to_owned(),
                window_id: validated.native.window_id,
                cdp_target_id: validated.tab.cdp_target_id.clone(),
                tab_is_active,
                screen_x,
                screen_y,
                kind,
            })
            .await;
    }

    /// Serialize the full revalidate-dispatch-verify interval by the real CDP
    /// target rather than by a caller-controlled session id.
    ///
    /// 再検証、送信、結果の確認までの全区間を、呼び出し元が制御する
    /// セッション ID ではなく実際の CDP ターゲットごとに直列化する。
    pub(crate) async fn lock_mutation(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, BrowserRefusal> {
        // 【補足】戻り値のガードを呼び出し側が保持している間、同じ実タブへの他の変更操作は待たされる（mutation.rs 参照）。
        // キーにセッション ID を使わないのは、別セッションが同じタブを指していても衝突を防ぐため。
        let record = self.store.get_target(session, target_id)?;
        let tab = record.tabs.get(tab_id).ok_or_else(|| {
            refuse(
                BrowserRefusalCode::BrowserTabNotFound,
                format!("tab {tab_id} is not known for target {target_id}"),
            )
        })?;
        Ok(self
            .mutation_gates
            .lock(MutationKey::new(&record.fingerprint, &tab.cdp_target_id))
            .await)
    }

    // ── Frame identity / OOPIF plumbing ─────────────────────────────────
    // フレームの識別情報と OOPIF に関する内部処理。

    /// Fetch and parse one session's local frame tree.
    ///
    /// 一つのセッションのローカルフレームツリーを取得して解析する。
    async fn local_frame_tree(
        &self,
        conn: &CdpConnection,
        cdp_session: &str,
    ) -> Result<LocalFrameTree, FrameTreeError> {
        match conn
            .call(Some(cdp_session), "Page.getFrameTree", json!({}))
            .await
        {
            Ok(v) => parse_frame_tree(&v).ok_or_else(|| {
                FrameTreeError::Failed(anyhow::anyhow!(
                    "Page.getFrameTree returned a malformed frame tree"
                ))
            }),
            Err(e) if is_method_unsupported(&e) => Err(FrameTreeError::Unsupported),
            Err(e) => Err(FrameTreeError::Failed(e)),
        }
    }

    /// Capability-tested OOPIF discovery: enable flattened auto-attach
    /// on `tab_session` and collect the iframe children Chromium
    /// announces for existing targets *before* the setAutoAttach ack.
    ///
    /// Containment: only `Target.attachedToTarget` events scoped to
    /// this exact tab session are honored, and only `type == "iframe"`
    /// targets — a child announced on any other session (or a popup
    /// page target) is ignored. Each operation attaches its own fresh
    /// tab session, so the parent-session filter is per-operation
    /// unique even on the shared pooled connection.
    ///
    /// OOPIF の検出時には機能が使えることを確認する。`tab_session` で
    /// フラットモードの自動接続を有効にし、setAutoAttach の応答前に Chromium が
    /// 既存ターゲットについて通知した iframe の子を収集する。
    ///
    /// 範囲を制限するため、対象のタブセッションに属する `Target.attachedToTarget` イベントの
    /// うち `type == "iframe"` のターゲットだけを扱う。別セッションで通知された
    /// 子やポップアップページのターゲットは無視する。各操作は新しいタブセッションに接続する
    /// ため、プールした接続を共有していても、親セッションの絞り込み条件は操作ごとに異なる。
    async fn attached_iframe_children(
        &self,
        conn: &CdpConnection,
        tab_session: &str,
    ) -> Result<Vec<AttachedChildFrame>, AttachError> {
        // Subscribe BEFORE issuing the command so pre-ack events are
        // guaranteed to be queued when the call returns.
        // 応答前のイベントが呼び出しから戻る時点で確実にキューに
        // 入っているよう、コマンドを発行する前に購読する。
        let mut events = conn.subscribe();
        // 【補足】setAutoAttach の応答（ack）より前に attachedToTarget イベントが届くという Chromium の挙動に依存している。
        // そのため応答を待った後に `try_recv`（待たずに取り出す）で溜まったイベントだけを読めば、スリープなしで全件揃う。
        match conn
            .call(
                Some(tab_session),
                "Target.setAutoAttach",
                json!({ "autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true }),
            )
            .await
        {
            Ok(_) => {}
            Err(e) if is_method_unsupported(&e) => return Err(AttachError::Unsupported),
            Err(e) => return Err(AttachError::Failed(e)),
        }
        let mut out = Vec::new();
        while let Ok(event) = events.try_recv() {
            if event.method != "Target.attachedToTarget" {
                continue;
            }
            if event.session_id.as_deref() != Some(tab_session) {
                continue; // not contained beneath the proven tab session
                          // 確認済みタブのセッション配下に含まれていない。
            }
            let info = &event.params["targetInfo"];
            if info["type"].as_str() != Some("iframe") {
                continue; // OOPIF slice covers iframes only, never popups/workers
                          // OOPIF として扱うのは iframe だけで、ポップアップとワーカーは対象外。
            }
            let (Some(session_id), Some(target_id)) = (
                event.params["sessionId"].as_str(),
                info["targetId"].as_str(),
            ) else {
                continue;
            };
            out.push(AttachedChildFrame {
                session_id: session_id.to_owned(),
                target_id: target_id.to_owned(),
                url: info["url"].as_str().unwrap_or("").to_owned(),
            });
        }
        Ok(out)
    }

    /// Re-prove a ref's frame/document identity and return the CDP
    /// session its `backendNodeId` is valid in. Called after
    /// [`Self::revalidate_for_mutation`], before the ref is touched.
    /// Any identity that cannot be re-proven is a refusal, and a stale
    /// document additionally invalidates the tab's snapshots.
    ///
    /// 参照先のフレームと文書の識別情報を再確認し、その `backendNodeId` が
    /// 有効な CDP セッションを返す。[`Self::revalidate_for_mutation`] の後、
    /// 参照に触れる前に呼ぶ。再確認できない識別情報があれば操作を拒否し、
    /// 文書が古くなっていた場合はさらにそのタブのスナップショットを無効にする。
    pub(crate) async fn frame_session_for_mutation(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
        validated: &ValidatedTab,
        frame: &FrameRef,
    ) -> Result<String, BrowserRefusal> {
        // 【補足】参照（ref）の種類で分岐する:
        //   - メインフレーム / 同一プロセス iframe（oopif_target_id が None）: タブのセッションでフレームツリーを取り直し、
        //     スナップショット時の frame id + loader id がまだ存在するか確認する
        //   - OOPIF: タブ配下の子ターゲットを列挙し直し、同じターゲットがまだ付いているか、その子セッションの
        //     フレームツリーで識別情報が一致するかを確認する
        // 一致しなければ（ページ遷移などで文書が変わった）、そのタブのスナップショットを無効化して BrowserRefStale を返す。
        // `stale` / `tree_err` はクロージャ（ラムダ式）で、エラー生成処理を共通化している。
        let conn = &validated.conn;
        let stale = |message: &str| {
            self.store
                .invalidate_tab_snapshots(session, target_id, tab_id);
            refuse(BrowserRefusalCode::BrowserRefStale, message)
        };
        let tree_err = |e: FrameTreeError| match e {
            FrameTreeError::Unsupported => refuse(
                BrowserRefusalCode::BrowserRouteUnavailable,
                "the browser no longer reports its frame tree — the ref's frame identity \
                 cannot be re-proven",
            ),
            FrameTreeError::Failed(err) => {
                route_err("Page.getFrameTree failed during frame revalidation", err)
            }
        };

        match &frame.oopif_target_id {
            None => {
                // v1-compat main-frame refs minted without a frame tree
                // carry no identity to re-check; node liveness (box
                // model / focus failures map to stale) is the backstop.
                // フレームツリーなしで発行した v1 互換のメインフレーム参照には、
                // 再確認できる識別情報がない。ノードがまだ存在するかどうかを最後の確認手段とし、
                // ボックスモデルの取得やフォーカスの設定に失敗したものは古い参照とみなす。
                let Some(identity) = &frame.identity else {
                    return Ok(validated.cdp_session.clone());
                };
                let tree = self
                    .local_frame_tree(conn, &validated.cdp_session)
                    .await
                    .map_err(tree_err)?;
                if tree.proves(identity) {
                    Ok(validated.cdp_session.clone())
                } else {
                    Err(stale(
                        "the ref's frame navigated or was removed since the snapshot — \
                         re-run get_browser_state to re-snapshot",
                    ))
                }
            }
            Some(oopif_target) => {
                let Some(identity) = &frame.identity else {
                    // Unreachable by construction (OOPIF refs are only
                    // minted with identity); refuse defensively.
                    // OOPIF 参照は識別情報を伴う場合にだけ発行されるので、本来到達しない。念のため拒否する。
                    return Err(refuse(
                        BrowserRefusalCode::BrowserRefStale,
                        "the OOPIF ref carries no provable frame identity",
                    ));
                };
                let children = self
                    .attached_iframe_children(conn, &validated.cdp_session)
                    .await
                    .map_err(|e| match e {
                        AttachError::Unsupported => refuse(
                            BrowserRefusalCode::BrowserRouteUnavailable,
                            "the browser no longer supports capability-tested OOPIF \
                             attachment — the ref's cross-process frame cannot be re-proven",
                        ),
                        AttachError::Failed(err) => {
                            route_err("Target.setAutoAttach failed during frame revalidation", err)
                        }
                    })?;
                let Some(child) = children.into_iter().find(|c| c.target_id == *oopif_target)
                else {
                    return Err(stale(
                        "the ref's cross-process frame is no longer attached beneath the \
                         bound tab — re-run get_browser_state to re-snapshot",
                    ));
                };
                let tree = self
                    .local_frame_tree(conn, &child.session_id)
                    .await
                    .map_err(tree_err)?;
                if tree.proves(identity) {
                    Ok(child.session_id)
                } else {
                    Err(stale(
                        "the ref's cross-process frame navigated since the snapshot — \
                         re-run get_browser_state to re-snapshot",
                    ))
                }
            }
        }
    }

    // ── Read-side: page snapshot (ref minting) ──────────────────────────
    // 読み取り側のページスナップショットと参照の発行。

    /// Capture the exact page target's current viewport through its attached
    /// CDP session. This route never calls `Target.activateTarget`,
    /// `Page.bringToFront`, or a native foreground API, so an already-open
    /// inactive tab stays inactive.
    ///
    /// 厳密に指定したページターゲットの現在のビューポートを、そのターゲットへ接続
    /// した CDP セッションからキャプチャする。この経路は `Target.activateTarget`、
    /// `Page.bringToFront`、ネイティブのフォアグラウンド API を呼ばない。
    /// すでに開いている非アクティブなタブは非アクティブなままである。
    pub(crate) async fn capture_tab_screenshot(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
    ) -> Result<BrowserTabScreenshot, BrowserRefusal> {
        // 【補足】読み取り操作なので revalidate_for_mutation は使わず、記録済みのタブにアタッチして撮影する。
        // 手順: 可視ビューポートの位置・大きさを取得 → その範囲を clip 指定して PNG 撮影 →
        //       base64 のサイズ上限、デコード後サイズ上限、PNG ヘッダーの幅・高さを検証して返す。
        let record = self.store.get_target(session, target_id)?;
        let tab = record.tabs.get(tab_id).cloned().ok_or_else(|| {
            refuse(
                BrowserRefusalCode::BrowserTabNotFound,
                format!("tab {tab_id} is not known for target {target_id}"),
            )
        })?;
        let conn = self.connection_for_record(session, &record).await?;
        let cdp_session = self.attach(&conn, &tab.cdp_target_id).await?;
        let metrics = conn
            .call(Some(&cdp_session), "Page.getLayoutMetrics", json!({}))
            .await
            .map_err(|error| route_err("Page.getLayoutMetrics failed", error))?;
        let viewport = browser_screenshot_viewport(&metrics)?;
        let response = conn
            .call(
                Some(&cdp_session),
                "Page.captureScreenshot",
                json!({
                    "format": "png",
                    "fromSurface": true,
                    "captureBeyondViewport": false,
                    "clip": {
                        "x": viewport.page_x,
                        "y": viewport.page_y,
                        "width": viewport.width,
                        "height": viewport.height,
                        "scale": 1.0,
                    },
                }),
            )
            .await
            .map_err(|error| route_err("Page.captureScreenshot failed", error))?;
        let data_base64 = response
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                route_err(
                    "Page.captureScreenshot returned malformed data",
                    "missing base64 PNG payload",
                )
            })?
            .to_owned();
        // 【補足】base64 は元データの約 4/3 倍になるため、デコード前に 2 倍を目安とした粗いチェックで巨大な応答を早めに弾く。
        if data_base64.len() > MAX_BROWSER_SCREENSHOT_BYTES.saturating_mul(2) {
            return Err(route_err(
                "Page.captureScreenshot returned oversized data",
                "encoded payload exceeds the browser screenshot limit",
            ));
        }
        let png = BASE64.decode(&data_base64).map_err(|error| {
            route_err(
                "Page.captureScreenshot returned malformed data",
                format!("base64 decode failed: {error}"),
            )
        })?;
        if png.len() > MAX_BROWSER_SCREENSHOT_BYTES {
            return Err(route_err(
                "Page.captureScreenshot returned oversized data",
                format!(
                    "decoded PNG is {} bytes; limit is {MAX_BROWSER_SCREENSHOT_BYTES}",
                    png.len()
                ),
            ));
        }
        let (width, height) = crate::image_utils::png_dimensions(&png).map_err(|error| {
            route_err(
                "Page.captureScreenshot returned malformed data",
                format!("invalid PNG: {error}"),
            )
        })?;
        if width == 0 || height == 0 {
            return Err(route_err(
                "Page.captureScreenshot returned malformed data",
                "PNG dimensions must be non-zero",
            ));
        }
        Ok(BrowserTabScreenshot {
            data_base64,
            width,
            height,
            viewport_css_width: viewport.width,
            viewport_css_height: viewport.height,
            pixel_to_css_scale_x: viewport.width / f64::from(width),
            pixel_to_css_scale_y: viewport.height / f64::from(height),
        })
    }

    /// Snapshot one tab's composed DOM (main frame + shadow DOM +
    /// same-process iframes + capability-tested OOPIFs) and mint
    /// `p<snap>:<index>` refs for interactive elements. Read-only
    /// against the page.
    ///
    /// 一つのタブの合成済み DOM（メインフレーム、シャドウ DOM、同一プロセスの iframe、
    /// 機能確認済みの OOPIF）をスナップショットに取り、操作可能な要素に
    /// `p<snap>:<index>` 形式の参照を発行する。ページに対しては読み取り専用である。
    pub(crate) async fn snapshot_tab(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
    ) -> Result<SnapshotOutcome, BrowserRefusal> {
        // 【補足】snapshot_tab の流れ（get_browser_state の DOM 参照モードから使われる【推測】）:
        //   1) DOM.getDocument（depth=-1 で全階層、pierce=true でシャドウ DOM と iframe の中身も含む）を取得
        //   2) フレームツリーを取得し、各要素がどのフレーム（文書）に属するかの識別情報を付ける
        //   3) collect_interactive で操作可能な要素（ボタン・リンク・入力欄など）を集め RefEntry にする
        //   4) OOPIF は子セッションごとに同じ処理を行い、終わったら自動アタッチを止めて子セッションを切り離す
        //   5) 上限 MAX_REFS_PER_SNAPSHOT 件で打ち切り、スナップショット ID を発行して store に保存
        //      （同じタブの古いスナップショットは破棄）
        let record = self.store.get_target(session, target_id)?;
        let tab = record.tabs.get(tab_id).cloned().ok_or_else(|| {
            refuse(
                BrowserRefusalCode::BrowserTabNotFound,
                format!("tab {tab_id} is not known for target {target_id}"),
            )
        })?;
        let conn = self.connection_for_record(session, &record).await?;
        let cdp_session = self.attach(&conn, &tab.cdp_target_id).await?;

        let doc = conn
            .call(
                Some(&cdp_session),
                "DOM.getDocument",
                json!({ "depth": -1, "pierce": true }),
            )
            .await
            .map_err(|e| route_err("DOM.getDocument failed", e))?;
        let root = doc.get("root").cloned().unwrap_or(Value::Null);
        let url = root
            .get("documentURL")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        // Frame/document identity for the tab session's local frames.
        // Unsupported degrades to the v1-compat main-frame-only path.
        // タブセッションのローカルフレームについて、フレームと文書の識別情報を
        // 持つ。未対応の場合は、v1 互換のメインフレームだけを扱う経路に戻る。
        let local_tree = match self.local_frame_tree(&conn, &cdp_session).await {
            Ok(tree) => Some(tree),
            Err(FrameTreeError::Unsupported) => None,
            Err(FrameTreeError::Failed(e)) => return Err(route_err("Page.getFrameTree failed", e)),
        };

        let mut collected = Vec::new();
        let root_frame_id = root
            .get("frameId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        collect_interactive(&root, root_frame_id.as_deref(), true, &mut collected);

        // 【補足】(メインフレーム内か, フレームツリーがあるか) の組でパターンマッチし、各要素の FrameRef を決める。
        // タプルに対する match は Java の switch より表現力が高く、全組み合わせの網羅をコンパイラーが検査する。
        let mut entries: Vec<RefEntry> = Vec::new();
        for c in collected {
            let frame = match (c.in_root_frame, &local_tree) {
                (true, Some(tree)) => FrameRef {
                    kind: FrameKind::Main,
                    oopif_target_id: None,
                    identity: Some(tree.main_identity()),
                },
                (true, None) => FrameRef::main_unproven(),
                (false, Some(tree)) => {
                    let Some(identity) = c
                        .frame_id
                        .as_deref()
                        .and_then(|frame_id| tree.identity_of(frame_id))
                    else {
                        continue; // frame identity unprovable → omit
                                  // フレームの識別情報を証明できないので除外する。
                    };
                    FrameRef {
                        kind: FrameKind::Iframe,
                        oopif_target_id: None,
                        identity: Some(identity),
                    }
                }
                // No frame tree → iframe identity unprovable → omit.
                // フレームツリーがなく iframe の識別情報を証明できないので、除外する。
                (false, None) => continue,
            };
            entries.push(RefEntry {
                backend_node_id: c.backend_node_id,
                node_name: c.node_name,
                label: c.label,
                actions: Vec::new(),
                visibility: None,
                semantic: false,
                frame,
            });
        }

        // OOPIF children (C2): only with a provable frame tree AND a
        // successful capability test, contained beneath this tab's own
        // session. Anything unprovable is omitted, never guessed.
        // OOPIF の子（C2）は、このタブ自身のセッション配下にあり、フレームツリーの根拠が
        // あり、機能検査にも成功した場合にのみ扱う。裏付けのないものは推測せず除外する。
        let oopif = if local_tree.is_some() {
            match self.attached_iframe_children(&conn, &cdp_session).await {
                Ok(children) => {
                    let mut attached = 0usize;
                    for child in &children {
                        let Ok(child_tree) = self.local_frame_tree(&conn, &child.session_id).await
                        else {
                            continue; // identity unprovable → omit this frame
                                      // 識別情報を証明できないので、このフレームを除外する。
                        };
                        let Ok(child_doc) = conn
                            .call(
                                Some(&child.session_id),
                                "DOM.getDocument",
                                json!({ "depth": -1, "pierce": true }),
                            )
                            .await
                        else {
                            continue;
                        };
                        let child_root = child_doc.get("root").cloned().unwrap_or(Value::Null);
                        let child_root_frame = child_root
                            .get("frameId")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let mut child_collected = Vec::new();
                        collect_interactive(
                            &child_root,
                            child_root_frame.as_deref(),
                            true,
                            &mut child_collected,
                        );
                        for c in child_collected {
                            let identity = if c.in_root_frame {
                                Some(child_tree.main_identity())
                            } else {
                                c.frame_id
                                    .as_deref()
                                    .and_then(|frame_id| child_tree.identity_of(frame_id))
                            };
                            let Some(identity) = identity else { continue };
                            entries.push(RefEntry {
                                backend_node_id: c.backend_node_id,
                                node_name: c.node_name,
                                label: c.label,
                                actions: Vec::new(),
                                visibility: None,
                                semantic: false,
                                frame: FrameRef {
                                    kind: FrameKind::Oopif,
                                    oopif_target_id: Some(child.target_id.clone()),
                                    identity: Some(identity),
                                },
                            });
                        }
                        attached += 1;
                    }
                    // Contain the child sessions this read minted:
                    // stop auto-attaching (best effort).
                    // 今回の読み取りで作った子セッションをその範囲に
                    // とどめるため、可能な範囲で自動接続を停止する。
                    let _ = conn
                        .call(
                            Some(&cdp_session),
                            "Target.setAutoAttach",
                            json!({
                                "autoAttach": false,
                                "waitForDebuggerOnStart": false,
                                "flatten": true
                            }),
                        )
                        .await;
                    for child in &children {
                        let _ = conn
                            .call(
                                Some(&cdp_session),
                                "Target.detachFromTarget",
                                json!({ "sessionId": child.session_id }),
                            )
                            .await;
                    }
                    OopifStatus::Attached(attached)
                }
                Err(AttachError::Unsupported) => OopifStatus::Unsupported,
                Err(AttachError::Failed(e)) => {
                    return Err(route_err("Target.setAutoAttach failed", e))
                }
            }
        } else {
            OopifStatus::Unsupported
        };

        let truncated = entries.len() > MAX_REFS_PER_SNAPSHOT;
        entries.truncate(MAX_REFS_PER_SNAPSHOT);
        if truncated {
            tracing::warn!(
                "browser snapshot truncated to {MAX_REFS_PER_SNAPSHOT} refs for tab {tab_id}"
            );
        }

        // 【補足】参照の外部表現は `p<snapshot_id>:<index>`（format_ref）。refs はインデックス → エントリの表として保存し、
        // 後で操作ツールが ref 文字列からノード（backendNodeId）とフレームを引けるようにする。
        let snapshot_id = self.store.mint_snapshot_id();
        let mut refs = HashMap::new();
        let mut listed = Vec::new();
        for (i, entry) in entries.into_iter().enumerate() {
            let idx = i as u32;
            listed.push((format_ref(snapshot_id, idx), entry.clone()));
            refs.insert(idx, entry);
        }
        // A new snapshot supersedes prior ones for the tab: only the
        // latest namespace stays resolvable, so refs can never mix
        // across snapshots of a mutating page.
        // 新しいスナップショットはそのタブの古いものに取って代わる。解決可能なのは最新の
        // 名前空間だけなので、ページが変化しても異なるスナップショットの参照が混ざることはない。
        self.store.update_target(session, target_id, |rec| {
            if let Some(tab) = rec.tabs.get_mut(tab_id) {
                tab.snapshots.clear();
                tab.snapshots.insert(
                    snapshot_id,
                    SnapshotRecord {
                        id: snapshot_id,
                        generation: record.generation,
                        url: url.clone(),
                        refs,
                        semantic: None,
                        semantic_root_identity: None,
                        continuations: HashMap::new(),
                    },
                );
            }
        });
        Ok(SnapshotOutcome {
            snapshot_id,
            url,
            refs: listed,
            truncated,
            oopif,
        })
    }

    // 【補足】1 つの CDP セッション（タブ本体または OOPIF の子）について、セマンティックな文書モデルを組み立てる。
    // 1) DOMSnapshot.captureSnapshot（計算済みスタイル・描画順・矩形）と Page.getLayoutMetrics を並行取得
    //    （`tokio::try_join!` は複数の非同期処理を同時に待ち、どれかが失敗したら即エラーにする）
    // 2) DOM・レイアウト・ビューポートの索引を作る（semantic.rs）
    // 3) フレームごとに Accessibility.getFullAXTree（アクセシビリティツリー）を取得し、索引と合成して SemanticDocument にまとめる
    //    フレームツリーが無い場合はメインフレームだけを「未証明」として扱う
    async fn collect_semantic_session(
        &self,
        conn: &Arc<CdpConnection>,
        cdp_session: &str,
        document: &Value,
        tree: Option<&LocalFrameTree>,
        oopif_target_id: Option<&str>,
    ) -> Result<SemanticDocument, BrowserRefusal> {
        let root = document.get("root").cloned().unwrap_or(Value::Null);
        let styles = SEMANTIC_COMPUTED_STYLES
            .iter()
            .map(|value| Value::String((*value).to_owned()))
            .collect::<Vec<_>>();
        let (layout, metrics) = tokio::try_join!(
            conn.call(
                Some(cdp_session),
                "DOMSnapshot.captureSnapshot",
                json!({
                    "computedStyles": styles,
                    "includePaintOrder": true,
                    "includeDOMRects": true
                }),
            ),
            conn.call(Some(cdp_session), "Page.getLayoutMetrics", json!({})),
        )
        .map_err(|error| route_err("semantic layout collection failed", error))?;
        let dom = build_dom_index(&root);
        let layout = build_layout_index(&layout);
        let viewport = parse_viewport(&metrics);

        let identities = tree.map(LocalFrameTree::identities).unwrap_or_default();
        let mut result = SemanticDocument::default();
        if identities.is_empty() {
            let ax = conn
                .call(Some(cdp_session), "Accessibility.getFullAXTree", json!({}))
                .await
                .map_err(|error| route_err("Accessibility.getFullAXTree failed", error))?;
            result = compose_accessibility_tree(
                &ax,
                &dom,
                &layout,
                &viewport,
                FrameRef::main_unproven(),
            );
        } else {
            for (index, identity) in identities.into_iter().enumerate() {
                let ax = conn
                    .call(
                        Some(cdp_session),
                        "Accessibility.getFullAXTree",
                        json!({ "frameId": identity.frame_id }),
                    )
                    .await
                    .map_err(|error| route_err("Accessibility.getFullAXTree failed", error))?;
                let kind = if oopif_target_id.is_some() {
                    FrameKind::Oopif
                } else if index == 0 {
                    FrameKind::Main
                } else {
                    FrameKind::Iframe
                };
                let mut frame_document = compose_accessibility_tree(
                    &ax,
                    &dom,
                    &layout,
                    &viewport,
                    FrameRef {
                        kind,
                        oopif_target_id: oopif_target_id.map(str::to_owned),
                        identity: Some(identity),
                    },
                );
                if index > 0 {
                    frame_document.css_hidden_dom_count = 0;
                }
                result.extend(frame_document);
            }
        }
        Ok(result)
    }

    // 【補足】DOM 全体を取得する。戻り値の bool は「完全に一度で取れたか」。
    // 巨大・深すぎる DOM やタイムアウトで失敗した場合は、深さを段階的に浅くして再試行し、
    // 取れたら hydrate_semantic_document で欠けた部分を追加取得する（その場合 bool は false）。
    async fn semantic_document(
        &self,
        conn: &Arc<CdpConnection>,
        cdp_session: &str,
    ) -> Result<(Value, bool), BrowserRefusal> {
        match conn
            .call(
                Some(cdp_session),
                "DOM.getDocument",
                json!({ "depth": -1, "pierce": true }),
            )
            .await
        {
            Ok(document) => Ok((document, true)),
            Err(error) if is_semantic_document_fallback_error(&error) => {
                let mut last_size_error = error.to_string();
                let fallback_depths = if is_semantic_document_timeout_error(&error) {
                    SEMANTIC_DOM_TIMEOUT_FALLBACK_DEPTHS
                } else {
                    SEMANTIC_DOM_FALLBACK_DEPTHS
                };
                for depth in fallback_depths {
                    match conn
                        .call(
                            Some(cdp_session),
                            "DOM.getDocument",
                            json!({ "depth": depth, "pierce": true }),
                        )
                        .await
                    {
                        Ok(document) => {
                            let document = self
                                .hydrate_semantic_document(conn, cdp_session, document)
                                .await?;
                            return Ok((document, false));
                        }
                        Err(error) if is_semantic_document_fallback_error(&error) => {
                            last_size_error = error.to_string();
                        }
                        Err(error) => {
                            return Err(route_err("bounded DOM.getDocument fallback failed", error))
                        }
                    }
                }
                Err(route_err(
                    "bounded DOM.getDocument fallback exhausted every accepted depth",
                    last_size_error,
                ))
            }
            Err(error) => Err(route_err("DOM.getDocument failed", error)),
        }
    }

    // 【補足】浅い深さで取得した DOM の「子が欠けたノード」を DOM.describeNode で 1 つずつ追加取得し、JSON に埋め戻す。
    // 制限: 全体で 2 秒、最大 MAX_SEMANTIC_DOM_HYDRATION_CALLS 回、同じノードは 1 回だけ（attempted で管理）。
    // 制限に達したら途中までの結果を返す（完全でないことは呼び出し側の document_complete=false で伝わる）。
    // `attempted.insert(x)` は新規追加なら true を返すので、`find` と組み合わせて「未試行の最初のノード」を選べる。
    async fn hydrate_semantic_document(
        &self,
        conn: &Arc<CdpConnection>,
        cdp_session: &str,
        mut document: Value,
    ) -> Result<Value, BrowserRefusal> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut attempted = HashSet::new();
        for _ in 0..MAX_SEMANTIC_DOM_HYDRATION_CALLS {
            let mut scan = DomCoverageScan::default();
            scan_dom_coverage(&document, &mut scan);
            if scan.budget_exhausted {
                break;
            }
            let Some(backend_node_id) = scan
                .truncated
                .into_iter()
                .find(|backend_node_id| attempted.insert(*backend_node_id))
            else {
                break;
            };
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let response = match tokio::time::timeout(
                deadline - now,
                conn.call(
                    Some(cdp_session),
                    "DOM.describeNode",
                    json!({
                        "backendNodeId": backend_node_id,
                        "depth": SEMANTIC_DOM_HYDRATION_DEPTH,
                        "pierce": true
                    }),
                ),
            )
            .await
            {
                Err(_) => break,
                Ok(Ok(response)) => response,
                Ok(Err(error)) if is_semantic_document_size_error(&error) => continue,
                Ok(Err(error)) => {
                    return Err(route_err("DOM.describeNode hydration failed", error))
                }
            };
            let Some(node) = response.get("node") else {
                continue;
            };
            let _ = replace_dom_node(&mut document, backend_node_id, node);
        }
        Ok(document)
    }

    // These values form one semantic snapshot envelope; keeping them explicit
    // makes the stored reference index and reported metadata auditable together.
    // これらの値は一つの意味的スナップショットの応答形式を構成する。各値を明示して、
    // 保存した参照のインデックスと報告するメタデータを突き合わせて確認できるようにする。
    #[allow(clippy::too_many_arguments)]
    fn semantic_outcome(
        &self,
        snapshot_id: u64,
        url: String,
        title: String,
        page: super::semantic::SemanticPage,
        document_complete: bool,
        scope: &'static str,
        oopif: OopifStatus,
        start_index: u32,
    ) -> (SemanticSnapshotOutcome, HashMap<u32, RefEntry>) {
        // 【補足】ページ（予算内で選ばれたノード）を参照に変換する。操作（actions）を持つノードは refs、
        // 持たない本文などは content_refs に分ける。続きがあれば `bc-<UUID>` 形式の継続トークンを発行する。
        // start_index は継続取得時に既存の参照番号と重ならないようにするための開始番号。
        let mut stored_refs = HashMap::new();
        let mut refs = Vec::new();
        let mut content_refs = Vec::new();
        for (position, node) in page.selected.iter().enumerate() {
            let Some(entry) = node.to_ref_entry() else {
                continue;
            };
            let index = start_index.saturating_add(position as u32);
            let external = format_ref(snapshot_id, index);
            stored_refs.insert(index, entry);
            let listed = SemanticListedRef {
                external,
                node: node.clone(),
            };
            if node.actions.is_empty() {
                content_refs.push(listed);
            } else {
                refs.push(listed);
            }
        }
        let complete = document_complete && page.next_offset.is_none();
        (
            SemanticSnapshotOutcome {
                snapshot_id,
                url,
                title,
                outline: page.outline,
                refs,
                content_refs,
                complete,
                scope,
                selected_nodes: page.selected_nodes,
                total_nodes: page.total_nodes,
                omissions: page.omissions,
                continuation: page.next_offset.map(|_| format!("bc-{}", Uuid::new_v4())),
                oopif,
            },
            stored_refs,
        )
    }

    // 【補足】セマンティックスナップショット（アクセシビリティツリーを主体にしたページの要約）を取得する。
    // 2 つのモードがある:
    //   A) continuation 指定: 前回の結果の続き（次のページ分）を返す。保存済みの SemanticDocument を再利用し、
    //      ページ遷移していないか（メインフレームの識別情報）だけを再確認する。scope_ref / query との併用は不可
    //   B) 新規取得: DOM・レイアウト・アクセシビリティツリーを集めて SemanticDocument を作り（OOPIF の子も合成）、
    //      scope_ref（部分木）・query（検索語）・既定（ビューポート）のいずれかの範囲で最初のページを返す
    // どちらも結果の参照は store のスナップショットに保存され、後の操作ツールが ref で要素を指定できる。
    // 【注意】下のエラーメッセージ文字列には元のソースのまま `\n+` が含まれている（行継続 `\` の書き損じと思われる【推測】）。
    pub(crate) async fn snapshot_tab_semantic(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
        scope_ref: Option<&str>,
        query: Option<&str>,
        continuation: Option<&str>,
    ) -> Result<SemanticSnapshotOutcome, BrowserRefusal> {
        if let Some(token) = continuation {
            if scope_ref.is_some() || query.is_some() {
                return Err(refuse(
                    BrowserRefusalCode::BrowserRefStale,
                    "continuation cannot be combined with a new scope_ref or query",
                ));
            }
            let (snapshot, continuation) = self
                .store
                .resolve_semantic_continuation(session, target_id, tab_id, token)?;
            let record = self.store.get_target(session, target_id)?;
            let tab = record.tabs.get(tab_id).cloned().ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserTabNotFound,
                    format!("tab {tab_id} is not known for target {target_id}"),
                )
            })?;
            if let Some(identity) = &snapshot.semantic_root_identity {
                let conn = self.connection_for_record(session, &record).await?;
                let cdp_session = self.attach(&conn, &tab.cdp_target_id).await?;
                let tree = self.local_frame_tree(&conn, &cdp_session).await.map_err(|error| {
                    match error {
                        FrameTreeError::Unsupported => refuse(
                            BrowserRefusalCode::BrowserRouteUnavailable,
                            "the browser no longer reports its frame tree, so the semantic \n+                             continuation's document identity cannot be re-proven",
                        ),
                        FrameTreeError::Failed(error) => route_err(
                            "Page.getFrameTree failed during semantic continuation revalidation",
                            error,
                        ),
                    }
                })?;
                if !tree.proves(identity) {
                    self.store
                        .invalidate_tab_snapshots(session, target_id, tab_id);
                    return Err(refuse(
                        BrowserRefusalCode::BrowserRefStale,
                        "the page navigated since this semantic continuation was minted; \n+                         re-run get_browser_state to start a fresh snapshot",
                    ));
                }
            }
            let document = snapshot.semantic.clone().ok_or_else(|| {
                refuse(
                    BrowserRefusalCode::BrowserRefStale,
                    "the continuation no longer has semantic snapshot state",
                )
            })?;
            let page = document.page(
                continuation.offset,
                DEFAULT_SEMANTIC_NODE_BUDGET,
                continuation.query.as_deref(),
                continuation.scope_backend_node_id,
            );
            let start_index = snapshot
                .refs
                .keys()
                .max()
                .copied()
                .map_or(0, |value| value.saturating_add(1));
            let oopif = if continuation.oopif_supported {
                OopifStatus::Attached(continuation.oopif_frames)
            } else {
                OopifStatus::Unsupported
            };
            let next_offset = page.next_offset;
            let (outcome, new_refs) = self.semantic_outcome(
                snapshot.id,
                snapshot.url.clone(),
                tab.title,
                page,
                document.complete,
                "continuation",
                oopif,
                start_index,
            );
            let next_token = outcome.continuation.clone();
            self.store.update_target(session, target_id, |record| {
                if let Some(stored) = record
                    .tabs
                    .get_mut(tab_id)
                    .and_then(|tab| tab.snapshots.get_mut(&snapshot.id))
                {
                    stored.continuations.remove(token);
                    stored.refs.extend(new_refs);
                    if let (Some(token), Some(offset)) = (next_token, next_offset) {
                        stored.continuations.insert(
                            token,
                            SemanticContinuation {
                                offset,
                                query: continuation.query.clone(),
                                scope_backend_node_id: continuation.scope_backend_node_id,
                                oopif_supported: continuation.oopif_supported,
                                oopif_frames: continuation.oopif_frames,
                            },
                        );
                    }
                }
            });
            return Ok(outcome);
        }

        let scope_backend_node_id = match scope_ref {
            Some(external) => Some(
                self.store
                    .resolve_ref(session, target_id, tab_id, external)?
                    .backend_node_id,
            ),
            None => None,
        };
        let record = self.store.get_target(session, target_id)?;
        let tab = record.tabs.get(tab_id).cloned().ok_or_else(|| {
            refuse(
                BrowserRefusalCode::BrowserTabNotFound,
                format!("tab {tab_id} is not known for target {target_id}"),
            )
        })?;
        let conn = self.connection_for_record(session, &record).await?;
        let cdp_session = self.attach(&conn, &tab.cdp_target_id).await?;
        let (document, document_complete) = self.semantic_document(&conn, &cdp_session).await?;
        let root = document.get("root").cloned().unwrap_or(Value::Null);
        let url = root
            .get("documentURL")
            .and_then(Value::as_str)
            .unwrap_or(&tab.url)
            .to_owned();
        let local_tree = match self.local_frame_tree(&conn, &cdp_session).await {
            Ok(tree) => Some(tree),
            Err(FrameTreeError::Unsupported) => None,
            Err(FrameTreeError::Failed(error)) => {
                return Err(route_err("Page.getFrameTree failed", error))
            }
        };
        let semantic_root_identity = local_tree.as_ref().map(LocalFrameTree::main_identity);
        let mut semantic = self
            .collect_semantic_session(&conn, &cdp_session, &document, local_tree.as_ref(), None)
            .await?;
        semantic.complete &= document_complete;

        // 【補足】OOPIF の子ごとに同じ収集を行う。子の識別情報や文書が取れない場合は、全体を失敗させずに
        // unprovable_frame_count を増やして complete=false にする（取れた部分だけで結果を返す）。
        let oopif = if local_tree.is_some() {
            match self.attached_iframe_children(&conn, &cdp_session).await {
                Ok(children) => {
                    let mut attached = 0;
                    for child in &children {
                        let child_tree = match self.local_frame_tree(&conn, &child.session_id).await
                        {
                            Ok(tree) => tree,
                            Err(_) => {
                                semantic.unprovable_frame_count += 1;
                                semantic.complete = false;
                                continue;
                            }
                        };
                        let (child_document, child_complete) =
                            match self.semantic_document(&conn, &child.session_id).await {
                                Ok(document) => document,
                                Err(_) => {
                                    semantic.unprovable_frame_count += 1;
                                    semantic.complete = false;
                                    continue;
                                }
                            };
                        match self
                            .collect_semantic_session(
                                &conn,
                                &child.session_id,
                                &child_document,
                                Some(&child_tree),
                                Some(&child.target_id),
                            )
                            .await
                        {
                            Ok(document) => {
                                let mut document = document;
                                document.complete &= child_complete;
                                semantic.extend(document);
                                attached += 1;
                            }
                            Err(_) => {
                                semantic.unprovable_frame_count += 1;
                                semantic.complete = false;
                            }
                        }
                    }
                    let _ = conn
                        .call(
                            Some(&cdp_session),
                            "Target.setAutoAttach",
                            json!({
                                "autoAttach": false,
                                "waitForDebuggerOnStart": false,
                                "flatten": true
                            }),
                        )
                        .await;
                    for child in &children {
                        let _ = conn
                            .call(
                                Some(&cdp_session),
                                "Target.detachFromTarget",
                                json!({ "sessionId": child.session_id }),
                            )
                            .await;
                    }
                    OopifStatus::Attached(attached)
                }
                Err(AttachError::Unsupported) => OopifStatus::Unsupported,
                Err(AttachError::Failed(error)) => {
                    return Err(route_err("Target.setAutoAttach failed", error))
                }
            }
        } else {
            OopifStatus::Unsupported
        };

        let page = semantic.page(
            0,
            DEFAULT_SEMANTIC_NODE_BUDGET,
            query,
            scope_backend_node_id,
        );
        let next_offset = page.next_offset;
        let snapshot_id = self.store.mint_snapshot_id();
        let scope = if scope_ref.is_some() {
            "subtree"
        } else if query.is_some() {
            "query"
        } else {
            "viewport"
        };
        let (outcome, refs) = self.semantic_outcome(
            snapshot_id,
            url.clone(),
            tab.title.clone(),
            page,
            semantic.complete,
            scope,
            oopif,
            0,
        );
        let continuation_token = outcome.continuation.clone();
        self.store
            .update_target(session, target_id, |stored_target| {
                if let Some(stored_tab) = stored_target.tabs.get_mut(tab_id) {
                    let mut continuations = HashMap::new();
                    if let (Some(token), Some(offset)) = (continuation_token, next_offset) {
                        continuations.insert(
                            token,
                            SemanticContinuation {
                                offset,
                                query: query.map(str::to_owned),
                                scope_backend_node_id,
                                oopif_supported: matches!(oopif, OopifStatus::Attached(_)),
                                oopif_frames: oopif.frames(),
                            },
                        );
                    }
                    stored_tab.snapshots.clear();
                    stored_tab.snapshots.insert(
                        snapshot_id,
                        SnapshotRecord {
                            id: snapshot_id,
                            generation: record.generation,
                            url,
                            refs,
                            semantic: Some(semantic),
                            semantic_root_identity,
                            continuations,
                        },
                    );
                }
            });
        Ok(outcome)
    }
}

/// Attribute names that make an element interactive-enough to ref.
///
/// 存在すれば要素を参照の発行に足る操作対象とみなす属性名。
const INTERACTIVE_ATTRS: &[&str] = &["onclick", "role", "contenteditable", "tabindex", "href"];
/// Element names always considered interactive.
///
/// 常に操作可能とみなす要素名。
const INTERACTIVE_TAGS: &[&str] = &[
    "a", "button", "input", "select", "textarea", "option", "summary", "label",
];
/// Attributes surfaced into the human-readable ref label.
///
/// 人が読める参照のラベルに表示する属性。
const LABEL_ATTRS: &[&str] = &[
    "aria-label",
    "placeholder",
    "name",
    "id",
    "type",
    "value",
    "href",
    "role",
];

/// One interactive element found by the composed DOM walk, before
/// frame identity has been resolved against the frame tree.
///
/// 合成した DOM の走査で見つかった操作可能な要素一つ。
/// フレームツリーと照合してフレームの識別情報を確定する前の状態である。
struct CollectedNode {
    backend_node_id: i64,
    node_name: String,
    label: Option<String>,
    /// Frame id of the containing frame when known (from the iframe
    /// element's / document's `frameId`).
    ///
    /// 判明している場合、要素を含むフレームの ID。
    /// iframe 要素または文書の `frameId` から取得する。
    frame_id: Option<String>,
    /// Whether the node lives in the session's root frame (as opposed
    /// to a descended same-process `contentDocument`).
    ///
    /// ノードがセッションのルートフレームに属するかどうか。走査で
    /// 降りた同一プロセスの `contentDocument` 内にある場合と区別する。
    in_root_frame: bool,
}

/// Walk a pierced `DOM.getDocument` node tree collecting interactive
/// elements in document order. Composition rules:
/// - `shadowRoots` are descended (composed into their host's frame),
///   except user-agent shadow roots (internal control chrome).
/// - Same-process iframes are descended via `contentDocument`, tagged
///   with the child frame's id.
/// - OOPIF placeholders (iframe elements without a `contentDocument`)
///   are NOT descended here — they are reached only through
///   capability-tested child sessions.
///
/// `DOM.getDocument` で境界をまたいで取得したノードツリーを走査し、
/// 操作可能な要素を文書順に集める。次の規則で内容を組み合わせる。
/// `shadowRoots` は配下までたどり、ホストのフレームに組み込む。
/// コントロールの内部 UI に当たるユーザーエージェントのシャドウルートは除く。
/// 同一プロセスの iframe は `contentDocument` を通じて
/// 配下までたどり、子フレームの ID を付ける。
/// `contentDocument` がない iframe 要素、すなわち OOPIF のプレースホルダーに
/// は、ここでは降りない。機能を検査した子セッションを通じてのみ到達する。
fn collect_interactive(
    node: &Value,
    frame_id: Option<&str>,
    in_root_frame: bool,
    out: &mut Vec<CollectedNode>,
) {
    // 【補足】nodeType 1 = 要素ノード（ELEMENT_NODE）。9 = 文書、11 = 文書フラグメント（シャドウルート）。
    // CDP の attributes は ["name1","value1","name2","value2",...] という平坦な配列なので、
    // `chunks_exact(2)` で 2 個ずつ組にして属性名を探す。
    // 操作可能と判定する条件: タグ名が INTERACTIVE_TAGS に含まれる、または INTERACTIVE_ATTRS の属性を持つ。
    // ラベルは LABEL_ATTRS の属性を `key=value` 形式で空白区切りに連結したもの（例: `aria-label=Submit`）。
    let node_type = node.get("nodeType").and_then(Value::as_i64).unwrap_or(0);
    if node_type == 1 {
        let name = node
            .get("nodeName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let attrs: Vec<String> = node
            .get("attributes")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let attr = |key: &str| -> Option<&str> {
            attrs
                .chunks_exact(2)
                .find(|kv| kv[0].eq_ignore_ascii_case(key))
                .map(|kv| kv[1].as_str())
        };
        let interactive = INTERACTIVE_TAGS.contains(&name.as_str())
            || INTERACTIVE_ATTRS.iter().any(|a| attr(a).is_some());
        if interactive {
            if let Some(backend) = node.get("backendNodeId").and_then(Value::as_i64) {
                let label = LABEL_ATTRS
                    .iter()
                    .filter_map(|k| attr(k).map(|v| format!("{k}={v}")))
                    .collect::<Vec<_>>()
                    .join(" ");
                out.push(CollectedNode {
                    backend_node_id: backend,
                    node_name: name,
                    label: (!label.is_empty()).then_some(label),
                    frame_id: frame_id.map(str::to_owned),
                    in_root_frame,
                });
            }
        }
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_interactive(child, frame_id, in_root_frame, out);
        }
    }
    if let Some(shadow_roots) = node.get("shadowRoots").and_then(Value::as_array) {
        for shadow_root in shadow_roots {
            if shadow_root.get("shadowRootType").and_then(Value::as_str) == Some("user-agent") {
                continue;
            }
            collect_interactive(shadow_root, frame_id, in_root_frame, out);
        }
    }
    if let Some(content_document) = node.get("contentDocument") {
        // Same-process iframe. The child frame id lives on the iframe
        // element (and again on the content document); without it the
        // frame's identity is unprovable and its refs get omitted.
        // 同一プロセスの iframe。子フレームの ID は iframe 要素とそのコンテンツ文書の
        // 両方にある。それがなければフレームを識別する根拠が得られず、その参照は除外する。
        let child_frame_id = node
            .get("frameId")
            .or_else(|| content_document.get("frameId"))
            .and_then(Value::as_str);
        collect_interactive(content_document, child_frame_id, false, out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】ウィンドウ (100,50, 1000x800)、ビューポート 980x700 のとき、横の余白 (1000-980)/2=10、
    // 上の余白 800-700=100 なので、ページ内 (240,120) → 画面 (100+10+240, 50+100+120) = (350,270) になることを確認する。
    #[test]
    fn viewport_point_maps_below_browser_chrome_in_live_native_bounds() {
        let point = viewport_point_to_screen(
            Rect::new(100.0, 50.0, 1000.0, 800.0),
            &json!({
                "cssVisualViewport": {
                    "clientWidth": 980.0,
                    "clientHeight": 700.0
                }
            }),
            240.0,
            120.0,
        );
        assert_eq!(point, Some((350.0, 270.0)));
    }

    // 【補足】ビューポートがウィンドウより大きい（余白が負＝計算の前提が崩れている）場合と、
    // 点がビューポートの外にある場合に None（カーソルを表示しない）となることを確認する。
    #[test]
    fn viewport_point_refuses_untrustworthy_or_out_of_view_geometry() {
        let native = Rect::new(0.0, 0.0, 800.0, 600.0);
        assert_eq!(
            viewport_point_to_screen(
                native,
                &json!({"cssVisualViewport":{"clientWidth":900.0,"clientHeight":600.0}}),
                10.0,
                10.0,
            ),
            None
        );
        assert_eq!(
            viewport_point_to_screen(
                native,
                &json!({"cssVisualViewport":{"clientWidth":800.0,"clientHeight":500.0}}),
                801.0,
                10.0,
            ),
            None
        );
    }

    // 【補足】DOM.getDocument の応答を模したテスト用データ。含まれるもの:
    // 通常のボタン(10)、open シャドウルート内のボタン(20)、user-agent シャドウルートを持つ input(21, 内部の 22 は除外対象)、
    // 操作不可の span(24)、同一プロセス iframe 内のボタン(30)、contentDocument の無い OOPIF プレースホルダー(14)。
    fn fixture_doc() -> Value {
        json!({
            "nodeType": 9,
            "nodeName": "#document",
            "frameId": "F_MAIN",
            "children": [{
                "nodeType": 1,
                "nodeName": "HTML",
                "backendNodeId": 1,
                "children": [
                    {
                        "nodeType": 1,
                        "nodeName": "BUTTON",
                        "backendNodeId": 10,
                        "attributes": ["aria-label", "Submit"],
                    },
                    {
                        "nodeType": 1,
                        "nodeName": "DIV",
                        "backendNodeId": 11,
                        "shadowRoots": [{
                            "nodeType": 11,
                            "nodeName": "#document-fragment",
                            "shadowRootType": "open",
                            "backendNodeId": 12,
                            "children": [{
                                "nodeType": 1,
                                "nodeName": "BUTTON",
                                "backendNodeId": 20,
                                "attributes": ["aria-label", "Shadow Go"],
                            }]
                        }]
                    },
                    {
                        "nodeType": 1,
                        "nodeName": "INPUT",
                        "backendNodeId": 21,
                        "attributes": ["type", "text"],
                        "shadowRoots": [{
                            "nodeType": 11,
                            "nodeName": "#document-fragment",
                            "shadowRootType": "user-agent",
                            "backendNodeId": 23,
                            "children": [{
                                "nodeType": 1,
                                "nodeName": "DIV",
                                "backendNodeId": 22,
                                "attributes": ["role", "button"],
                            }]
                        }]
                    },
                    {
                        "nodeType": 1,
                        "nodeName": "SPAN",
                        "backendNodeId": 24,
                    },
                    {
                        "nodeType": 1,
                        "nodeName": "IFRAME",
                        "backendNodeId": 13,
                        "frameId": "F_IFRAME",
                        "contentDocument": {
                            "nodeType": 9,
                            "nodeName": "#document",
                            "frameId": "F_IFRAME",
                            "children": [{
                                "nodeType": 1,
                                "nodeName": "BUTTON",
                                "backendNodeId": 30,
                                "attributes": ["id", "inner-btn"],
                            }]
                        }
                    },
                    {
                        "nodeType": 1,
                        "nodeName": "IFRAME",
                        "backendNodeId": 14,
                        "frameId": "F_OOPIF",
                    }
                ]
            }]
        })
    }

    // 【補足】collect_interactive の合成規則を検証する: open シャドウ DOM と同一プロセス iframe は含め、
    // span・user-agent シャドウの中身・OOPIF プレースホルダーは含めないこと。また、シャドウ DOM 内の要素は
    // ホストのフレーム（F_MAIN）に、iframe 内の要素は子フレーム（F_IFRAME）に属すると記録されること。
    #[test]
    fn collector_composes_shadow_dom_and_same_process_iframes() {
        let doc = fixture_doc();
        let mut out = Vec::new();
        collect_interactive(&doc, Some("F_MAIN"), true, &mut out);
        let backends: Vec<i64> = out.iter().map(|e| e.backend_node_id).collect();
        assert_eq!(
            backends,
            vec![10, 20, 21, 30],
            "main button + open-shadow button + input + same-process iframe button; \
             no span, no user-agent shadow content, no OOPIF placeholder descent"
        );
        assert_eq!(out[0].label.as_deref(), Some("aria-label=Submit"));

        let shadow = out.iter().find(|e| e.backend_node_id == 20).unwrap();
        assert!(
            shadow.in_root_frame,
            "shadow DOM composes into its host frame"
        );
        assert_eq!(shadow.frame_id.as_deref(), Some("F_MAIN"));

        let inner = out.iter().find(|e| e.backend_node_id == 30).unwrap();
        assert!(!inner.in_root_frame);
        assert_eq!(inner.frame_id.as_deref(), Some("F_IFRAME"));
    }

    // 【補足】フレームツリー解析の検証: frame id と loader id の組が一致するときだけ proves が true になること、
    // loader id が欠けた子フレームは除外されること、ルートが不正なら解析全体が None になること。
    #[test]
    fn parse_frame_tree_maps_frames_and_omits_malformed_children() {
        let tree = parse_frame_tree(&json!({
            "frameTree": {
                "frame": { "id": "F_MAIN", "loaderId": "L1", "url": "https://a.test/" },
                "childFrames": [
                    { "frame": { "id": "F_CHILD", "loaderId": "L2" } },
                    { "frame": { "id": "F_NO_LOADER" } }
                ]
            }
        }))
        .expect("valid tree");
        assert!(tree.proves(&FrameIdentity {
            frame_id: "F_MAIN".into(),
            loader_id: "L1".into()
        }));
        assert!(tree.proves(&FrameIdentity {
            frame_id: "F_CHILD".into(),
            loader_id: "L2".into()
        }));
        assert!(!tree.proves(&FrameIdentity {
            frame_id: "F_CHILD".into(),
            loader_id: "L9".into()
        }));
        assert!(
            tree.identity_of("F_NO_LOADER").is_none(),
            "a frame without a loader id is unprovable and omitted"
        );
        assert_eq!(tree.main_identity().frame_id, "F_MAIN");

        assert!(
            parse_frame_tree(&json!({ "frameTree": { "frame": { "id": "x" } } })).is_none(),
            "a root without a loader id fails the parse"
        );
        assert!(parse_frame_tree(&json!({})).is_none());
    }

    // 【補足】一時ディレクトリに権限マニフェスト（YAML）を書き出して読み込み、許可オリジン内の URL は通り、
    // リダイレクト先が範囲外（attacker.example）なら BrowserOriginOutsideScope で拒否されること、
    // マニフェストが無い場合も拒否されることを確認する。YAML 対応機能が有効なビルドでだけ実行される。
    #[cfg(feature = "yaml")]
    #[test]
    fn live_browser_origin_decision_refuses_redirect_outside_manifest_scope() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("session-policy.yaml");
        std::fs::write(
            &path,
            r#"
version: 1
mode: bounded
expires_after: 1h
idle_timeout: 10m
resources:
  browser:
    origins: [https://app.example.com]
allow:
  tools: [browser_navigate, browser_click]
"#,
        )
        .unwrap();
        let manifest = crate::session_manifest::load_manifest(&path).unwrap();

        authorize_live_browser_origin(Some(&manifest), "https://app.example.com/work").unwrap(); // 範囲内なので成功
        let refusal =
            authorize_live_browser_origin(Some(&manifest), "https://attacker.example/redirected") // 範囲外なので拒否
                .unwrap_err();
        assert_eq!(refusal.code, BrowserRefusalCode::BrowserOriginOutsideScope);
        // 【補足】マニフェストが無い場合は拒否される。
        assert!(authorize_live_browser_origin(None, "https://app.example.com").is_err());
    }
}
