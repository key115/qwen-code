//! Pure exact-target decisions for macOS-style background input (v1).
//!
//! Background mutation must carry one exact `(pid, CGWindowID)` target from
//! request to postcondition. The platform shell gathers fresh facts about that
//! target immediately before dispatch and asks this module for exactly one
//! decision: execute the requested route, or refuse with a stable
//! machine-readable reason. The shell never improvises a second actuator after
//! a refusal, and a sibling window's state can never confirm the requested
//! action.
//!
//! This module owns no platform objects and performs no I/O, so the complete
//! state-policy matrix is testable in ordinary CI. See
//! `docs/macos-background-input-v1-plan.md` for the design contract.
//!
//! macOS 方式のバックグラウンド入力（v1）で、指定された対象を厳密に照合して判断する純粋関数群。
//!
//! バックグラウンドで状態を変更するときは、要求から
//! 結果の確認まで同じ `(pid, CGWindowID)` を対象とする。
//! プラットフォーム側がディスパッチ直前に対象の最新情報を
//! 集め、このモジュールが、要求された経路で実行する
//! か、安定した機械可読の理由を添えて拒否するかを
//! 一度だけ決める。拒否後に別の入力機構を試したり、
//! 別ウィンドウの状態で成功を確認したりしない。
//!
//! プラットフォームのオブジェクトを所有せず I/O も行わないので、
//! 状態とポリシーの全組み合わせを通常の CI でテストできる。
//! 設計上の契約は `docs/macos-background-input-v1-plan.md` を参照。

// 【補足】このファイルの役割: macOS で「ウィンドウを前面に出さずに（バックグラウンドで）」
// クリックやキー入力を送ってよいかを判定する純粋なロジック。macOS の API は一切呼ばず、
// プラットフォーム層が集めた事実（BackgroundTargetFacts）を受け取って
// 実行（Execute）か拒否（Refuse）かを返すだけ。
// 主な呼び出し元: crates/platform-macos/src/input/skylight.rs、tools/paste.rs、
// tools/type_text_chars.rs、tools/set_value.rs（入力前の判定）、
// tools/get_window_state.rs（background_input_capability_report で可否一覧を返す）。
// 背景: macOS のキー入力はプロセス単位で届くため、同じアプリに複数ウィンドウがあると
// 意図しないウィンドウに入力してしまう危険がある。それを事前に防ぐのが主目的。
// 用語: pid = プロセス ID、CGWindowID = WindowServer が振るウィンドウ ID、
// AX = Accessibility API（UI 要素を操作・参照する macOS の仕組み）、
// Space = macOS の仮想デスクトップ（Mission Control の各デスクトップ）。

use serde_json::{json, Value};

/// The canonical target key: the requested `(pid, CGWindowID)`.
///
/// 対象を表す正規のキー。要求で指定された `(pid, CGWindowID)`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExactWindowTarget {
    pub pid: i32,
    pub window_id: u32,
}

/// WindowServer's attribution of the requested CGWindowID, resolved
/// immediately before the decision.
///
/// 指定された CGWindowID の所有者について、
/// 判定の直前に WindowServer で確認した結果。
///
/// 【補足】Rust の enum はバリアントごとにデータを持てる（ForeignPid { owner_pid } など）。
/// Java の enum より、sealed interface + record の組み合わせに近い。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WindowServerOwnership {
    /// The window exists and the requested pid owns it.
    ///
    /// ウィンドウが存在し、指定の pid が所有している。
    SamePid,
    /// WindowServer has no record of the id — closed, stale, or fabricated.
    ///
    /// WindowServer にその ID の記録がない。閉じたウィンドウ、古くなった ID、または実在しない ID が該当する。
    NotFound,
    /// The window exists but another process owns it (out-of-process panels).
    ///
    /// ウィンドウは存在するが別のプロセスが所有している。別プロセスのパネルなどが該当する。
    ForeignPid { owner_pid: i32 },
}

/// Whether an explicitly addressed element was proven to belong to the
/// requested window.
///
/// 明示的に指定された要素が、要求対象の
/// ウィンドウに属すると立証できたか。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElementAncestry {
    /// The action does not address a retained element.
    ///
    /// このアクションは保持済みの要素を指定していない。
    NotAddressed,
    /// The live element ascends to an AX window whose CGWindowID is the
    /// requested one.
    ///
    /// 有効な要素から親をたどると、要求された
    /// CGWindowID を持つ AX ウィンドウに行き着く。
    ProvenDescendant,
    /// A menu descendant of the owning app's fresh AXMenuBar, with the
    /// requested window confirmed as that app's focused window.
    ///
    /// 所有アプリから新しく取得した AXMenuBar に属するメニュー項目で、
    /// 要求対象がそのアプリのフォーカス中のウィンドウであると確認できた。
    ProvenAppMenu,
    /// The live element ascends to a different window of the same process.
    ///
    /// 有効な要素から親をたどると、同じプロセスの別のウィンドウに行き着く。
    OutsideTargetWindow,
    /// Ancestry could not be resolved (dead element, SPI failure). An address
    /// the shell cannot re-prove is not an exact target.
    ///
    /// 無効になった要素や SPI の失敗で親子関係を特定できない。プラットフォーム側で
    /// 再確認できない指定は、厳密に特定された対象として扱えない。
    Unproven,
}

/// Fresh facts about one exact target, gathered by the platform shell.
///
/// Unknown facts must stay unknown: gatherers must not guess a value merely to
/// unlock a route.
///
/// プラットフォーム側が確定した一つの対象について、今回取得した情報。
///
/// 不明な事実は不明のままにする。入力経路を
/// 許可するために値を推測してはならない。
///
/// 【補足】Option<bool> の None は「読めなかった」を表す。Java の Boolean の null に近いが、
/// Rust では None の扱いをコンパイラが強制するため、取り扱い漏れが起きにくい。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackgroundTargetFacts {
    pub window_server: WindowServerOwnership,
    /// The requested CGWindowID is claimed by one of the application's fresh
    /// `AXWindows` (mapped through `_AXUIElementGetWindow`). Absent means
    /// off-Space or AX-unresolved: observation-only.
    ///
    /// 要求された CGWindowID が、アプリの最新の `AXWindows` の一つと
    /// 一致するかを `_AXUIElementGetWindow` で調べる。該当がなければ
    /// 別の Space にあるか AX で解決できておらず、観測だけを許す。
    pub ax_window_present: bool,
    /// `AXMinimized` on the exact target window. `None` means the attribute
    /// could not be read — an unproven fact, which fails closed for pointer
    /// and keyboard routes (it never unlocks them).
    ///
    /// 対象ウィンドウそのものの `AXMinimized`。`None` は
    /// 属性を読めず、状態を証明できなかったことを示す。
    /// この場合、ポインターやキーボードの経路は許可しない。
    pub target_minimized: Option<bool>,
    /// `AXHidden` on the owning application. `None` fails closed like
    /// `target_minimized`.
    ///
    /// 所有アプリの `AXHidden`。`None` なら `target_minimized` と
    /// 同様、安全を確認できない経路を拒否する。
    pub app_hidden: Option<bool>,
    /// Same-pid top-level windows, other than the target, that could receive
    /// process-scoped keyboard input, mapped from both WindowServer and fresh
    /// AXWindows. Proven-minimized siblings are excluded.
    ///
    /// 同じ pid に属する、対象以外のトップレベルウィンドウのうち、
    /// プロセス単位のキーボード入力を受け得るもの。WindowServer と
    /// 最新の AXWindows の両方から特定し、最小化を確認できたウィンドウは除外する。
    pub competing_keyboard_destinations: usize,
    /// Fresh AXFocusedWindow and focused first-responder ancestry both name
    /// this exact target, with AXFocused confirmed on the responder.
    ///
    /// 最新の AXFocusedWindow と、フォーカスを持つファーストレスポンダーからたどった
    /// ウィンドウが、どちらも指定対象と一致し、レスポンダーの AXFocused も確認済みである。
    pub keyboard_focus_matches_target: bool,
    /// Ancestry proof for an explicitly addressed element, when one exists.
    ///
    /// 明示的に要素を指定した場合、その要素の親子関係を確認した結果。
    pub element: ElementAncestry,
}

/// The background action classes v1 distinguishes. Route order and trust are
/// documented in the plan's routing ladder.
///
/// v1 が区別するバックグラウンド操作の種類。各経路の
/// 優先順と信頼条件は計画の経路一覧に記載している。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackgroundAction {
    /// Semantic AX action or value mutation on an exact element
    /// (`AXPress`, `AXConfirm`, selection, `AXValue`).
    ///
    /// 厳密に特定した要素に対する意味付き AX 操作または値の
    /// 変更（`AXPress`、`AXConfirm`、選択、`AXValue`）。
    AxSemantic,
    /// Window-local routed pointer (stamped CGWindowID; real pointer unmoved).
    ///
    /// ウィンドウ内に宛てて送るポインター入力。CGWindowID を付け、物理ポインターは移動しない。
    WindowPointer,
    /// Process-scoped text insertion (AX selected-text write or CGEvent
    /// keystrokes) with a target-bound value readback.
    ///
    /// プロセス単位のテキスト挿入。AX の選択テキストの書き換え
    /// または CGEvent のキー入力を使い、対象に紐付いた値を読み戻す。
    InsertText,
    /// Process-scoped key/hotkey without an action-specific verifier.
    ///
    /// 操作専用の検証処理を持たない、プロセス単位のキー入力またはホットキー。
    GenericKey,
}

impl BackgroundAction {
    // 【補足】プロセス単位で届くキーボード系の操作（宛先ウィンドウを厳密に指定できない）なら true。
    fn is_pid_keyboard(self) -> bool {
        matches!(
            self,
            BackgroundAction::InsertText | BackgroundAction::GenericKey
        )
    }
}

/// Stable machine-readable refusal codes. These appear in structured tool
/// results; do not rename them without a compatibility review.
///
/// 機械で判定できる安定した拒否コード。構造化ツール結果に
/// 含まれるため、互換性のレビューなしに名前を変えてはならない。
///
/// 【補足】各コードの意味: window_not_found = ウィンドウ ID が存在しない／古い、
/// owner_pid_mismatch = 別プロセスのウィンドウ、off_space_or_ax_unresolved = 別 Space にある
/// か AX で特定できない、minimized_or_hidden_window = 最小化・非表示（または不明）、
/// same_pid_keyboard_ambiguity = 同じプロセスに他の入力先候補がありキー入力先が曖昧、
/// element_outside_target_window = 指定要素が対象ウィンドウに属すると確認できない。
/// AI エージェント側はこのコードを見て、再取得や別の操作方法を選ぶ。
pub mod refusal_codes {
    pub const WINDOW_NOT_FOUND: &str = "window_not_found";
    pub const OWNER_PID_MISMATCH: &str = "owner_pid_mismatch";
    pub const OFF_SPACE_OR_AX_UNRESOLVED: &str = "off_space_or_ax_unresolved";
    pub const MINIMIZED_OR_HIDDEN: &str = "minimized_or_hidden_window";
    pub const SAME_PID_KEYBOARD_AMBIGUITY: &str = "same_pid_keyboard_ambiguity";
    pub const ELEMENT_OUTSIDE_TARGET_WINDOW: &str = "element_outside_target_window";
}

/// A typed refusal: no actuator ran and none may run for this decision.
///
/// 型付きの拒否。この判定では入力機構は一つも動いておらず、以後も実行してはならない。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackgroundRefusal {
    pub code: &'static str,
    pub reason: String,
    /// The safe next route when one actually exists (advice for an explicit
    /// caller decision, never an implicit fallback).
    ///
    /// 安全な次の経路が実際にある場合の候補。呼び出し元が
    /// 明示的に次の手を選ぶための案内で、自動的には切り替えない。
    pub advice: Option<&'static str>,
}

/// Verification binding for an executed route: evidence is acceptable only
/// when it belongs to the exact requested window.
///
/// 実行した経路と検証対象の対応。要求した
/// ウィンドウそのものに属する証拠だけを採用する。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TargetBoundVerification {
    pub window_id: u32,
}

impl TargetBoundVerification {
    /// Whether a readback observed on an element whose resolved window is
    /// `evidence_window_id` may confirm the requested action. Unresolvable
    /// evidence (`None`) is never accepted — it is unverifiable, not proof —
    /// and a sibling window's state can never confirm the requested target.
    ///
    /// 要素の所属ウィンドウが `evidence_window_id` と解決できた場合、
    /// その要素の読み戻しで要求した操作を確認してよいかを
    /// 判定する。解決できない証拠（`None`）は確認材料にせず、
    /// 別ウィンドウの状態も要求対象についての証拠にはしない。
    pub fn accepts_evidence_from(&self, evidence_window_id: Option<u32>) -> bool {
        evidence_window_id == Some(self.window_id)
    }
}

/// One decision for one gathered-facts snapshot.
///
/// 取得した状態のスナップショット一つに対する、一つの判定。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BackgroundInputDecision {
    Execute {
        /// The only evidence source that may report `confirmed`.
        ///
        /// `confirmed` と報告する根拠にできる唯一の証拠の取得元。
        verification: TargetBoundVerification,
    },
    Refuse(BackgroundRefusal),
}

impl BackgroundInputDecision {
    // 【補足】Execute なら true。`Execute { .. }` の `..` は中のフィールドを無視してマッチする記法。
    pub fn is_execute(&self) -> bool {
        matches!(self, BackgroundInputDecision::Execute { .. })
    }
}

// 【補足】Refuse の判定値を組み立てる小さなヘルパー。
fn refuse(
    code: &'static str,
    reason: String,
    advice: Option<&'static str>,
) -> BackgroundInputDecision {
    BackgroundInputDecision::Refuse(BackgroundRefusal {
        code,
        reason,
        advice,
    })
}

/// Decide whether one background action may run against one exact target.
///
/// The rules encode the v1 state-policy matrix:
/// - a stale or foreign CGWindowID refuses every mutation;
/// - a target absent from fresh `AXWindows` (off-Space or AX-unresolved) is
///   observation-only;
/// - addressed elements must prove window ancestry; semantic menu actions may
///   instead prove ancestry to the owning app's current menu bar;
/// - semantic AX actions remain available for minimized/hidden targets;
/// - the routed pointer requires a visible (possibly occluded) target; and
/// - process-scoped keyboard requires either a single eligible destination or
///   fresh focused-window and first-responder proof for the exact target.
///
/// 一つのバックグラウンド操作を、厳密に指定された一つの対象に実行できるか決める。
///
/// v1 では状態とポリシーの組み合わせを以下の規則で表す。
/// - CGWindowID が古いか別のプロセスに属する場合、状態を変える操作はすべて拒否する。
/// - 最新の `AXWindows` に現れない対象（別の Space にある、
/// または AX で解決できない場合）は観測専用とする。
/// - 指定要素が対象ウィンドウに属することを、親をたどって確認する。意味付きの
/// メニュー操作では、代わりに所有アプリの現在のメニューバーに属することを確認できる。
/// - 最小化または非表示の対象にも、意味付きの AX 操作は利用できる。
/// - ウィンドウ指定のポインター入力には表示中の対象が必要。他のウィンドウに覆われていてもよい。
/// - プロセス単位のキーボード入力には、入力先候補が一つだけであること、またはフォーカス中の
/// ウィンドウとファーストレスポンダーが要求対象を指すと最新状態で確認できることが必要。
///
/// 【補足】検査は次の順で行い、最初に引っかかった理由で拒否する（根本的な問題から先に報告するため）。
/// 1. WindowServer 上の所有者: 存在しない → window_not_found、別 pid → owner_pid_mismatch
/// 2. 指定要素の所属: 対象ウィンドウの子孫と証明できなければ element_outside_target_window
///    （アプリのメニューバー所属の証明 ProvenAppMenu は AxSemantic のときだけ許す）
/// 3. AXWindows に無い（別 Space など） → off_space_or_ax_unresolved
/// 4. 操作の種類別:
///    - AxSemantic: ここまで通れば常に実行可（最小化中でも可）
///    - WindowPointer: 最小化・非表示でないと証明できなければ拒否
///    - InsertText / GenericKey: 同上に加え、他の入力先候補があってフォーカスも対象と
///      一致しなければ same_pid_keyboard_ambiguity
/// 実行時の verification には対象の window_id を入れ、結果確認をそのウィンドウの証拠に限定する。
pub fn decide_background_input(
    target: ExactWindowTarget,
    facts: &BackgroundTargetFacts,
    action: BackgroundAction,
) -> BackgroundInputDecision {
    match &facts.window_server {
        WindowServerOwnership::NotFound => {
            return refuse(
                refusal_codes::WINDOW_NOT_FOUND,
                format!(
                    "WindowServer has no record of window {} (closed or stale); \
                     re-enumerate windows and re-target",
                    target.window_id
                ),
                None,
            );
        }
        WindowServerOwnership::ForeignPid { owner_pid } => {
            return refuse(
                refusal_codes::OWNER_PID_MISMATCH,
                format!(
                    "window {} is owned by pid {owner_pid}, not requested pid {}; \
                     re-target the actual owner",
                    target.window_id, target.pid
                ),
                None,
            );
        }
        WindowServerOwnership::SamePid => {}
    }

    match facts.element {
        ElementAncestry::NotAddressed | ElementAncestry::ProvenDescendant => {}
        ElementAncestry::ProvenAppMenu if action == BackgroundAction::AxSemantic => {}
        ElementAncestry::OutsideTargetWindow
        | ElementAncestry::Unproven
        | ElementAncestry::ProvenAppMenu => {
            return refuse(
                refusal_codes::ELEMENT_OUTSIDE_TARGET_WINDOW,
                format!(
                    "the addressed element could not be proven to belong to window {}; \
                     take a fresh get_window_state snapshot and re-address it",
                    target.window_id
                ),
                Some("get_window_state"),
            );
        }
    }

    if !facts.ax_window_present {
        return refuse(
            refusal_codes::OFF_SPACE_OR_AX_UNRESOLVED,
            format!(
                "window {} is not among the process's current AXWindows (another Space, \
                 or its AX surface is unresolved); background input is refused so a \
                 sibling window cannot receive it. Observation (capture/list_windows) \
                 remains available",
                target.window_id
            ),
            Some("foreground"),
        );
    }

    // Pointer/keyboard require PROVEN not-minimized and not-hidden: an
    // unreadable attribute (`None`) is an unknown fact and unknown facts
    // never unlock a route. Semantic AX stays available either way.
    // ポインターとキーボード入力には、最小化されておらず非表示でも
    // ないという確認が必要。属性を読めない `None` は不明を意味し、入力経路を
    // 許す根拠にならない。意味付きの AX 操作はいずれの場合も使える。
    // 【補足】変数名は "disproven" だが、意味は「可視であると証明できなかった」。
    // 両方とも Some(false)（最小化でない・非表示でないと確認済み）のときだけ false になる。
    let visibility_disproven =
        !(facts.target_minimized == Some(false) && facts.app_hidden == Some(false));
    match action {
        BackgroundAction::AxSemantic => BackgroundInputDecision::Execute {
            verification: TargetBoundVerification {
                window_id: target.window_id,
            },
        },
        BackgroundAction::WindowPointer => {
            if visibility_disproven {
                return refuse(
                    refusal_codes::MINIMIZED_OR_HIDDEN,
                    format!(
                        "window {} is minimized or its application is hidden (or that \
                         state could not be proven); the routed pointer is refused in \
                         v1. Use an exact element action (click/set_value by element) \
                         instead",
                        target.window_id
                    ),
                    Some("accessibility"),
                );
            }
            BackgroundInputDecision::Execute {
                verification: TargetBoundVerification {
                    window_id: target.window_id,
                },
            }
        }
        BackgroundAction::InsertText | BackgroundAction::GenericKey => {
            if visibility_disproven {
                return refuse(
                    refusal_codes::MINIMIZED_OR_HIDDEN,
                    format!(
                        "window {} is minimized or its application is hidden (or that \
                         state could not be proven); raw key input is refused in v1. \
                         Use an exact element action (set_value, click \
                         action:\"confirm\"/\"press\") instead",
                        target.window_id
                    ),
                    Some("accessibility"),
                );
            }
            debug_assert!(action.is_pid_keyboard());
            // 【補足】他に入力を受け得るウィンドウが 1 つ以上あり、かつフォーカスが対象と一致する
            // 証明もない場合は、キーが兄弟ウィンドウに届く恐れがあるので拒否する。
            // 候補が対象だけ（0 件）なら、フォーカス確認なしでも実行してよい。
            if facts.competing_keyboard_destinations > 0 && !facts.keyboard_focus_matches_target {
                return refuse(
                    refusal_codes::SAME_PID_KEYBOARD_AMBIGUITY,
                    format!(
                        "pid {} owns {} other eligible top-level window(s); process-scoped \
                         key events cannot be proven to reach window {} and could mutate a \
                         sibling window. Use an exact element action or browser API. \
                         For explicit desktop keyboard input, first observe the desktop \
                         and focus the intended window",
                        target.pid, facts.competing_keyboard_destinations, target.window_id
                    ),
                    Some("accessibility"),
                );
            }
            BackgroundInputDecision::Execute {
                verification: TargetBoundVerification {
                    window_id: target.window_id,
                },
            }
        }
    }
}

/// The exact-window resolution string reported by the read-only capability
/// section.
///
/// 読み取り専用の機能情報に含める、
/// ウィンドウを厳密に特定できたかを表す文字列。
fn exact_window_status(facts: &BackgroundTargetFacts) -> &'static str {
    match &facts.window_server {
        WindowServerOwnership::NotFound => "not_found",
        WindowServerOwnership::ForeignPid { .. } => "owner_mismatch",
        WindowServerOwnership::SamePid if facts.ax_window_present => "matched",
        WindowServerOwnership::SamePid => "ax_unresolved",
    }
}

/// Build the additive read-only `background_input` capability report from the
/// same pure facts that gate every action.
///
/// Semantics: `available` means the route's prerequisites are currently
/// proven, not that a future call is guaranteed to succeed; every action
/// revalidates instead of trusting this report. The report contains no window
/// titles, control values, or private symbol addresses.
///
/// 各アクションの可否判定と同じ状態情報から、読み取り専用
/// の `background_input` 機能レポートを追加項目として作る。
///
/// `available` はその時点で経路の前提を確認できたことを示す。
/// 将来の成功を保証するものではなく、各操作はこの報告だけ
/// に依存せず再検証する。レポートにはウィンドウタイトル、
/// コントロールの値、非公開シンボルのアドレスを含めない。
///
/// 【補足】crates/platform-macos/src/tools/get_window_state.rs から呼ばれ、ウィンドウ状態の応答に
/// 含められる。3 つの経路（accessibility / window_pointer / pid_keyboard）について
/// decide_background_input を実際に評価し、"available" か "refused"（+ 拒否コード）を並べる。
/// pid_keyboard は GenericKey で代表させている。one_shot_capture_available は
/// 単発キャプチャの可否（None なら "unknown"）。
pub fn background_input_capability_report(
    target: ExactWindowTarget,
    facts: &BackgroundTargetFacts,
    one_shot_capture_available: Option<bool>,
) -> Value {
    let route_entry = |route: &str, action: BackgroundAction| -> Value {
        match decide_background_input(target, facts, action) {
            BackgroundInputDecision::Execute { .. } => {
                json!({ "route": route, "status": "available" })
            }
            BackgroundInputDecision::Refuse(refusal) => {
                json!({ "route": route, "status": "refused", "reason": refusal.code })
            }
        }
    };
    json!({
        "exact_window": {
            "status": exact_window_status(facts),
            "pid": target.pid,
            "window_id": target.window_id,
        },
        "routes": [
            route_entry("accessibility", BackgroundAction::AxSemantic),
            route_entry("window_pointer", BackgroundAction::WindowPointer),
            route_entry("pid_keyboard", BackgroundAction::GenericKey),
        ],
        "observation": {
            "one_shot_capture": match one_shot_capture_available {
                Some(true) => "available",
                Some(false) => "unavailable",
                None => "unknown",
            },
            "frame_freshness": "unknown",
        },
    })
}

// 【補足】ユニットテスト。純粋関数なので macOS が無い CI でも全組み合わせを検証できる。
// matched_facts()（すべての条件を満たす基準状態）から 1〜2 項目だけ変えて、
// 期待どおりの拒否コードや実行判定になるかを確認する方式。
// `..matched_facts()` は構造体更新構文で、指定以外のフィールドを基準値からコピーする。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】メニューバー所属の証明（ProvenAppMenu）は AxSemantic だけを許し、ポインター・キー入力は
    // 拒否すること、さらに所有者不一致や AX 未解決があれば AxSemantic でも拒否することを確認する。
    #[test]
    fn app_menu_identity_only_allows_semantic_actions_on_a_live_owned_window() {
        let target = ExactWindowTarget {
            pid: 42,
            window_id: 7,
        };
        let mut facts = matched_facts();
        facts.element = ElementAncestry::ProvenAppMenu;
        assert!(decide_background_input(target, &facts, BackgroundAction::AxSemantic).is_execute());
        for action in [
            BackgroundAction::WindowPointer,
            BackgroundAction::InsertText,
            BackgroundAction::GenericKey,
        ] {
            assert!(!decide_background_input(target, &facts, action).is_execute());
        }
        facts.window_server = WindowServerOwnership::ForeignPid { owner_pid: 99 };
        assert!(
            !decide_background_input(target, &facts, BackgroundAction::AxSemantic).is_execute()
        );
        facts.window_server = WindowServerOwnership::SamePid;
        facts.ax_window_present = false;
        assert!(
            !decide_background_input(target, &facts, BackgroundAction::AxSemantic).is_execute()
        );
    }

    // 【補足】競合ウィンドウがある場合、フォーカス一致の証明があればキー入力を許すが、
    // それでも可視性不明や所有者不一致といった他の条件は緩和されないことを確認する。
    #[test]
    fn competing_windows_require_current_target_focus_without_relaxing_ownership() {
        let target = ExactWindowTarget {
            pid: 42,
            window_id: 7,
        };
        let mut facts = matched_facts();
        facts.competing_keyboard_destinations = 2;
        for action in [BackgroundAction::InsertText, BackgroundAction::GenericKey] {
            assert!(!decide_background_input(target, &facts, action).is_execute());
            facts.keyboard_focus_matches_target = true;
            assert!(decide_background_input(target, &facts, action).is_execute());
            facts.target_minimized = None;
            assert!(!decide_background_input(target, &facts, action).is_execute());
            facts.target_minimized = Some(false);
            facts.window_server = WindowServerOwnership::ForeignPid { owner_pid: 99 };
            assert!(!decide_background_input(target, &facts, action).is_execute());
            facts.window_server = WindowServerOwnership::SamePid;
            facts.keyboard_focus_matches_target = false;
        }
    }

    // 【補足】以下はテスト共通の部品: 対象 TARGET、全条件を満たす基準状態 matched_facts()、
    // 全操作種別 ALL_ACTIONS、拒否コードを取り出す code_of()（Execute なら panic してテスト失敗）。
    const TARGET: ExactWindowTarget = ExactWindowTarget {
        pid: 42,
        window_id: 700,
    };

    fn matched_facts() -> BackgroundTargetFacts {
        BackgroundTargetFacts {
            window_server: WindowServerOwnership::SamePid,
            ax_window_present: true,
            target_minimized: Some(false),
            app_hidden: Some(false),
            competing_keyboard_destinations: 0,
            keyboard_focus_matches_target: false,
            element: ElementAncestry::NotAddressed,
        }
    }

    const ALL_ACTIONS: [BackgroundAction; 4] = [
        BackgroundAction::AxSemantic,
        BackgroundAction::WindowPointer,
        BackgroundAction::InsertText,
        BackgroundAction::GenericKey,
    ];

    fn code_of(decision: BackgroundInputDecision) -> &'static str {
        match decision {
            BackgroundInputDecision::Refuse(refusal) => refusal.code,
            BackgroundInputDecision::Execute { .. } => panic!("expected a refusal"),
        }
    }

    /// Regression for the proven same-PID wrong-target case: target window A
    /// requested while sibling window B is the process's focused/eligible
    /// window. Process-scoped keyboard must refuse before dispatch — an
    /// explicit `window_id` is an address, not delivery proof.
    ///
    /// 同じ PID の別ウィンドウに届き得た事例の回帰テスト。要求対象は
    /// ウィンドウ A だが、同じプロセスでフォーカスを持ち入力候補になるのは
    /// ウィンドウ B である。明示した `window_id` は入力先の指定であって到達の
    /// 証明ではないため、プロセス単位のキーボード入力は送る前に拒否する。
    #[test]
    fn two_window_process_refuses_background_keyboard_for_both_text_and_keys() {
        let facts = BackgroundTargetFacts {
            competing_keyboard_destinations: 1,
            ..matched_facts()
        };
        for action in [BackgroundAction::InsertText, BackgroundAction::GenericKey] {
            assert_eq!(
                code_of(decide_background_input(TARGET, &facts, action)),
                refusal_codes::SAME_PID_KEYBOARD_AMBIGUITY,
                "{action:?} must refuse while a sibling keyboard destination exists"
            );
        }
        // Semantic AX and the stamped window-local pointer remain available:
        // they are window-addressed, not process-addressed.
        // 意味付きの AX 操作と、ウィンドウ ID を付けて送るウィンドウ内ポインター入力は
        // 引き続き使える。どちらもプロセス全体でなく、特定のウィンドウを宛先とする。
        for action in [
            BackgroundAction::AxSemantic,
            BackgroundAction::WindowPointer,
        ] {
            assert!(
                decide_background_input(TARGET, &facts, action).is_execute(),
                "{action:?} is window-addressed and stays available"
            );
        }
    }

    // 【補足】曖昧さで拒否したときの理由文が、公開されている回復手段（要素指定の操作、
    // デスクトップを観測してフォーカスする）を案内し、内部用の "delivery_mode" に触れないことを確認する。
    // `let ... else { ... }` はパターンに合わなければ else 側（ここでは panic）に進む構文。
    #[test]
    fn same_pid_keyboard_recovery_uses_public_actions() {
        let facts = BackgroundTargetFacts {
            competing_keyboard_destinations: 1,
            ..matched_facts()
        };
        for action in [BackgroundAction::InsertText, BackgroundAction::GenericKey] {
            let BackgroundInputDecision::Refuse(refusal) =
                decide_background_input(TARGET, &facts, action)
            else {
                panic!("ambiguous keyboard input must remain refused");
            };
            assert!(!refusal.reason.contains("delivery_mode"));
            assert!(refusal.reason.contains("exact element action"));
            assert!(refusal.reason.contains("desktop"));
        }
    }

    /// A sibling window's state can never satisfy the requested target's
    /// verification plan, and unresolvable evidence is not proof.
    ///
    /// 同じプロセスの別ウィンドウの状態で対象の検証条件を満たすことは
    /// できない。どのウィンドウに属するか解決できない情報も証拠にはならない。
    #[test]
    fn sibling_readback_never_confirms_the_requested_window() {
        let verification = TargetBoundVerification { window_id: 700 };
        assert!(verification.accepts_evidence_from(Some(700)));
        assert!(!verification.accepts_evidence_from(Some(701)), "sibling");
        assert!(!verification.accepts_evidence_from(None), "unresolvable");
    }

    // 【補足】次の 2 件: 存在しないウィンドウ ID、別プロセス所有のウィンドウでは、
    // すべての操作種別が対応する拒否コードで拒否されることを確認する。
    #[test]
    fn stale_window_id_refuses_every_mutation() {
        let facts = BackgroundTargetFacts {
            window_server: WindowServerOwnership::NotFound,
            ax_window_present: false,
            ..matched_facts()
        };
        for action in ALL_ACTIONS {
            assert_eq!(
                code_of(decide_background_input(TARGET, &facts, action)),
                refusal_codes::WINDOW_NOT_FOUND,
                "{action:?}"
            );
        }
    }

    #[test]
    fn foreign_owner_refuses_every_mutation() {
        let facts = BackgroundTargetFacts {
            window_server: WindowServerOwnership::ForeignPid { owner_pid: 900 },
            ..matched_facts()
        };
        for action in ALL_ACTIONS {
            assert_eq!(
                code_of(decide_background_input(TARGET, &facts, action)),
                refusal_codes::OWNER_PID_MISMATCH,
                "{action:?}"
            );
        }
    }

    /// Off-Space / AX-unresolved targets are observation-only: no route may
    /// send input, and no sibling window may be used instead.
    ///
    /// 別の Space にあるか AX で解決できない対象は観測専用。どの経路も
    /// 入力を送れず、同じプロセスの別ウィンドウを代用してはならない。
    #[test]
    fn ax_unresolved_target_is_observation_only() {
        let facts = BackgroundTargetFacts {
            ax_window_present: false,
            ..matched_facts()
        };
        for action in ALL_ACTIONS {
            assert_eq!(
                code_of(decide_background_input(TARGET, &facts, action)),
                refusal_codes::OFF_SPACE_OR_AX_UNRESOLVED,
                "{action:?}"
            );
        }
    }

    /// Minimized/hidden targets retain exact semantic AX actions; raw keys and
    /// the routed pointer refuse rather than restoring the window.
    ///
    /// 最小化または非表示の対象には、要素を厳密に指定する意味付き AX 操作だけが引き続き可能。
    /// 生のキー入力とウィンドウ指定のポインター入力は、ウィンドウを復元せず拒否する。
    #[test]
    fn minimized_or_hidden_keeps_semantic_ax_and_refuses_keys_and_pointer() {
        for facts in [
            BackgroundTargetFacts {
                target_minimized: Some(true),
                ..matched_facts()
            },
            BackgroundTargetFacts {
                app_hidden: Some(true),
                ..matched_facts()
            },
        ] {
            assert!(
                decide_background_input(TARGET, &facts, BackgroundAction::AxSemantic).is_execute()
            );
            for action in [
                BackgroundAction::WindowPointer,
                BackgroundAction::InsertText,
                BackgroundAction::GenericKey,
            ] {
                assert_eq!(
                    code_of(decide_background_input(TARGET, &facts, action)),
                    refusal_codes::MINIMIZED_OR_HIDDEN,
                    "{action:?}"
                );
            }
        }
    }

    /// Unknown visibility fails closed: when minimized/hidden state could not
    /// be read, the routed pointer and raw keys refuse exactly as if the
    /// window were minimized, while exact semantic AX actions remain allowed.
    ///
    /// 可視状態が不明なら安全側に倒す。最小化・非表示の状態が読めない場合、
    /// ウィンドウ指定のポインター入力や生のキー入力は最小化時と同様に
    /// 拒否する。対象を厳密に指定する意味付き AX 操作は許可する。
    #[test]
    fn unknown_visibility_fails_closed_for_pointer_and_keyboard() {
        for facts in [
            BackgroundTargetFacts {
                target_minimized: None,
                ..matched_facts()
            },
            BackgroundTargetFacts {
                app_hidden: None,
                ..matched_facts()
            },
        ] {
            assert!(
                decide_background_input(TARGET, &facts, BackgroundAction::AxSemantic).is_execute()
            );
            for action in [
                BackgroundAction::WindowPointer,
                BackgroundAction::InsertText,
                BackgroundAction::GenericKey,
            ] {
                assert_eq!(
                    code_of(decide_background_input(TARGET, &facts, action)),
                    refusal_codes::MINIMIZED_OR_HIDDEN,
                    "{action:?}"
                );
            }
        }
    }

    /// The singleton rule: with no competing keyboard destination, exact
    /// background text/keys are permitted and verification is target-bound.
    ///
    /// 入力先候補が一つだけの場合の規則。他にキーボード入力先がなければ、対象を厳密に
    /// 指定した背面のテキスト・キー入力を許可し、その対象に限定して結果を検証する。
    #[test]
    fn singleton_window_permits_background_keyboard_with_target_bound_verification() {
        let facts = matched_facts();
        for action in [BackgroundAction::InsertText, BackgroundAction::GenericKey] {
            match decide_background_input(TARGET, &facts, action) {
                BackgroundInputDecision::Execute { verification } => {
                    assert_eq!(verification.window_id, TARGET.window_id);
                }
                other => panic!("{action:?} expected Execute, got {other:?}"),
            }
        }
    }

    /// An addressed element that cannot be proven to descend from the
    /// requested window refuses every route — a cached element under the right
    /// cache key is not sufficient after a lifecycle or Space transition.
    ///
    /// 指定要素から親をたどって対象ウィンドウに属すると確認できなければ、
    /// どの経路も拒否する。ライフサイクルや Space が変わった後は、
    /// 正しいキーでキャッシュされているだけでは十分ではない。
    #[test]
    fn unproven_element_ancestry_refuses_all_routes() {
        for element in [
            ElementAncestry::OutsideTargetWindow,
            ElementAncestry::Unproven,
        ] {
            let facts = BackgroundTargetFacts {
                element,
                ..matched_facts()
            };
            for action in ALL_ACTIONS {
                assert_eq!(
                    code_of(decide_background_input(TARGET, &facts, action)),
                    refusal_codes::ELEMENT_OUTSIDE_TARGET_WINDOW,
                    "{action:?} with {element:?}"
                );
            }
        }
    }

    // 【補足】要素の所属が証明済みなら、ウィンドウが最小化中でも AxSemantic は実行できることを確認する。
    #[test]
    fn proven_element_ancestry_executes_semantic_ax_even_when_minimized() {
        let facts = BackgroundTargetFacts {
            element: ElementAncestry::ProvenDescendant,
            target_minimized: Some(true),
            ..matched_facts()
        };
        assert!(decide_background_input(TARGET, &facts, BackgroundAction::AxSemantic).is_execute());
    }

    /// Refusal precedence: exactness failures are reported before state or
    /// cardinality failures so the caller fixes the most fundamental fact.
    ///
    /// 拒否理由の優先順。対象の特定に失敗した場合は、状態や候補数の問題より先に
    /// 報告し、呼び出し元が最も基本的な前提から修正できるようにする。
    #[test]
    fn refusal_precedence_owner_before_element_before_scope_before_state() {
        let worst = BackgroundTargetFacts {
            window_server: WindowServerOwnership::ForeignPid { owner_pid: 9 },
            ax_window_present: false,
            target_minimized: Some(true),
            app_hidden: Some(true),
            competing_keyboard_destinations: 3,
            keyboard_focus_matches_target: false,
            element: ElementAncestry::OutsideTargetWindow,
        };
        assert_eq!(
            code_of(decide_background_input(
                TARGET,
                &worst,
                BackgroundAction::InsertText
            )),
            refusal_codes::OWNER_PID_MISMATCH
        );
        let bad_element = BackgroundTargetFacts {
            window_server: WindowServerOwnership::SamePid,
            ..worst.clone()
        };
        assert_eq!(
            code_of(decide_background_input(
                TARGET,
                &bad_element,
                BackgroundAction::InsertText
            )),
            refusal_codes::ELEMENT_OUTSIDE_TARGET_WINDOW
        );
        let unresolved = BackgroundTargetFacts {
            element: ElementAncestry::NotAddressed,
            ..bad_element
        };
        assert_eq!(
            code_of(decide_background_input(
                TARGET,
                &unresolved,
                BackgroundAction::InsertText
            )),
            refusal_codes::OFF_SPACE_OR_AX_UNRESOLVED
        );
        let minimized = BackgroundTargetFacts {
            ax_window_present: true,
            ..unresolved
        };
        assert_eq!(
            code_of(decide_background_input(
                TARGET,
                &minimized,
                BackgroundAction::InsertText
            )),
            refusal_codes::MINIMIZED_OR_HIDDEN
        );
    }

    // 【補足】最後の 2 件は background_input_capability_report の JSON 形状と、拒否時に
    // 安定した拒否コードが入ることを確認する（クライアントが依存する出力形式の回帰防止）。
    #[test]
    fn capability_report_shape_is_stable() {
        let report = background_input_capability_report(TARGET, &matched_facts(), Some(true));
        assert_eq!(report["exact_window"]["status"], "matched");
        assert_eq!(report["exact_window"]["pid"], 42);
        assert_eq!(report["exact_window"]["window_id"], 700);
        assert_eq!(report["routes"][0]["route"], "accessibility");
        assert_eq!(report["routes"][0]["status"], "available");
        assert_eq!(report["routes"][2]["route"], "pid_keyboard");
        assert_eq!(report["routes"][2]["status"], "available");
        assert_eq!(report["observation"]["one_shot_capture"], "available");
        assert_eq!(report["observation"]["frame_freshness"], "unknown");
    }

    #[test]
    fn capability_report_refusals_carry_stable_reason_codes() {
        let facts = BackgroundTargetFacts {
            ax_window_present: false,
            ..matched_facts()
        };
        let report = background_input_capability_report(TARGET, &facts, Some(false));
        assert_eq!(report["exact_window"]["status"], "ax_unresolved");
        for route in report["routes"].as_array().unwrap() {
            assert_eq!(route["status"], "refused");
            assert_eq!(route["reason"], refusal_codes::OFF_SPACE_OR_AX_UNRESOLVED);
        }
        assert_eq!(report["observation"]["one_shot_capture"], "unavailable");

        let two_windows = BackgroundTargetFacts {
            competing_keyboard_destinations: 1,
            ..matched_facts()
        };
        let report = background_input_capability_report(TARGET, &two_windows, None);
        assert_eq!(report["routes"][0]["status"], "available");
        assert_eq!(report["routes"][2]["status"], "refused");
        assert_eq!(
            report["routes"][2]["reason"],
            refusal_codes::SAME_PID_KEYBOARD_AMBIGUITY
        );
        assert_eq!(report["observation"]["one_shot_capture"], "unknown");
    }
}
