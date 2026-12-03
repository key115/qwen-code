//! `health_report` — single-call end-to-end driver diagnostics.
//!
//! The point of this tool is to let downstream consumers ship one stable
//! diagnostic call and never have to know qwen-cua-driver internals: specific
//! MCP tool names, TCC field names, bundle IDs, per-platform check
//! matrix. qwen-cua-driver owns the health model entirely; consumers stay
//! thin and the driver evolves freely.
//!
//! ## Stability
//!
//! Output shape is the stable contract — documented inline in the
//! tool's `description`. `schema_version: "1"` is the commitment;
//! future breaking changes go to `"2"`. Adding new `name` values to
//! `checks[]` under the same `schema_version` is non-breaking;
//! consumers must tolerate unknown check names.
//!
//! ## Architecture
//!
//! This module ports the Swift `HealthReportTool` (closed PR #1905) to
//! the canonical Rust workspace. The check matrix differs per platform,
//! so the per-platform crates (`platform-macos`, `platform-windows`,
//! `platform-linux`) supply a [`HealthCheckProvider`] and a list of
//! check names; this module owns the cross-platform skeleton:
//! schema shape, status rollup, include/skip filtering, JSON-RPC tool
//! plumbing, and the text summary.
//!
//! `health_report` は、一度の呼び出しでドライバーを通しで診断する。
//!
//! 利用側は安定した診断呼び出しを一つ組み込めばよく、
//! MCP ツール名、TCC のフィールド名、バンドル ID、OS ごと
//! の検査項目など、qwen-cua-driver の内部を把握する必要が
//! ない。診断モデルの全体をドライバー側で管理することで、
//! 利用側の処理を簡潔に保ち、ドライバーを独立して改良できる。
//!
//! ## 安定性
//!
//! 出力の形式を安定した契約とし、ツールの `description` に
//! 記載する。現在の契約は `schema_version: "1"` で、互換性を
//! 失う変更時には `"2"` に上げる。同じ `schema_version` の
//! まま `checks[]` に新しい `name` を追加しても互換性は
//! 保たれるため、利用側は未知の検査名を許容する必要がある。
//!
//! ## 構成
//!
//! Swift の `HealthReportTool`（クローズ済みの PR #1905）を
//! 標準の Rust ワークスペースに移植した。検査項目は
//! プラットフォームごとに異なるため、`platform-macos`、
//! `platform-windows`、`platform-linux` が [`HealthCheckProvider`] と
//! 検査名の一覧を提供する。このモジュールはスキーマの形、
//! 状態の集約、include/skip による選択、JSON-RPC で
//! のツール呼び出し、テキスト要約を共通に扱う。

// 【補足】このファイルの役割: MCP ツール `health_report`（ドライバーの健康診断）の OS 共通部分。
// - 各 OS の検査本体は crates/platform-macos/src/tools/health_report.rs、
//   crates/platform-windows/src/health_report.rs、crates/platform-linux/src/health_report.rs が
//   HealthCheckProvider トレイトを実装して提供し、各 OS のツール登録処理
//   （platform-*/src/tools/mod.rs や impl_.rs）で HealthReportTool::new(provider) として登録される。
// - 処理の流れ: (1) include/skip 引数を解析 → (2) select_checks で実行対象を決定 →
//   (3) 対象はプロバイダーで実行、対象外は skip 項目にする → (4) compute_overall で全体判定 →
//   (5) JSON（structuredContent）と人間向けテキストを返す。
// - 権限不足など「診断結果が悪い」ことはツールのエラー（isError）ではなく、正常な応答の中身で表す。

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::Arc;

use crate::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};

// ── Canonical check names ────────────────────────────────────────────────────
//
// Constants live here (not on each platform) so the wire format stays
// consistent and downstream consumers can hard-code these strings
// against the documented `schema_version=1` contract.
// ── 正規の検査名 ──
//
// 定数は各プラットフォームで個別に持たずここで定義する。
// 通信形式を揃え、利用側が文書化された `schema_version=1` の
// 契約に従ってこれらの文字列を固定で扱えるようにする。

pub const NAME_BINARY_VERSION: &str = "binary_version";
pub const NAME_PLATFORM_SUPPORTED: &str = "platform_supported";
pub const NAME_SESSION_ACTIVE: &str = "session_active";
pub const NAME_BUNDLE_IDENTITY: &str = "bundle_identity";
pub const NAME_TCC_ACCESSIBILITY: &str = "tcc_accessibility";
pub const NAME_TCC_SCREEN_RECORDING: &str = "tcc_screen_recording";
pub const NAME_AX_CAPABILITY: &str = "ax_capability";
pub const NAME_SCREEN_CAPTURE_CAPABILITY: &str = "screen_capture_capability";

/// Checks whose failure marks the whole report as `failed` (vs
/// `degraded`). Binary, platform, and the MCP session itself are
/// non-negotiable; everything else is degraded.
///
/// This list is fixed across platforms — a "core" check that doesn't
/// apply on a platform simply isn't present in that platform's `names`
/// vector, so the overall rollup ignores it.
///
/// 失敗するとレポート全体が `degraded` でなく `failed` に
/// なる検査。バイナリ、プラットフォーム、MCP セッション自体は
/// 必須で、それ以外の失敗は機能低下として扱う。
///
/// この一覧は全プラットフォームで共通。その OS で
/// 対象外となる必須検査は `names` のベクターに
/// 含まれないため、全体の判定にも影響しない。
// 【補足】`&'static [&'static str]` は「プログラム終了まで有効な文字列スライスの配列への参照」。
// 定数配列をコピーせずに返すための Rust の型表記（Java の static final String[] に相当）。
pub fn core_check_names() -> &'static [&'static str] {
    &[
        NAME_BINARY_VERSION,
        NAME_PLATFORM_SUPPORTED,
        NAME_SESSION_ACTIVE,
    ]
}

// ── Output model ─────────────────────────────────────────────────────────────
// ── 出力モデル ──

/// Per-check status. Serialized lowercase to match the documented contract.
///
/// 検査ごとの状態。文書の契約に合わせ、小文字でシリアライズする。
// 【補足】`#[derive(...)]` はトレイト実装の自動生成（Java の Lombok の @Data などに近い）。
// Serialize / Deserialize は serde ライブラリによる JSON 変換、
// `#[serde(rename_all = "lowercase")]` で Pass → "pass" のように小文字で出力する。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    Pass,
    Fail,
    Skip,
}

/// Aggregate health verdict. Lowercase wire format.
///
/// 診断結果を集約した全体の判定。通信上は小文字で表す。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Overall {
    Ok,
    Degraded,
    Failed,
}

/// Per-check structured data. Kept as a fixed set of optional fields —
/// not a free-form map — so the JSON shape is statically known. Adding
/// new optional fields here is non-breaking under `schema_version="1"`;
/// removing any documented field would break consumers and gates a
/// version bump.
///
/// 検査ごとの構造化データ。JSON の形を静的に判断できるよう、
/// 自由形式のマップの代わりに固定の省略可能フィールドで
/// 表す。`schema_version="1"` のまま省略可能フィールドを
/// 追加できるが、文書化済みのフィールドを削除すれば互換性を
/// 失うため、バージョンを上げる必要がある。
// 【補足】`skip_serializing_if = "Option::is_none"` により、None のフィールドは JSON に出力しない。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CheckData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_identifier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub architecture: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
}

impl CheckData {
    /// True if no field is set. Used by check authors so an empty
    /// `data` block is omitted from the wire format rather than
    /// serialized as `{}`.
    ///
    /// 設定済みのフィールドが一つもなければ true。
    /// 検査の実装が空の `data` を `{}` として
    /// 送らず、通信形式から省略するために使う。
    pub fn is_empty(&self) -> bool {
        self.bundle_identifier.is_none()
            && self.executable_path.is_none()
            && self.os_version.is_none()
            && self.architecture.is_none()
            && self.display_count.is_none()
            && self.error_detail.is_none()
    }
}

/// One entry in `report.checks[]`.
///
/// `hint` is required on `Fail` (the documented "fail entries carry a
/// remediation step" contract), optional on `Pass`/`Skip`.
///
/// `report.checks[]` の 1 項目。
///
/// 契約上、`Fail` には復旧手順として `hint` が
/// 必須。`Pass` と `Skip` では省略できる。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckEntry {
    pub name: String,
    pub status: CheckStatus,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<CheckData>,
}

impl CheckEntry {
    /// Build a `Pass` entry with no hint and no structured data.
    ///
    /// ヒントも構造化データも持たない `Pass` 項目を構築する。
    // 【補足】`impl Into<String>` を引数に取ると、&str でも String でもそのまま渡せる（呼び出し側の変換を省ける）。
    pub fn pass(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            status: CheckStatus::Pass,
            message: message.into(),
            hint: None,
            data: None,
        }
    }

    /// Build a `Fail` entry. `hint` is required on the contract level —
    /// taking it as a non-`Option` argument makes the requirement
    /// explicit at the call site rather than catching it in a test.
    ///
    /// `Fail` 項目を構築する。契約が必須とする `hint` は、
    /// `Option` を使わず引数に必ず指定させる。
    /// テストを待たず、呼び出す時点で要件が分かる。
    pub fn fail(
        name: impl Into<String>,
        message: impl Into<String>,
        hint: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            status: CheckStatus::Fail,
            message: message.into(),
            hint: Some(hint.into()),
            data: None,
        }
    }

    /// Build a `Skip` entry — used when a check is filtered out by the
    /// caller's `include`/`skip` or doesn't apply to this platform.
    ///
    /// `Skip` 項目を構築する。呼び出し元の `include` または `skip` で
    /// 対象外になった場合や、そのプラットフォームに当てはまらない場合に使う。
    pub fn skip(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            status: CheckStatus::Skip,
            message: message.into(),
            hint: None,
            data: None,
        }
    }

    /// Attach structured `data`. Empty payloads are dropped so the wire
    /// format stays clean.
    ///
    /// 構造化された `data` を添付する。空の
    /// ペイロードは通信上の項目から省略する。
    pub fn with_data(mut self, data: CheckData) -> Self {
        if !data.is_empty() {
            self.data = Some(data);
        }
        self
    }
}

/// Top-level `health_report` payload.
///
/// JSON shape is the consumer-facing contract documented in the tool's
/// description. Field-rename in serde keeps the snake_case wire format
/// regardless of Rust naming.
///
/// `health_report` の最上位ペイロード。
///
/// JSON の形はツールの説明に記された利用側との
/// 契約である。serde のフィールド名指定により、Rust 側の
/// 名前にかかわらず通信上はスネークケースにする。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Report {
    pub schema_version: String,
    pub platform: String,
    pub driver_version: String,
    pub overall: Overall,
    pub checks: Vec<CheckEntry>,
}

// ── Provider trait ───────────────────────────────────────────────────────────
// ── プロバイダーのトレイト ──

/// Per-platform contract: list the canonical check names this platform
/// supports, and run a single check by name.
///
/// Implementations live in each `platform-*` crate so the
/// platform-specific TCC / UIA / AT-SPI / SCK plumbing stays out of the
/// core. Implementations must return entries for every name in their
/// `check_names()`; the dispatcher does not synthesize results.
///
/// 各プラットフォームの契約。サポートする正規の
/// 検査名を列挙し、名前を指定して検査を一つ実行する。
///
/// プラットフォーム固有の TCC、UIA、AT-SPI、SCK の処理をコアから
/// 切り離すため、実装はそれぞれの `platform-*` クレートに置く。
/// 実装は `check_names()` に挙げたすべての名前に対して項目を
/// 返さなければならない。ディスパッチャーが結果を補うことはない。
#[async_trait]
pub trait HealthCheckProvider: Send + Sync {
    /// The platform tag for the `Report.platform` field — `"darwin"`,
    /// `"win32"`, or `"linux"`. The documented stable contract.
    ///
    /// `Report.platform` フィールドに使用するプラットフォームのタグ。文書化した
    /// 安定した契約として `"darwin"`、`"win32"`、`"linux"` のいずれかを使う。
    fn platform(&self) -> &'static str;

    /// Canonical check names, in the run order the consumer should see
    /// reflected back in `report.checks[]`.
    ///
    /// 正規の検査名。利用側が `report.checks[]` で
    /// 受け取るべき実行順に並べる。
    fn check_names(&self) -> &'static [&'static str];

    /// Run a single check by name. The dispatcher only forwards names
    /// from `check_names()`; provider authors do not need to handle
    /// unknown names defensively.
    ///
    /// 名前を指定した検査を一つ実行する。ディスパッチャーが
    /// 転送するのは `check_names()` に含まれる名前だけなので、
    /// プロバイダーの実装で未知の名前に備える必要はない。
    async fn run_check(&self, name: &str) -> CheckEntry;
}

// ── Filter / rollup logic ────────────────────────────────────────────────────
// ── 検査の選択と結果の集約 ──

/// Decide which checks the call should actually run.
///
///   - `include` wins if non-empty: run exactly the canonical names
///     that intersect `include`. Unknown names in `include` are
///     silently ignored (forward-compat — a consumer may know a name
///     from a newer driver build).
///   - Otherwise `skip` filters out from the full canonical list.
///   - Empty filters → run everything.
///
/// 呼び出しで実際に実行する検査を決める。
///
///   - `include` が空でなければ優先し、正規の検査名と `include` に
/// 共通するものだけを実行する。`include` に未知の名前が
/// あっても黙って無視する。利用側が新しいドライバーの
/// 検査名を知っている場合に備えるためである。
///   - それ以外は正規の全検査から `skip` に該当するものを除外する。
///   - どのフィルターも空ならすべて実行する。
// 【補足】`BTreeSet` は要素を順序付きで保持する集合（Java の TreeSet に相当）。
// intersection（積集合）/ difference（差集合）で include / skip を適用する。
pub fn select_checks(
    all_checks: &[&str],
    include: &BTreeSet<String>,
    skip: &BTreeSet<String>,
) -> BTreeSet<String> {
    let all: BTreeSet<String> = all_checks.iter().map(|s| (*s).to_owned()).collect();
    if !include.is_empty() {
        return all.intersection(include).cloned().collect();
    }
    if !skip.is_empty() {
        return all.difference(skip).cloned().collect();
    }
    all
}

/// Roll per-check statuses up into the documented overall verdict.
///
/// 検査ごとの状態を集約し、文書で規定した全体の判定を求める。
// 【補足】判定規則: 必須検査（core_check_names）が 1 つでも fail → Failed、
// それ以外の検査だけが fail → Degraded、fail が無ければ（skip のみでも）Ok。
pub fn compute_overall(checks: &[CheckEntry]) -> Overall {
    let core: BTreeSet<&str> = core_check_names().iter().copied().collect();
    let mut any_fail = false;
    let mut any_core_fail = false;
    for entry in checks {
        if entry.status != CheckStatus::Fail {
            continue;
        }
        any_fail = true;
        if core.contains(entry.name.as_str()) {
            any_core_fail = true;
        }
    }
    if any_core_fail {
        return Overall::Failed;
    }
    if any_fail {
        return Overall::Degraded;
    }
    Overall::Ok
}

/// Pull a `BTreeSet<String>` out of a JSON value, treating non-array
/// inputs and non-string items as empty. Used to parse the optional
/// `include` / `skip` arguments.
///
/// JSON 値から `BTreeSet<String>` を取り出す。
/// 配列でなければ空とし、文字列以外の要素は無視する。
/// 省略可能な `include` と `skip` の解析に使う。
pub fn parse_string_set(v: Option<&Value>) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    // 【補足】`let Some(Value::Array(items)) = v else { ... };` は let-else 構文。
    // パターンに一致しなければ else ブロックで早期 return する（Java のガード節に相当）。
    let Some(Value::Array(items)) = v else {
        return out;
    };
    for item in items {
        if let Some(s) = item.as_str() {
            out.insert(s.to_owned());
        }
    }
    out
}

// ── Text summary ─────────────────────────────────────────────────────────────
// ── テキスト要約 ──

/// Compact human-readable summary of a report, for clients squinting at
/// MCP traces. `structuredContent` is the authoritative wire format;
/// this text is decorative.
///
/// MCP のトレースを読む人向けの簡潔な診断要約。
/// 正式な通信形式は `structuredContent` で
/// あり、このテキストは読みやすさを補う。
pub fn text_summary(report: &Report) -> String {
    let overall_icon = match report.overall {
        Overall::Ok => "✅",
        Overall::Degraded => "⚠️",
        Overall::Failed => "❌",
    };
    let overall_word = match report.overall {
        Overall::Ok => "ok",
        Overall::Degraded => "degraded",
        Overall::Failed => "failed",
    };
    let mut lines = vec![format!(
        "{overall_icon} qwen-cua-driver {} on {} — {overall_word}",
        report.driver_version, report.platform
    )];
    for entry in &report.checks {
        let icon = match entry.status {
            CheckStatus::Pass => "✅",
            CheckStatus::Fail => "❌",
            CheckStatus::Skip => "⏭",
        };
        lines.push(format!("  {icon} {}: {}", entry.name, entry.message));
    }
    lines.join("\n")
}

// ── The MCP tool ─────────────────────────────────────────────────────────────
// ── MCP ツール ──

/// Cross-platform `health_report` MCP tool. The platform-specific bits
/// (which checks to run, how to run each one) are supplied by the
/// `HealthCheckProvider` passed at construction time.
///
/// 複数のプラットフォームで動作する `health_report` MCP ツール。
/// 対象の検査やその実行方法など、OS 固有の部分は
/// 構築時に渡す `HealthCheckProvider` が提供する。
pub struct HealthReportTool {
    provider: Arc<dyn HealthCheckProvider>,
}

impl HealthReportTool {
    pub fn new(provider: Arc<dyn HealthCheckProvider>) -> Self {
        Self { provider }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "health_report".into(),
        // The description is part of the public contract — downstream
        // consumers depend on it spelling out `schema_version="1"` and the per-
        // platform check matrix. A test pins this commitment.
        // 説明文も公開契約の一部である。利用側は `schema_version="1"` と
        // プラットフォーム別の検査項目が明記されることを
        // 前提にしており、この約束をテストで固定する。
        description: r#"Single-call end-to-end driver diagnostics. Designed to let downstream consumers ship one stable call instead of stitching together check_permissions, doctor, version, bundle attribution, and platform capability status. On macOS, prompt-capable direct capture is deliberately skipped; use `qwen-cua-driver permissions grant` to verify it explicitly. qwen-cua-driver owns the health model; consumers stay thin.

Input — all optional:
  {
    "include": ["<check_name>", ...],   // run only these
    "skip":    ["<check_name>", ...]    // skip these
  }
If both are given, `include` wins.

Canonical check names:
  macOS  : binary_version, platform_supported, session_active,
           bundle_identity, tcc_accessibility, tcc_screen_recording,
           ax_capability, screen_capture_capability
  Windows: binary_version, platform_supported, session_active,
           ax_capability (via UIA), screen_capture_capability (via DXGI)
  Linux  : binary_version, platform_supported, session_active,
           ax_capability (via AT-SPI), screen_capture_capability (via X11)

Output — stable contract, schema_version="1":
  {
    "schema_version": "1",
    "platform": "darwin" | "win32" | "linux",
    "driver_version": "<semver>",
    "overall": "ok" | "degraded" | "failed",
    "checks": [
      {
        "name": "<one of the canonical names above>",
        "status": "pass" | "fail" | "skip",
        "message": "<one-line summary, always present>",
        "hint": "<remediation step, present when status=fail>",
        "data": { /* check-specific structured fields */ }
      },
      ...
    ]
  }

`overall` rules:
  - `ok`       — every non-skipped check passes
  - `degraded` — at least one non-core check fails (binary is still usable)
  - `failed`   — any core check fails (binary_version, platform_supported, session_active)

Stability: schema_version="1" is the contract. Future breaking changes will be `"2"`. Adding new check names under the same schema_version is non-breaking; consumers must tolerate unknown check names."#.into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "include": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description":
                        "Only run these checks (canonical names). Wins over `skip`."
                },
                "skip": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description":
                        "Skip these checks (canonical names). Ignored when `include` is set."
                }
            },
            "additionalProperties": false,
        }),
        // This is a diagnostic probe; it never mutates driver state.
        // このプローブは診断専用で、ドライバーの状態を変更しない。
        read_only: true,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for HealthReportTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        // 【補足】`self.provider.check_names()` は OS ごとの検査名一覧。
        // ここでの並び順がそのまま出力 checks[] の順になる。
        let include = parse_string_set(args.get("include"));
        let skip = parse_string_set(args.get("skip"));

        let all = self.provider.check_names();
        let to_run = select_checks(all, &include, &skip);

        // Every canonical check appears in the output, even if filtered
        // out — consumers get a complete map of what was considered.
        // フィルターで除外したものを含め、正規の検査はすべて出力に
        // 現れる。利用側はどの項目を検討したかを漏れなく確認できる。
        let mut checks: Vec<CheckEntry> = Vec::with_capacity(all.len());
        for name in all {
            if !to_run.contains(*name) {
                checks.push(CheckEntry::skip(*name, "Skipped by include/skip filter."));
                continue;
            }
            checks.push(self.provider.run_check(name).await);
        }

        // 【補足】`env!("CARGO_PKG_VERSION")` はコンパイル時に Cargo.toml のバージョン文字列を埋め込むマクロ。
        let report = Report {
            schema_version: "1".to_owned(),
            platform: self.provider.platform().to_owned(),
            driver_version: env!("CARGO_PKG_VERSION").to_owned(),
            overall: compute_overall(&checks),
            checks,
        };

        let text = text_summary(&report);
        // 【補足】シリアライズ失敗はほぼ起こらないが、念のためエラー情報を含む最小限の JSON を返す。
        let structured = serde_json::to_value(&report)
            .unwrap_or_else(|_| json!({ "schema_version": "1", "error": "serialize_failed" }));

        // health_report is the consumer's "what's broken?" probe — it
        // must NEVER itself set isError, regardless of how degraded
        // the report is, or consumers can't tell apart "tool broken"
        // from "driver degraded".
        // health_report は、利用側が何の調子が悪いかを調べるため
        // のプローブ。診断結果がどれだけ悪くても、ツールの
        // 応答自体に isError を設定してはならない。ツール自体の
        // 異常とドライバーの機能低下を区別できなくなるためである。
        ToolResult::text(text).with_structured(structured)
    }
}

// ── Tests ────────────────────────────────────────────────────────────────────
// ── テスト ──

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // A platform-agnostic fixture provider used to exercise the
    // dispatcher, filter, and rollup logic without touching any real
    // TCC / UIA / SCK plumbing.
    // 実際の TCC、UIA、SCK を使わず、振り分け、
    // フィルター、集約の処理を試すため
    // の OS に依存しないテストプロバイダー。
    struct FixtureProvider {
        names: &'static [&'static str],
        platform: &'static str,
        // Per-name override: if Some, return this entry; if None, return
        // a vanilla Pass with the canonical name.
        // 名前別の上書き。Some なら指定の項目を、
        // None なら正規の名前を持つ標準の Pass 項目を返す。
        // 【注意: 実装との差異】上の英語コメントは「Some なら指定の項目を返す」という Option 型の上書きを
        // 説明しているが、実際のフィールドは名前の集合（BTreeSet）で、含まれる名前は fail、
        // それ以外は pass を返すだけの実装になっている。
        fail_names: BTreeSet<String>,
    }

    #[async_trait]
    impl HealthCheckProvider for FixtureProvider {
        fn platform(&self) -> &'static str {
            self.platform
        }
        fn check_names(&self) -> &'static [&'static str] {
            self.names
        }
        async fn run_check(&self, name: &str) -> CheckEntry {
            if self.fail_names.contains(name) {
                CheckEntry::fail(name, format!("{name} failed in fixture"), "remediate")
            } else {
                CheckEntry::pass(name, format!("{name} ok"))
            }
        }
    }

    // 【補足】macOS の全検査名。select_checks / compute_overall のテスト入力として使う。
    fn macos_names() -> &'static [&'static str] {
        &[
            NAME_BINARY_VERSION,
            NAME_PLATFORM_SUPPORTED,
            NAME_SESSION_ACTIVE,
            NAME_BUNDLE_IDENTITY,
            NAME_TCC_ACCESSIBILITY,
            NAME_TCC_SCREEN_RECORDING,
            NAME_AX_CAPABILITY,
            NAME_SCREEN_CAPTURE_CAPABILITY,
        ]
    }

    fn parse_args(v: Value) -> (BTreeSet<String>, BTreeSet<String>) {
        (
            parse_string_set(v.get("include")),
            parse_string_set(v.get("skip")),
        )
    }

    // ── select_checks ────────────────────────────────────────────────
    // ── select_checks（実行する検査の選択）のテスト ──

    // 【補足】include と skip の両方に同じ名前があるとき、include が優先されることを確認する。
    #[test]
    fn include_wins_over_skip() {
        let mut include = BTreeSet::new();
        include.insert(NAME_BINARY_VERSION.to_owned());
        let mut skip = BTreeSet::new();
        skip.insert(NAME_BINARY_VERSION.to_owned());
        let chosen = select_checks(macos_names(), &include, &skip);
        assert_eq!(
            chosen.into_iter().collect::<Vec<_>>(),
            vec![NAME_BINARY_VERSION.to_owned()]
        );
    }

    // 【補足】include に未知の検査名（新しいドライバーの名前など）があってもエラーにせず無視することを確認する。
    #[test]
    fn include_filters_out_unknowns_silently() {
        let mut include = BTreeSet::new();
        include.insert(NAME_BINARY_VERSION.to_owned());
        include.insert("tomorrows_check_name".to_owned());
        let chosen = select_checks(macos_names(), &include, &BTreeSet::new());
        assert_eq!(
            chosen.into_iter().collect::<Vec<_>>(),
            vec![NAME_BINARY_VERSION.to_owned()]
        );
    }

    // 【補足】include も skip も空なら全検査を実行することを確認する。
    #[test]
    fn empty_filters_runs_everything() {
        let chosen = select_checks(macos_names(), &BTreeSet::new(), &BTreeSet::new());
        let expected: BTreeSet<String> = macos_names().iter().map(|s| (*s).to_owned()).collect();
        assert_eq!(chosen, expected);
    }

    // 【補足】skip に指定した検査だけが除外されることを確認する。
    #[test]
    fn skip_removes_named() {
        let mut skip = BTreeSet::new();
        skip.insert(NAME_TCC_ACCESSIBILITY.to_owned());
        let chosen = select_checks(macos_names(), &BTreeSet::new(), &skip);
        assert!(!chosen.contains(NAME_TCC_ACCESSIBILITY));
        assert!(chosen.contains(NAME_BINARY_VERSION));
    }

    // ── compute_overall ──────────────────────────────────────────────
    // ── compute_overall（全体判定の集約）のテスト ──

    // 【補足】全検査が pass なら ok。
    #[test]
    fn all_pass_is_ok() {
        let checks: Vec<_> = macos_names()
            .iter()
            .map(|n| CheckEntry::pass(*n, "ok"))
            .collect();
        assert_eq!(compute_overall(&checks), Overall::Ok);
    }

    // 【補足】全検査が skip でも fail が無いので ok 扱いになることを確認する。
    #[test]
    fn all_skip_is_ok() {
        let checks: Vec<_> = macos_names()
            .iter()
            .map(|n| CheckEntry::skip(*n, "skipped"))
            .collect();
        assert_eq!(compute_overall(&checks), Overall::Ok);
    }

    // 【補足】必須でない検査（bundle_identity）の失敗は degraded にとどまることを確認する。
    #[test]
    fn non_core_fail_is_degraded() {
        // bundle_identity is non-core.
        // bundle_identity は必須の検査ではない。
        let checks: Vec<_> = macos_names()
            .iter()
            .map(|n| {
                if *n == NAME_BUNDLE_IDENTITY {
                    CheckEntry::fail(*n, "no bundle", "relaunch in .app")
                } else {
                    CheckEntry::pass(*n, "ok")
                }
            })
            .collect();
        assert_eq!(compute_overall(&checks), Overall::Degraded);
    }

    // 【補足】必須検査（binary_version）が失敗すると failed になることを確認する。
    #[test]
    fn core_fail_is_failed() {
        let checks: Vec<_> = macos_names()
            .iter()
            .map(|n| {
                if *n == NAME_BINARY_VERSION {
                    CheckEntry::fail(*n, "no version", "rebuild")
                } else {
                    CheckEntry::pass(*n, "ok")
                }
            })
            .collect();
        assert_eq!(compute_overall(&checks), Overall::Failed);
    }

    // ── parse_string_set ─────────────────────────────────────────────
    // ── parse_string_set（include/skip 引数の解析）のテスト ──

    // 【補足】配列中の数値や真偽値は無視し、文字列だけを取り出すことを確認する。
    #[test]
    fn parse_string_set_ignores_non_string_items() {
        let v = json!(["a", 7, true, "b"]);
        let parsed = parse_string_set(Some(&v));
        let expected: BTreeSet<String> = ["a".to_owned(), "b".to_owned()].into_iter().collect();
        assert_eq!(parsed, expected);
    }

    // 【補足】引数なし（None）や配列でない値は空集合として扱うことを確認する。
    #[test]
    fn parse_string_set_handles_nil_and_scalars() {
        assert!(parse_string_set(None).is_empty());
        assert!(parse_string_set(Some(&json!("x"))).is_empty());
        assert!(parse_string_set(Some(&json!(3))).is_empty());
    }

    // ── invoke end-to-end via the fixture provider ───────────────────
    // ── テストプロバイダー経由で invoke を通しで検証 ──

    // 【補足】引数なしで呼んだとき、出力 JSON が文書化された schema_version="1" の形をしていることを確認する。
    #[tokio::test]
    async fn invoke_no_args_produces_documented_schema() {
        let provider = Arc::new(FixtureProvider {
            names: macos_names(),
            platform: "darwin",
            fail_names: BTreeSet::new(),
        });
        let tool = HealthReportTool::new(provider);
        let result = tool.invoke(json!({})).await;
        assert!(
            result.is_error.is_none(),
            "health_report must never set isError"
        );
        let structured = result.structured_content.expect("structured payload");
        // Top-level keys must match the documented schema verbatim.
        // 最上位のキーは、文書化したスキーマの表記と完全に一致する必要がある。
        assert_eq!(structured["schema_version"], "1");
        assert_eq!(structured["platform"], "darwin");
        assert!(structured["driver_version"].is_string());
        assert!(structured["overall"].is_string());
        let checks = structured["checks"].as_array().expect("checks array");
        assert!(!checks.is_empty());
        for entry in checks {
            assert!(entry["name"].is_string());
            assert!(entry["message"].is_string());
            let status = entry["status"].as_str().unwrap();
            assert!(matches!(status, "pass" | "fail" | "skip"));
        }
    }

    // 【補足】skip で除外した検査も checks[] から消えず、status="skip" として現れることを確認する。
    #[tokio::test]
    async fn skip_filter_marks_check_as_skip_end_to_end() {
        let provider = Arc::new(FixtureProvider {
            names: macos_names(),
            platform: "darwin",
            fail_names: BTreeSet::new(),
        });
        let tool = HealthReportTool::new(provider);
        let result = tool
            .invoke(json!({ "skip": [NAME_TCC_ACCESSIBILITY] }))
            .await;
        let structured = result.structured_content.expect("structured");
        let checks = structured["checks"].as_array().unwrap();
        let entry = checks
            .iter()
            .find(|c| c["name"] == NAME_TCC_ACCESSIBILITY)
            .expect("tcc_accessibility appears even when skipped");
        assert_eq!(entry["status"], "skip");
    }

    // 【補足】include を指定すると、その検査だけが実行され他は skip になることを確認する。
    #[tokio::test]
    async fn include_filter_runs_only_named_check() {
        let provider = Arc::new(FixtureProvider {
            names: macos_names(),
            platform: "darwin",
            fail_names: BTreeSet::new(),
        });
        let tool = HealthReportTool::new(provider);
        let result = tool
            .invoke(json!({ "include": [NAME_BINARY_VERSION] }))
            .await;
        let structured = result.structured_content.expect("structured");
        let checks = structured["checks"].as_array().unwrap();
        let ran: Vec<&str> = checks
            .iter()
            .filter(|c| c["status"] != "skip")
            .map(|c| c["name"].as_str().unwrap())
            .collect();
        assert_eq!(ran, vec![NAME_BINARY_VERSION]);
    }

    // 【補足】全検査が失敗しても isError は付かず、overall=failed と各項目の hint で問題を伝えることを確認する。
    #[tokio::test]
    async fn fail_mode_does_not_set_is_error() {
        // Every check fails — overall should be Failed but the tool
        // result itself must NOT set isError.
        // 全検査が失敗する場合、全体の判定は Failed だが、
        // ツールの結果自体には isError を設定してはならない。
        let mut fail = BTreeSet::new();
        for n in macos_names() {
            fail.insert((*n).to_owned());
        }
        let provider = Arc::new(FixtureProvider {
            names: macos_names(),
            platform: "darwin",
            fail_names: fail,
        });
        let tool = HealthReportTool::new(provider);
        let result = tool.invoke(json!({})).await;
        assert!(
            result.is_error.is_none(),
            "health_report must never set isError even on total failure"
        );
        let structured = result.structured_content.expect("structured");
        assert_eq!(structured["overall"], "failed");
        // Every entry must carry hint + message.
        // すべての項目にヒントとメッセージが必要。
        for entry in structured["checks"].as_array().unwrap() {
            assert_eq!(entry["status"], "fail");
            assert!(!entry["hint"].as_str().unwrap_or("").is_empty());
            assert!(!entry["message"].as_str().unwrap_or("").is_empty());
        }
    }

    // ── tool description contract ────────────────────────────────────
    // ── ツール説明の契約 ──

    // 【補足】ツール説明文に schema_version="1" の約束が書かれ続けていることを確認する契約テスト。
    #[test]
    fn description_commits_to_schema_version_1() {
        // The PR description and downstream consumers bake
        // `schema_version: "1"` into their expectations. A future
        // change that drops this commitment from the schema text
        // without bumping the version would silently break consumers
        // — this test fails loudly the moment that drift starts.
        // PR の説明と利用側の実装は `schema_version: "1"` を
        // 前提にしている。バージョンを
        // 上げずスキーマ説明からこの約束を消すと、
        // 利用側の互換性が知らないうちに失われる。
        // このテストはずれが生じた時点で失敗する。
        let description = &def().description;
        assert!(
            description.contains(r#"schema_version="1""#)
                || description.contains(r#"schema_version: "1""#),
            "schema_version=1 must be documented in the tool description"
        );
    }

    // Belt-and-suspenders use of `parse_args` — keeps the helper
    // exercised in case future tests reach for it.
    // 後続のテストが使う場合に備え、念の
    // ため `parse_args` をここでも実行しておく。
    #[test]
    fn parse_args_compiles() {
        let _ = parse_args(json!({ "include": ["x"], "skip": ["y"] }));
    }
}
