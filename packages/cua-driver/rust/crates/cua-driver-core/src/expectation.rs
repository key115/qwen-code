// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Deterministic, bounded state verification.
//!
//! This module deliberately consumes the existing platform observation tools
//! directly. It never re-enters `ToolRegistry::invoke`, so one outer
//! `verify_state` admission owns authorization for the whole polling window.
//!
//! 毎回同じ基準で、決められた範囲の状態を検証する。
//!
//! プラットフォームの既存の観測ツールを直接使用する。
//! `ToolRegistry::invoke` には再入せず、外側で `verify_state` を
//! 一度受け付けたときの認可が、ポーリングの全期間を受け持つ。

// 【補足】このファイルの役割: MCP ツール `verify_state` の実装。
// AI エージェントがクリックや入力などの操作をした後に「ウィンドウや UI 要素が期待どおりの
// 状態になったか」を、OS のウィンドウ一覧とアクセシビリティツリー（UI 要素の木構造）を
// 一定間隔でポーリング（polling）して判定する。
// - 呼び出し元: 各プラットフォームのツール登録処理
//   （crates/platform-macos/src/tools/mod.rs、crates/platform-windows/src/tools/impl_.rs、
//   crates/platform-linux/src/tools/impl_.rs）が `VerifyStateTool::new(ToolObservationProvider::new(..))`
//   として登録する。
// - 入出力の型（VerifyStateInput / VerifyStateOutput / StatePredicate 等）は
//   別クレート `cua_driver_contract` で定義されている（Java でいう共有 DTO ライブラリ）。
// - 判定結果は satisfied（満たした）/ unsatisfied（満たさない）/ unknown（判断できない）の 3 値。
//   「確証が持てないときは成功扱いにせず unknown を返す」という保守的な方針で全体が書かれている。

use async_trait::async_trait;
use cua_driver_contract::{
    ElementPredicate, PredicateOutcome, StatePredicate, ToolInput, UnknownReason,
    VerificationStatus, VerifyStateInput, VerifyStateOutput, WindowPredicate,
    VERIFY_STATE_DEFAULT_TIMEOUT_MS,
};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};

use crate::{
    protocol::{Content, ToolResult},
    tool::{Tool, ToolDef},
    tool_args::parse_typed_input,
};

// 【補足】ポーリングの上限値。入力の妥当性チェック（invoke 冒頭）と待機ループで使う。
// - MAX_TIMEOUT_MS: 待ち時間の上限（10 秒）。
// - DEFAULT_STABLE_SAMPLES: 「連続で何回満たせば安定とみなすか」の既定値。
//   一瞬だけ条件を満たした状態（アニメーション途中など）を成功と誤判定しないため。
// - MAX_PREDICATES: 1 回の呼び出しで検証できる条件（predicate）の最大数。
// - POLL_INTERVAL_MS: 観測と観測の間隔。
const MAX_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_STABLE_SAMPLES: u64 = 2;
const MAX_STABLE_SAMPLES: u64 = 5;
const MAX_PREDICATES: usize = 8;
const POLL_INTERVAL_MS: u64 = 100;

// 【補足】1 回の観測で得た「ウィンドウ情報」と「UI 要素一覧」のスナップショット。
// `Option<T>` は Java の Optional に近く、None なら「取得していない／取得できなかった」を表す。
// element_source_trusted が false（取得が劣化モード等）のときは、要素に関する判定をせず unknown にする。
#[derive(Debug, Clone, Default)]
pub struct ObservationSnapshot {
    pub window: Option<Value>,
    pub elements: Option<Vec<Value>>,
    pub element_source_trusted: bool,
    /// True only when the platform proved that its structured element walk
    /// completed without truncation. Negative element existence needs this.
    ///
    /// プラットフォームが構造化要素の走査を打ち切らずに完遂したと立証できた場合
    /// だけ true。要素が存在しないと判定するにはこの条件が必要である。
    pub elements_complete: bool,
}

// 【補足】判定用スナップショットに加え、証拠として返すスクリーンショット画像（visual_evidence）を持つ。
#[derive(Debug, Default)]
pub struct ObservationSample {
    pub snapshot: ObservationSnapshot,
    pub visual_evidence: Vec<Content>,
}

// 【補足】観測処理を抽象化したトレイト（trait。Java のインターフェースに相当）。
// 本番では ToolObservationProvider、テストでは FakeProvider / TransientProvider を差し込む。
// `#[async_trait]` は、トレイトに async メソッドを書けるようにするマクロ。
// `Send + Sync` は「スレッド間で安全に共有できる」ことを要求する制約。
#[async_trait]
pub trait ObservationProvider: Send + Sync {
    async fn observe(
        &self,
        pid: i64,
        window_id: u64,
        include_elements: bool,
        include_screenshot: bool,
    ) -> Result<ObservationSample, String>;
}

/// Adapter over the already-registered platform observation implementations.
///
/// Platform registries construct this with fresh tool instances sharing the
/// same platform state as their public `get_window_state` tool.
///
/// 登録済みのプラットフォームの観測処理を利用するアダプター。
///
/// プラットフォームのレジストリは、公開の `get_window_state` ツールと
/// 同じ OS 側の状態を共有する新しいツールインスタンスでこれを構築する。
pub struct ToolObservationProvider {
    list_windows: Arc<dyn Tool>,
    get_window_state: Arc<dyn Tool>,
}

impl ToolObservationProvider {
    pub fn new(list_windows: Arc<dyn Tool>, get_window_state: Arc<dyn Tool>) -> Self {
        Self {
            list_windows,
            get_window_state,
        }
    }
}

#[async_trait]
impl ObservationProvider for ToolObservationProvider {
    async fn observe(
        &self,
        pid: i64,
        window_id: u64,
        include_elements: bool,
        include_screenshot: bool,
    ) -> Result<ObservationSample, String> {
        // 【補足】手順:
        // 1. list_windows ツールで対象 pid のウィンドウ一覧を取り、window_id と pid が両方一致するものを探す。
        // 2. window_id は一致するが pid が欠けているウィンドウがあれば、所有プロセスを確認できないのでエラーにする
        //    （別プロセスのウィンドウを誤って検証しないため）。
        // 3. ウィンドウが無い、または要素もスクリーンショットも不要なら、ウィンドウ情報だけ返す。
        // 4. 必要なら get_window_state で UI 要素一覧と画像を取り、degraded / elements_complete フラグを読み取る。
        let listed = self
            .list_windows
            .invoke(json!({"pid": pid, "on_screen_only": false}))
            .await;
        if listed.is_error == Some(true) {
            return Err(tool_error_text(&listed, "list_windows failed"));
        }
        let window = listed
            .structured_content
            .as_ref()
            .and_then(|value| value.get("windows"))
            .and_then(Value::as_array)
            .and_then(|windows| {
                windows
                    .iter()
                    .find(|window| {
                        window.get("window_id").and_then(Value::as_u64) == Some(window_id)
                            && window.get("pid").and_then(Value::as_i64) == Some(pid)
                    })
                    .cloned()
            });
        if window.is_none()
            && listed
                .structured_content
                .as_ref()
                .and_then(|value| value.get("windows"))
                .and_then(Value::as_array)
                .is_some_and(|windows| {
                    windows.iter().any(|candidate| {
                        candidate.get("window_id").and_then(Value::as_u64) == Some(window_id)
                            && candidate.get("pid").is_none_or(Value::is_null)
                    })
                })
        {
            return Err(format!(
                "window {window_id} was listed without a trustworthy owning pid"
            ));
        }

        if window.is_none() || (!include_elements && !include_screenshot) {
            return Ok(ObservationSample {
                snapshot: ObservationSnapshot {
                    window,
                    elements: None,
                    element_source_trusted: false,
                    elements_complete: false,
                },
                visual_evidence: Vec::new(),
            });
        }

        let state = self
            .get_window_state
            .invoke(json!({
                "pid": pid,
                "window_id": window_id,
                "include_screenshot": include_screenshot,
                // Internal direct-tool flag: verification must not refresh the
                // shared action index/token cache.
                // Registry ingress removes underscore-prefixed arguments before
                // public dispatch. Direct platform-tool invocation is the
                // trusted in-process channel for this non-mutating mode.
                // ツールを直接呼ぶ際の内部フラグ。検証では共有の
                // アクションインデックスやトークンのキャッシュを更新してはならない。
                // レジストリは公開ツールに処理を渡す前に下線で始まる引数を
                // 除去する。状態を変更しないこのモードを指定できるのは、
                // プロセス内でプラットフォームツールを直接呼ぶ信頼済み経路である。
                "_observation_only": true,
            }))
            .await;
        if state.is_error == Some(true) {
            return Err(tool_error_text(&state, "get_window_state failed"));
        }
        let structured = state.structured_content.as_ref();
        let elements = structured
            .and_then(|value| value.get("elements"))
            .and_then(Value::as_array)
            .cloned();
        let trusted = structured
            .and_then(|value| value.get("degraded"))
            .and_then(Value::as_bool)
            != Some(true);
        let complete = structured
            .and_then(|value| value.get("elements_complete"))
            .and_then(Value::as_bool)
            == Some(true);
        let visual_evidence = state
            .content
            .into_iter()
            .filter(|content| matches!(content, Content::Image { .. }))
            .collect();

        Ok(ObservationSample {
            snapshot: ObservationSnapshot {
                window,
                elements,
                element_source_trusted: trusted,
                elements_complete: complete,
            },
            visual_evidence,
        })
    }
}

// 【補足】ツール結果からエラーメッセージ（最初のテキスト）を取り出す。無ければ fallback を使う。
fn tool_error_text(result: &ToolResult, fallback: &str) -> String {
    result
        .content
        .iter()
        .find_map(|content| match content {
            Content::Text { text, .. } => Some(text.clone()),
            Content::Image { .. } => None,
        })
        .unwrap_or_else(|| fallback.to_owned())
}

// 【補足】MCP ツール `verify_state` 本体。観測処理（provider）を注入して使う（依存性注入）。
pub struct VerifyStateTool {
    provider: Arc<dyn ObservationProvider>,
}

impl VerifyStateTool {
    pub fn new(provider: Arc<dyn ObservationProvider>) -> Self {
        Self { provider }
    }
}

// 【補足】ツール定義（名前・説明・入力 JSON スキーマ）を初回アクセス時に一度だけ作ってキャッシュする。
// `OnceLock` は Java の遅延初期化シングルトン（double-checked locking）に相当する標準ライブラリ機能。
// 定義の中身は contract クレートで公開された契約から取るので、各 OS 実装で説明文がずれない。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| {
        let contract = cua_driver_contract::tool_contract(VerifyStateInput::TOOL_NAME)
            .expect("verify_state contract must be published");
        ToolDef {
            name: contract.name,
            description: contract.description,
            input_schema: contract.input_schema,
            read_only: contract.annotations.read_only,
            destructive: contract.annotations.destructive,
            idempotent: contract.annotations.idempotent,
            open_world: contract.annotations.open_world,
        }
    })
}

#[async_trait]
impl Tool for VerifyStateTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        // 【補足】入力 JSON を型付き構造体に変換し、契約の範囲外の値（pid、条件数、timeout、stable_samples）を
        // 観測を始める前に弾く。テスト verify_tool_rejects_out_of_contract_polling_bounds が、
        // ここで弾かれたときに provider が一度も呼ばれないことを確認している。
        let input: VerifyStateInput = match parse_typed_input("verify_state", args) {
            Ok(input) => input,
            Err(error) => return error,
        };
        if input.pid <= 0 {
            return ToolResult::error("verify_state requires pid > 0");
        }
        if input.expect.is_empty() || input.expect.len() > MAX_PREDICATES {
            return ToolResult::error("verify_state requires between 1 and 8 predicates");
        }
        if input.timeout_ms.is_some_and(|value| value > MAX_TIMEOUT_MS) {
            return ToolResult::error("verify_state timeout_ms must be between 0 and 10000");
        }
        if input
            .stable_samples
            .is_some_and(|value| !(1..=MAX_STABLE_SAMPLES).contains(&value))
        {
            return ToolResult::error("verify_state stable_samples must be between 1 and 5");
        }
        let timeout_ms = input.timeout_ms.unwrap_or(VERIFY_STATE_DEFAULT_TIMEOUT_MS);
        if timeout_ms == 0 && input.stable_samples.is_some_and(|samples| samples > 1) {
            return ToolResult::error(
                "verify_state timeout_ms=0 requires stable_samples=1 because only one sample is possible",
            );
        }
        let stable_samples = if timeout_ms == 0 {
            1
        } else {
            input.stable_samples.unwrap_or(DEFAULT_STABLE_SAMPLES)
        };
        if let Some(error) = invalid_predicate_message(&input.expect) {
            return ToolResult::error(error);
        }
        let include_elements = input
            .expect
            .iter()
            .any(|predicate| predicate.element.is_some());
        let started = tokio::time::Instant::now();
        let deadline = started + Duration::from_millis(timeout_ms);
        let mut samples = 0u64;
        let mut consecutive_satisfied = 0u64;
        let mut stable = false;

        // 【補足】ポーリングループ。Rust の `loop` は `break 値` で値を返せる式なので、
        // 最後に評価した結果がそのまま last_outcomes に入る。
        // 1. 観測して全条件を評価する（観測エラーは全条件 unknown 扱いにして、次の周回で再試行する）。
        // 2. 全体が satisfied なら連続回数を数え、stable_samples に達したら安定と判断して終了。
        //    1 回でも満たさなければ連続回数を 0 に戻す。
        // 3. timeout_ms=0（1 回だけ観測）か期限到達なら、その時点の結果で終了。
        // 4. 期限までの残り時間と POLL_INTERVAL_MS の短い方だけ待つ（tokio の非同期 sleep なのでスレッドは塞がない）。
        let mut last_outcomes = loop {
            samples += 1;
            let outcomes = match self
                .provider
                .observe(input.pid, input.window_id, include_elements, false)
                .await
            {
                Ok(sample) => evaluate_predicates(&input.expect, &sample.snapshot),
                Err(error) => unavailable_outcomes(&input.expect, &error),
            };
            let status = aggregate_status(&outcomes);
            if status == VerificationStatus::Satisfied {
                consecutive_satisfied += 1;
                if consecutive_satisfied >= stable_samples {
                    stable = true;
                    break outcomes;
                }
            } else {
                consecutive_satisfied = 0;
            }
            if timeout_ms == 0 || tokio::time::Instant::now() >= deadline {
                break outcomes;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            tokio::time::sleep(remaining.min(Duration::from_millis(POLL_INTERVAL_MS))).await;
        };

        // 【補足】最後の観測では満たしていても、必要な連続回数に届かずに時間切れになった場合は
        // 「安定性を証明できなかった」として satisfied を unknown（StabilityUnproven）に格下げする。
        let last_status = aggregate_status(&last_outcomes);
        if last_status == VerificationStatus::Satisfied && !stable {
            for outcome in &mut last_outcomes {
                if outcome.status == VerificationStatus::Satisfied {
                    outcome.status = VerificationStatus::Unknown;
                    outcome.unknown_reason = Some(UnknownReason::StabilityUnproven);
                }
            }
        }
        let status = aggregate_status(&last_outcomes);
        let elapsed_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
        let output = VerifyStateOutput {
            status,
            stable,
            elapsed_ms,
            samples,
            predicates: last_outcomes,
        };
        let mut result = ToolResult::text(format!(
            "verify_state: {} after {} sample(s) in {} ms",
            status_label(status),
            samples,
            elapsed_ms
        ))
        .with_structured(serde_json::to_value(&output).expect("VerifyStateOutput must serialize"));

        // 【補足】スクリーンショットは判定には使わず、証拠として最後に 1 回だけ撮って結果に添付する。
        // 撮影に失敗しても判定結果は返す（if let Ok で失敗を無視）。
        if input.include_screenshot == Some(true) {
            if let Ok(evidence) = self
                .provider
                .observe(input.pid, input.window_id, false, true)
                .await
            {
                result.content.extend(evidence.visual_evidence);
            }
        }
        result
    }
}

// 【補足】条件の静的な妥当性チェック。エラーメッセージを返せば invoke が即エラー応答にする。
// element.exists=false は非対応: 要素一覧は網羅的とは限らず「見つからない＝存在しない」と言えないため。
fn invalid_predicate_message(expect: &[StatePredicate]) -> Option<String> {
    for (index, predicate) in expect.iter().enumerate() {
        if let Some(element) = predicate.element.as_ref() {
            if element.exists == Some(false) {
                return Some(format!(
                    "verify_state predicate {index} element.exists=false is unsupported because element snapshots are not exhaustive"
                ));
            }
            for (name, value) in [
                ("role", element.selector.role.as_deref()),
                ("label_contains", element.selector.label_contains.as_deref()),
            ] {
                if value.is_some_and(|value| value.trim().is_empty()) {
                    return Some(format!(
                        "verify_state predicate {index} selector {name} must not be empty"
                    ));
                }
            }
        }
    }
    None
}

fn status_label(status: VerificationStatus) -> &'static str {
    match status {
        VerificationStatus::Satisfied => "satisfied",
        VerificationStatus::Unsatisfied => "unsatisfied",
        VerificationStatus::Unknown => "unknown",
    }
}

// 【補足】観測自体に失敗したとき、全条件を unknown（ObservationUnavailable）にしてエラー内容を添える。
fn unavailable_outcomes(expect: &[StatePredicate], error: &str) -> Vec<PredicateOutcome> {
    expect
        .iter()
        .enumerate()
        .map(|(index, _)| PredicateOutcome {
            index: index as u64,
            status: VerificationStatus::Unknown,
            unknown_reason: Some(UnknownReason::ObservationUnavailable),
            observed_json: Some(bounded_json(&json!({"error": error}))),
        })
        .collect()
}

// 【補足】1 回分のスナップショットに対し、各条件（predicate）を評価して結果リストを返す。
// 条件は window か element のどちらか一方だけを持つ必要があり、両方／どちらも無しは InvalidPredicate。
// `match (&a, &b)` はタプルに対するパターンマッチで、Java の switch より柔軟な分岐ができる。
pub fn evaluate_predicates(
    expect: &[StatePredicate],
    snapshot: &ObservationSnapshot,
) -> Vec<PredicateOutcome> {
    expect
        .iter()
        .enumerate()
        .map(|(index, predicate)| {
            let (status, reason, observed) = match (&predicate.window, &predicate.element) {
                (Some(window), None) => evaluate_window(window, snapshot.window.as_ref()),
                (None, Some(element)) => evaluate_element(element, snapshot),
                _ => (
                    VerificationStatus::Unknown,
                    Some(UnknownReason::InvalidPredicate),
                    None,
                ),
            };
            PredicateOutcome {
                index: index as u64,
                status,
                unknown_reason: reason,
                observed_json: observed.map(|value| bounded_json(&value)),
            }
        })
        .collect()
}

// 【補足】ウィンドウ条件の評価。戻り値は (判定, unknown の理由, 観測値 JSON) のタプル。
// 1. exists も bounds も指定がなければ不正な条件。
// 2. exists の期待と実際が違えば unsatisfied。
// 3. ウィンドウが無い場合、「存在しないこと」だけを期待していれば satisfied、それ以外は TargetMissing。
// 4. bounds 指定があれば x/y/width/height を許容誤差（既定 1px）内で比較する。座標が取れなければ unknown。
fn evaluate_window(
    predicate: &WindowPredicate,
    window: Option<&Value>,
) -> (VerificationStatus, Option<UnknownReason>, Option<Value>) {
    if predicate.exists.is_none() && predicate.bounds.is_none() {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::InvalidPredicate),
            None,
        );
    }
    let exists = window.is_some();
    if let Some(expected_exists) = predicate.exists {
        if exists != expected_exists {
            return (
                VerificationStatus::Unsatisfied,
                None,
                Some(json!({"exists": exists})),
            );
        }
    }
    let Some(window) = window else {
        return if predicate.exists == Some(false) && predicate.bounds.is_none() {
            (
                VerificationStatus::Satisfied,
                None,
                Some(json!({"exists": false})),
            )
        } else {
            (
                VerificationStatus::Unknown,
                Some(UnknownReason::TargetMissing),
                Some(json!({"exists": false})),
            )
        };
    };
    if let Some(expected) = &predicate.bounds {
        let Some(bounds) = window.get("bounds") else {
            return (
                VerificationStatus::Unknown,
                Some(UnknownReason::UnsupportedPredicate),
                Some(json!({"exists": true})),
            );
        };
        let tolerance = expected.tolerance_px.unwrap_or(1.0);
        let observed = [
            bounds.get("x").and_then(Value::as_f64),
            bounds.get("y").and_then(Value::as_f64),
            bounds.get("width").and_then(Value::as_f64),
            bounds.get("height").and_then(Value::as_f64),
        ];
        if observed.iter().any(Option::is_none) {
            return (
                VerificationStatus::Unknown,
                Some(UnknownReason::UnsupportedPredicate),
                Some(json!({"exists": true, "bounds": bounds})),
            );
        }
        let observed = [
            observed[0].unwrap(),
            observed[1].unwrap(),
            observed[2].unwrap(),
            observed[3].unwrap(),
        ];
        let expected_values = [expected.x, expected.y, expected.width, expected.height];
        if observed
            .iter()
            .zip(expected_values)
            .any(|(actual, expected)| (actual - expected).abs() > tolerance)
        {
            return (
                VerificationStatus::Unsatisfied,
                None,
                Some(json!({"exists": true, "bounds": bounds})),
            );
        }
    }
    (
        VerificationStatus::Satisfied,
        None,
        Some(json!({"exists": true, "bounds": window.get("bounds")})),
    )
}

// 【補足】UI 要素条件の評価。「信頼できる根拠がない限り satisfied にしない」ため、unknown の分岐が多い。
// 1. exists=false や空のセレクタは不正（InvalidPredicate）。
// 2. ウィンドウが無い → TargetMissing、要素取得が劣化 → UntrustedSource、要素一覧なし → ObservationUnavailable。
// 3. 一致 0 件: 走査が不完全か Web コンテンツを含む場合は「見落としかもしれない」ので unknown。
//    完全な走査で exists=true を期待していたときだけ unsatisfied。
// 4. Web ページ内（WebArea 配下）の要素は、ページ側が自由に作れる＝なりすましが可能なので信頼しない。
// 5. 信頼できる一致が複数あり、値や状態まで確認したい場合はどれを見るべきか決められないので MultiMatch。
//    存在確認だけなら複数一致でも satisfied。
// 6. 一致が 1 件なら value / enabled / selected を比較する。属性が欠けていれば false 扱いせず unknown。
fn evaluate_element(
    predicate: &ElementPredicate,
    snapshot: &ObservationSnapshot,
) -> (VerificationStatus, Option<UnknownReason>, Option<Value>) {
    if predicate.exists == Some(false) {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::InvalidPredicate),
            None,
        );
    }
    if (predicate.selector.role.is_none() && predicate.selector.label_contains.is_none())
        || predicate
            .selector
            .role
            .as_deref()
            .is_some_and(|value| value.trim().is_empty())
        || predicate
            .selector
            .label_contains
            .as_deref()
            .is_some_and(|value| value.trim().is_empty())
    {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::InvalidPredicate),
            None,
        );
    }
    if snapshot.window.is_none() {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::TargetMissing),
            Some(json!({"window_exists": false})),
        );
    }
    if !snapshot.element_source_trusted {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::UntrustedSource),
            None,
        );
    }
    let Some(elements) = snapshot.elements.as_ref() else {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::ObservationUnavailable),
            None,
        );
    };
    let matches: Vec<&Value> = elements
        .iter()
        .filter(|element| selector_matches(&predicate.selector, element))
        .collect();
    if matches.is_empty() {
        let contains_untrusted_region = elements.iter().any(|element| {
            element.get("in_web_content").and_then(Value::as_bool) == Some(true)
                || target_is_in_web_area(element, elements)
        });
        if !snapshot.elements_complete || contains_untrusted_region {
            return (
                VerificationStatus::Unknown,
                Some(if contains_untrusted_region {
                    UnknownReason::UntrustedSource
                } else {
                    UnknownReason::ObservationUnavailable
                }),
                Some(json!({
                    "matches": 0,
                    "elements_complete": snapshot.elements_complete,
                    "contains_untrusted_region": contains_untrusted_region
                })),
            );
        }
        return match predicate.exists {
            Some(true) => (
                VerificationStatus::Unsatisfied,
                None,
                Some(json!({"matches": 0})),
            ),
            _ => (
                VerificationStatus::Unknown,
                Some(UnknownReason::TargetMissing),
                Some(json!({"matches": 0})),
            ),
        };
    }
    let trusted_matches: Vec<&Value> = matches
        .iter()
        .copied()
        .filter(|element| !target_is_in_web_area(element, elements))
        .collect();
    if trusted_matches.is_empty() {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::UntrustedSource),
            Some(json!({"matches": matches.len()})),
        );
    }
    if trusted_matches.len() > 1
        && (predicate.value_equals.is_some()
            || predicate.enabled.is_some()
            || predicate.selected.is_some())
    {
        return (
            VerificationStatus::Unknown,
            Some(UnknownReason::MultiMatch),
            Some(json!({"matches": trusted_matches.len()})),
        );
    }
    if trusted_matches.len() > 1 {
        return (
            VerificationStatus::Satisfied,
            None,
            Some(json!({"matches": trusted_matches.len()})),
        );
    }
    let element = trusted_matches[0];
    for (field, expected) in [
        (
            "value",
            predicate
                .value_equals
                .as_ref()
                .map(|value| Value::String(value.clone())),
        ),
        ("enabled", predicate.enabled.map(Value::Bool)),
        ("selected", predicate.selected.map(Value::Bool)),
    ] {
        let Some(expected) = expected else {
            continue;
        };
        let Some(actual) = element.get(field) else {
            return (
                VerificationStatus::Unknown,
                Some(UnknownReason::UnsupportedPredicate),
                Some(project_element(element)),
            );
        };
        if actual != &expected {
            return (
                VerificationStatus::Unsatisfied,
                None,
                Some(project_element(element)),
            );
        }
    }
    (
        VerificationStatus::Satisfied,
        None,
        Some(project_element(element)),
    )
}

// 【補足】role（大文字小文字・表記ゆれを正規化して完全一致）と label（大文字小文字を無視した部分一致）で照合する。
fn selector_matches(selector: &cua_driver_contract::ElementSelector, element: &Value) -> bool {
    if let Some(role) = selector.role.as_deref() {
        if !element
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|actual| normalized_role(actual) == normalized_role(role))
        {
            return false;
        }
    }
    if let Some(label) = selector.label_contains.as_deref() {
        let needle = label.to_lowercase();
        if !element
            .get("label")
            .and_then(Value::as_str)
            .is_some_and(|actual| actual.to_lowercase().contains(&needle))
        {
            return false;
        }
    }
    true
}

// 【補足】OS ごとに異なるロール名を共通表記にそろえる。
// 例: macOS の "AXCheckBox"、Windows の "CheckBox"、Linux の "check box" → すべて "checkbox"。
// 英数字以外を除去して小文字化し、macOS の "ax" 接頭辞を外し、"pushbutton"→"button" などの別名を統一する。
fn normalized_role(role: &str) -> String {
    let normalized: String = role
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    let normalized = normalized
        .strip_prefix("ax")
        .unwrap_or(&normalized)
        .to_owned();
    match normalized.as_str() {
        "pushbutton" => "button".to_owned(),
        "pagetab" | "tabitem" => "tab".to_owned(),
        _ => normalized,
    }
}

// 【補足】要素が Web コンテンツ内にあるかを、parent_index をたどって祖先方向に調べる。
// 自身か祖先に in_web_content=true、または WebArea / Document / embedded 系のロールがあれば true。
// 循環参照や異常に深い木で無限ループしないよう、たどるのは最大 32 段まで。
fn target_is_in_web_area(target: &Value, elements: &[Value]) -> bool {
    let by_index: HashMap<u64, &Value> = elements
        .iter()
        .filter_map(|element| {
            element
                .get("element_index")
                .and_then(Value::as_u64)
                .map(|index| (index, element))
        })
        .collect();
    let mut current = Some(target);
    for _ in 0..32 {
        let Some(element) = current else {
            break;
        };
        if element.get("in_web_content").and_then(Value::as_bool) == Some(true) {
            return true;
        }
        if element
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|role| {
                let normalized = role.to_ascii_lowercase().replace(['_', ' '], "");
                normalized.contains("webarea")
                    || normalized.contains("document")
                    || normalized == "embedded"
            })
        {
            return true;
        }
        current = element
            .get("parent_index")
            .and_then(Value::as_u64)
            .and_then(|index| by_index.get(&index).copied());
    }
    false
}

// 【補足】結果に含める要素情報を、判定に関係するキーだけに絞り込む（【推測】出力サイズを抑えるため）。
fn project_element(element: &Value) -> Value {
    let mut projection = serde_json::Map::new();
    for key in [
        "element_index",
        "role",
        "label",
        "value",
        "enabled",
        "selected",
        "frame",
    ] {
        if let Some(value) = element.get(key) {
            projection.insert(key.to_owned(), value.clone());
        }
    }
    Value::Object(projection)
}

// 【補足】観測値 JSON を最大 2,000 バイトに切り詰める。
// UTF-8 の多バイト文字の途中で切ると不正な文字列になるため、is_char_boundary で文字境界まで戻ってから切る。
fn bounded_json(value: &Value) -> String {
    let mut encoded = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_owned());
    if encoded.len() > 2_000 {
        let mut boundary = 1_997;
        while !encoded.is_char_boundary(boundary) {
            boundary -= 1;
        }
        encoded.truncate(boundary);
        encoded.push_str("...");
    }
    encoded
}

// 【補足】全体の判定: 1 つでも unsatisfied があれば unsatisfied、次に unknown があれば unknown、全部満たせば satisfied。
fn aggregate_status(outcomes: &[PredicateOutcome]) -> VerificationStatus {
    if outcomes
        .iter()
        .any(|outcome| outcome.status == VerificationStatus::Unsatisfied)
    {
        VerificationStatus::Unsatisfied
    } else if outcomes
        .iter()
        .any(|outcome| outcome.status == VerificationStatus::Unknown)
    {
        VerificationStatus::Unknown
    } else {
        VerificationStatus::Satisfied
    }
}

// 【補足】ユニットテスト。`#[cfg(test)]` は `cargo test` のときだけコンパイルされるモジュールを示す。
// 判定ロジック（evaluate_predicates）の単体テストと、FakeProvider を使った VerifyStateTool 全体のテストがある。
#[cfg(test)]
mod tests {
    use super::*;
    use cua_driver_contract::{
        BoundsExpectation, ElementSelector, VerificationStatus, WindowPredicate,
    };

    // 【補足】テスト用の観測ウィンドウ（pid=42、window_id=7、固定の座標）。
    fn window() -> Value {
        json!({
            "window_id": 7,
            "pid": 42,
            "bounds": {"x": 10.0, "y": 20.0, "width": 300.0, "height": 400.0}
        })
    }

    // 【補足】「role=checkbox、ラベルに label を含み、value="1"」を期待する要素条件を作るヘルパー。
    fn element_predicate(label: &str) -> StatePredicate {
        StatePredicate {
            window: None,
            element: Some(ElementPredicate {
                selector: ElementSelector {
                    role: Some("checkbox".into()),
                    label_contains: Some(label.into()),
                },
                exists: Some(true),
                value_equals: Some("1".into()),
                enabled: None,
                selected: None,
            }),
        }
    }

    // 【補足】ウィンドウ位置が 0.5px ずれていても、許容誤差 1px 内なら satisfied になることを確認する。
    #[test]
    fn evaluates_window_bounds_with_tolerance() {
        let predicates = vec![StatePredicate {
            window: Some(WindowPredicate {
                exists: Some(true),
                bounds: Some(BoundsExpectation {
                    x: 10.5,
                    y: 20.0,
                    width: 300.0,
                    height: 400.0,
                    tolerance_px: Some(1.0),
                }),
            }),
            element: None,
        }];
        let outcomes = evaluate_predicates(
            &predicates,
            &ObservationSnapshot {
                window: Some(window()),
                elements: None,
                element_source_trusted: false,
                elements_complete: false,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Satisfied);
    }

    // 【補足】一意に特定できる要素の値が期待どおりなら satisfied になる基本ケース。
    #[test]
    fn unique_element_value_is_satisfied() {
        let outcomes = evaluate_predicates(
            &[element_predicate("updates")],
            &ObservationSnapshot {
                window: Some(window()),
                elements: Some(vec![json!({
                    "element_index": 3,
                    "role": "checkbox",
                    "label": "Automatically check for updates",
                    "value": "1"
                })]),
                element_source_trusted: true,
                elements_complete: true,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Satisfied);
    }

    // 【補足】同じ条件に一致する要素が 2 つあるとき、先頭を採用せず MultiMatch の unknown にすることを確認する
    // （誤った要素を見て成功と判定する事故を防ぐ）。
    #[test]
    fn duplicate_property_target_is_unknown_not_first_match_wins() {
        let element = json!({
            "element_index": 3,
            "role": "checkbox",
            "label": "Updates",
            "value": "1"
        });
        let outcomes = evaluate_predicates(
            &[element_predicate("updates")],
            &ObservationSnapshot {
                window: Some(window()),
                elements: Some(vec![element.clone(), element]),
                element_source_trusted: true,
                elements_complete: true,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Unknown);
        assert_eq!(outcomes[0].unknown_reason, Some(UnknownReason::MultiMatch));
    }

    // 【補足】AXWebArea の子要素は Web ページ由来で偽装可能なため、値が一致しても UntrustedSource になることを確認する。
    #[test]
    fn web_area_readback_is_unknown() {
        let outcomes = evaluate_predicates(
            &[element_predicate("updates")],
            &ObservationSnapshot {
                window: Some(window()),
                elements: Some(vec![
                    json!({
                        "element_index": 1,
                        "role": "AXWebArea",
                        "label": "Page"
                    }),
                    json!({
                        "element_index": 3,
                        "parent_index": 1,
                        "role": "checkbox",
                        "label": "Updates",
                        "value": "1"
                    }),
                ]),
                element_source_trusted: true,
                elements_complete: true,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Unknown);
        assert_eq!(
            outcomes[0].unknown_reason,
            Some(UnknownReason::UntrustedSource)
        );
    }

    // 【補足】存在確認だけの条件でも、一致した要素がすべて Web 領域内なら unknown（UntrustedSource）になることを確認する。
    #[test]
    fn web_area_existence_is_unknown_even_with_multiple_matches() {
        let mut predicate = element_predicate("updates");
        predicate.element.as_mut().unwrap().value_equals = None;
        let outcomes = evaluate_predicates(
            &[predicate],
            &ObservationSnapshot {
                window: Some(window()),
                elements: Some(vec![
                    json!({"element_index": 1, "role": "WebArea", "label": "Page"}),
                    json!({
                        "element_index": 2,
                        "parent_index": 1,
                        "role": "checkbox",
                        "label": "Updates"
                    }),
                    json!({
                        "element_index": 3,
                        "parent_index": 1,
                        "role": "checkbox",
                        "label": "Updates"
                    }),
                ]),
                element_source_trusted: true,
                elements_complete: true,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Unknown);
        assert_eq!(
            outcomes[0].unknown_reason,
            Some(UnknownReason::UntrustedSource)
        );
    }

    // 【補足】OS ごとのロール表記（AXCheckBox / CheckBox / check box）が同じ checkbox として扱われることを確認する。
    #[test]
    fn normalizes_native_roles_across_platforms() {
        for native_role in ["AXCheckBox", "CheckBox", "check box"] {
            let outcomes = evaluate_predicates(
                &[element_predicate("updates")],
                &ObservationSnapshot {
                    window: Some(window()),
                    elements: Some(vec![json!({
                        "element_index": 3,
                        "role": native_role,
                        "label": "Updates",
                        "value": "1"
                    })]),
                    element_source_trusted: true,
                    elements_complete: true,
                },
            );
            assert_eq!(
                outcomes[0].status,
                VerificationStatus::Satisfied,
                "native role {native_role} should normalize to checkbox"
            );
        }
        assert_eq!(normalized_role("AXButton"), normalized_role("push button"));
        assert_eq!(normalized_role("TabItem"), normalized_role("page tab"));
    }

    // 【補足】Windows / Linux で in_web_content=true が付いた要素は信頼しないことを確認する。
    #[test]
    fn explicit_windows_and_linux_web_markers_are_untrusted() {
        for native_role in ["Document", "document web"] {
            let outcomes = evaluate_predicates(
                &[element_predicate("updates")],
                &ObservationSnapshot {
                    window: Some(window()),
                    elements: Some(vec![json!({
                        "element_index": 3,
                        "role": native_role,
                        "label": "Updates",
                        "value": "1",
                        "in_web_content": true
                    })]),
                    element_source_trusted: true,
                    elements_complete: true,
                },
            );
            assert_eq!(outcomes[0].status, VerificationStatus::Unknown);
            assert_eq!(
                outcomes[0].unknown_reason,
                Some(UnknownReason::UntrustedSource)
            );
        }
    }

    // 【補足】「要素が存在しないこと」の条件は、走査の完全性にかかわらず InvalidPredicate として扱うことを確認する。
    #[test]
    fn negative_element_existence_is_invalid_even_for_incomplete_walks() {
        let predicate = StatePredicate {
            window: None,
            element: Some(ElementPredicate {
                selector: ElementSelector {
                    role: Some("button".into()),
                    label_contains: Some("Missing".into()),
                },
                exists: Some(false),
                value_equals: None,
                enabled: None,
                selected: None,
            }),
        };
        let outcomes = evaluate_predicates(
            &[predicate],
            &ObservationSnapshot {
                window: Some(window()),
                elements: Some(vec![]),
                element_source_trusted: true,
                elements_complete: false,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Unknown);
        assert_eq!(
            outcomes[0].unknown_reason,
            Some(UnknownReason::InvalidPredicate)
        );
    }

    // 【補足】空白だけのセレクタは何にでも一致しかねないので不正な条件として扱うことを確認する。
    #[test]
    fn empty_selector_value_is_invalid() {
        let mut predicate = element_predicate("");
        predicate.element.as_mut().unwrap().selector.role = Some(" ".into());
        let outcomes = evaluate_predicates(
            &[predicate],
            &ObservationSnapshot {
                window: Some(window()),
                elements: Some(vec![]),
                element_source_trusted: true,
                elements_complete: true,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Unknown);
        assert_eq!(
            outcomes[0].unknown_reason,
            Some(UnknownReason::InvalidPredicate)
        );
    }

    // 【補足】期待した属性（enabled）が観測データに無い場合、false とみなさず UnsupportedPredicate の unknown になることを確認する。
    #[test]
    fn missing_optional_property_is_unknown_not_false() {
        let mut predicate = element_predicate("updates");
        let element = predicate.element.as_mut().unwrap();
        element.value_equals = None;
        element.enabled = Some(true);
        let outcomes = evaluate_predicates(
            &[predicate],
            &ObservationSnapshot {
                window: Some(window()),
                elements: Some(vec![json!({
                    "element_index": 3,
                    "role": "checkbox",
                    "label": "Updates"
                })]),
                element_source_trusted: true,
                elements_complete: true,
            },
        );
        assert_eq!(outcomes[0].status, VerificationStatus::Unknown);
        assert_eq!(
            outcomes[0].unknown_reason,
            Some(UnknownReason::UnsupportedPredicate)
        );
    }

    // 【補足】テスト用モック。常に同じスナップショットを返し、呼ばれた回数を AtomicUsize で数える
    // （非同期テストからでも安全に数えられるようにアトミック型を使う）。
    // include_screenshot=true のときだけダミー画像を返す。
    struct FakeProvider {
        calls: std::sync::atomic::AtomicUsize,
        snapshot: ObservationSnapshot,
    }

    #[async_trait]
    impl ObservationProvider for FakeProvider {
        async fn observe(
            &self,
            _pid: i64,
            _window_id: u64,
            _include_elements: bool,
            include_screenshot: bool,
        ) -> Result<ObservationSample, String> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(ObservationSample {
                snapshot: self.snapshot.clone(),
                visual_evidence: include_screenshot
                    .then(|| Content::image_png("cG5n".into()))
                    .into_iter()
                    .collect(),
            })
        }
    }

    // 【補足】安定判定のため 2 回観測し、さらに証拠画像用に 1 回観測する（計 3 回）ことと、
    // 結果に画像が添付されることを確認する。
    #[tokio::test]
    async fn verify_tool_waits_for_stability_and_returns_visual_evidence() {
        let provider = Arc::new(FakeProvider {
            calls: std::sync::atomic::AtomicUsize::new(0),
            snapshot: ObservationSnapshot {
                window: Some(window()),
                elements: None,
                element_source_trusted: false,
                elements_complete: false,
            },
        });
        let tool = VerifyStateTool::new(provider.clone());
        let result = tool
            .invoke(json!({
                "pid": 42,
                "window_id": 7,
                "expect": [{
                    "window": {
                        "exists": true,
                        "bounds": {
                            "x": 10,
                            "y": 20,
                            "width": 300,
                            "height": 400,
                            "tolerance_px": 0
                        }
                    }
                }],
                "timeout_ms": 500,
                "stable_samples": 2,
                "include_screenshot": true
            }))
            .await;
        assert_ne!(result.is_error, Some(true));
        assert_eq!(
            result.structured_content.as_ref().unwrap()["status"],
            json!("satisfied")
        );
        assert_eq!(
            result.structured_content.as_ref().unwrap()["samples"],
            json!(2)
        );
        assert_eq!(
            provider.calls.load(std::sync::atomic::Ordering::SeqCst),
            3,
            "two verification samples plus one final visual-evidence capture"
        );
        assert!(result
            .content
            .iter()
            .any(|content| matches!(content, Content::Image { .. })));
    }

    // 【補足】デーモンが注入する `_session_id` などの内部メタデータ引数があっても、
    // 入力の解析が失敗せず通常どおり判定できることを確認する。
    #[tokio::test]
    async fn verify_tool_ignores_trusted_transport_metadata() {
        let provider = Arc::new(FakeProvider {
            calls: std::sync::atomic::AtomicUsize::new(0),
            snapshot: ObservationSnapshot {
                window: Some(window()),
                elements: None,
                element_source_trusted: false,
                elements_complete: false,
            },
        });
        let result = VerifyStateTool::new(provider)
            .invoke(json!({
                "pid": 42,
                "window_id": 7,
                "expect": [{"window": {"exists": true}}],
                "timeout_ms": 0,
                "stable_samples": 1,
                "_session_id": "injected-by-daemon",
                "_transport_session_id": "injected-by-daemon"
            }))
            .await;
        assert_ne!(result.is_error, Some(true));
        assert_eq!(
            result.structured_content.as_ref().unwrap()["status"],
            json!("satisfied")
        );
    }

    // 【補足】契約範囲外の入力（timeout 超過、stable_samples=0、timeout=0 で複数サンプル要求、
    // 空セレクタ、exists=false）はすべてエラーになり、観測が一度も行われないことを確認する。
    #[tokio::test]
    async fn verify_tool_rejects_out_of_contract_polling_bounds() {
        let provider = Arc::new(FakeProvider {
            calls: std::sync::atomic::AtomicUsize::new(0),
            snapshot: ObservationSnapshot::default(),
        });
        let tool = VerifyStateTool::new(provider.clone());
        for invalid in [
            json!({
                "pid": 42, "window_id": 7,
                "expect": [{"window": {"exists": true}}],
                "timeout_ms": 10_001
            }),
            json!({
                "pid": 42, "window_id": 7,
                "expect": [{"window": {"exists": true}}],
                "stable_samples": 0
            }),
            json!({
                "pid": 42, "window_id": 7,
                "expect": [{"window": {"exists": true}}],
                "timeout_ms": 0,
                "stable_samples": 2
            }),
            json!({
                "pid": 42, "window_id": 7,
                "expect": [{"element": {
                    "selector": {"label_contains": ""}
                }}]
            }),
            json!({
                "pid": 42, "window_id": 7,
                "expect": [{"element": {
                    "selector": {"role": "button"},
                    "exists": false
                }}]
            }),
        ] {
            assert_eq!(tool.invoke(invalid).await.is_error, Some(true));
        }
        assert_eq!(provider.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    // 【補足】timeout が短すぎて 5 回連続の確認ができない場合、最後の観測が成功でも
    // stable=false・stability_unproven の unknown になることを確認する。
    #[tokio::test]
    async fn satisfied_last_sample_is_not_success_without_required_stability() {
        let provider = Arc::new(FakeProvider {
            calls: std::sync::atomic::AtomicUsize::new(0),
            snapshot: ObservationSnapshot {
                window: Some(window()),
                elements: None,
                element_source_trusted: false,
                elements_complete: false,
            },
        });
        let result = VerifyStateTool::new(provider)
            .invoke(json!({
                "pid": 42,
                "window_id": 7,
                "expect": [{"window": {"exists": true}}],
                "timeout_ms": 1,
                "stable_samples": 5
            }))
            .await;
        assert_eq!(
            result.structured_content.as_ref().unwrap()["status"],
            json!("unknown")
        );
        assert_eq!(
            result.structured_content.as_ref().unwrap()["stable"],
            json!(false)
        );
        assert_eq!(
            result.structured_content.as_ref().unwrap()["predicates"][0]["status"],
            json!("unknown")
        );
        assert_eq!(
            result.structured_content.as_ref().unwrap()["predicates"][0]["unknown_reason"],
            json!("stability_unproven")
        );
    }

    // 【補足】1 回目だけ観測に失敗し、2 回目以降は成功するモック（一時的な失敗の再現用）。
    struct TransientProvider {
        calls: std::sync::atomic::AtomicUsize,
    }

    #[async_trait]
    impl ObservationProvider for TransientProvider {
        async fn observe(
            &self,
            _pid: i64,
            _window_id: u64,
            _include_elements: bool,
            _include_screenshot: bool,
        ) -> Result<ObservationSample, String> {
            let call = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if call == 0 {
                Err("transient observation failure".into())
            } else {
                Ok(ObservationSample {
                    snapshot: ObservationSnapshot {
                        window: Some(window()),
                        elements: None,
                        element_source_trusted: false,
                        elements_complete: false,
                    },
                    visual_evidence: vec![],
                })
            }
        }
    }

    // 【補足】一時的な観測失敗があっても諦めずに再試行し、その後 2 回連続成功で satisfied になることを確認する。
    #[tokio::test]
    async fn transient_observation_failure_is_retried_until_stable() {
        let provider = Arc::new(TransientProvider {
            calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let result = VerifyStateTool::new(provider.clone())
            .invoke(json!({
                "pid": 42,
                "window_id": 7,
                "expect": [{"window": {"exists": true}}],
                "timeout_ms": 500,
                "stable_samples": 2
            }))
            .await;
        assert_eq!(
            result.structured_content.as_ref().unwrap()["status"],
            json!("satisfied")
        );
        assert_eq!(
            provider.calls.load(std::sync::atomic::Ordering::SeqCst),
            3,
            "one transient error plus two stable samples"
        );
    }

    // 【補足】マルチバイト文字（é は UTF-8 で 2 バイト）を含む長い JSON でも、文字境界で安全に 2,000 バイト以内へ切り詰められることを確認する。
    #[test]
    fn observed_json_utf8_truncation_is_bounded_and_valid() {
        let encoded = bounded_json(&json!({"label": "é".repeat(2_000)}));
        assert!(encoded.len() <= 2_000);
        assert!(encoded.ends_with("..."));
    }
}
