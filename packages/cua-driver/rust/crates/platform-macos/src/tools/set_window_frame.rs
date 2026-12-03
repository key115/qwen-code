use async_trait::async_trait;
use core_foundation::base::{CFRelease, CFTypeRef};
use cua_driver_contract::SetWindowFrameInput;
use cua_driver_core::{
    action_record::{
        effect_from_value_readback, ActionEvidence, ActionExecutionRecord, ActionTransport,
        ActualDelivery, EvidenceKind, RequestedDelivery,
    },
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;

// 【補足】このファイルの役割: macOS 向け CUA ドライバーの `set_window_frame` ツール。
// 指定 pid のウィンドウ（window_id）の位置とサイズを、アクセシビリティ API の AXPosition / AXSize
// 書き込みで変更し、WindowServer から読み戻した実際のフレームで成否を検証する。
// ツール定義（名前・説明・スキーマ）は cua_driver_contract の共通契約から生成し、
// Windows/Linux 実装と仕様をそろえている。tools/mod.rs で SetWindowFrameTool として登録される。

// 【補足】状態を持たないユニット構造体（フィールドなし。Java のステートレスなシングルトンに近い）。
pub struct SetWindowFrameTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| {
        let contract = cua_driver_contract::tool_contract("set_window_frame")
            .expect("set_window_frame contract");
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

// 【補足】ウィンドウの矩形（左上原点の論理ポイント座標）。Copy なので値渡しで気軽に比較できる。
#[derive(Clone, Copy, Debug)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Frame {
    fn from_input(input: &SetWindowFrameInput) -> Self {
        Self {
            x: input.x,
            y: input.y,
            width: input.width,
            height: input.height,
        }
    }

    fn from_ax(rect: [f64; 4]) -> Self {
        Self {
            x: rect[0],
            y: rect[1],
            width: rect[2],
            height: rect[3],
        }
    }

    fn is_valid(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }

    fn approximately_eq(self, other: Self, tolerance: f64) -> bool {
        self.position_approximately_eq(other, tolerance)
            && self.size_approximately_eq(other, tolerance)
    }

    fn position_approximately_eq(self, other: Self, tolerance: f64) -> bool {
        (self.x - other.x).abs() <= tolerance && (self.y - other.y).abs() <= tolerance
    }

    fn size_approximately_eq(self, other: Self, tolerance: f64) -> bool {
        (self.width - other.width).abs() <= tolerance
            && (self.height - other.height).abs() <= tolerance
    }
}

// 【補足】mutate_and_verify() の結果。observed は WindowServer から読めた最終フレーム（読めなければ None）、
// confirmed は要求どおりになったか、changed は操作前から変化したか、mutation_errors は AX 書き込みの拒否理由。
// action_record() で「確認済み/変化あり/検証不能」の判定材料になる。
#[derive(Debug)]
struct FrameOutcome {
    requested: Frame,
    observed: Option<Frame>,
    confirmed: bool,
    changed: bool,
    mutation_errors: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FrameMutation {
    Position,
    Size,
}

// Position must precede size. On macOS Tahoe, writing AXPosition immediately
// after AXSize can silently restore the window's previous size even though both
// accessibility writes return success.
// 位置をサイズより先に設定する。macOS Tahoe では AXSize を設定した直後に AXPosition を
// 書き込むと、どちらの書き込みも成功したまま、サイズだけ以前の値に戻ることがある。
const FRAME_MUTATION_ORDER: [FrameMutation; 2] = [FrameMutation::Position, FrameMutation::Size];

const POSITION_ONLY: [FrameMutation; 1] = [FrameMutation::Position];
const SIZE_ONLY: [FrameMutation; 1] = [FrameMutation::Size];

// 【補足】要求値と観測値を許容誤差 2pt で比べ、まだずれている成分（位置/サイズ）だけを返す。
// 両方ずれていれば位置→サイズの順（FRAME_MUTATION_ORDER）で再設定する。
fn corrective_mutations(requested: Frame, observed: Frame) -> &'static [FrameMutation] {
    const TOLERANCE: f64 = 2.0;
    match (
        requested.position_approximately_eq(observed, TOLERANCE),
        requested.size_approximately_eq(observed, TOLERANCE),
    ) {
        (true, true) => &[],
        (false, true) => &POSITION_ONLY,
        (true, false) => &SIZE_ONLY,
        (false, false) => &FRAME_MUTATION_ORDER,
    }
}

// 【補足】WindowServer（macOS の画面合成サーバー）が持つ実際のウィンドウ境界を読む。
// AX の値はアプリ側の自己申告なので、検証にはこちらを使う。
fn window_server_frame(window_id: u32) -> Option<Frame> {
    crate::windows::window_bounds_by_id(window_id).map(|bounds| Frame {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
    })
}

// 【補足】ブロッキング処理の本体（invoke() から spawn_blocking で呼ばれる）。手順:
//   1. pid/window_id の範囲と、要求フレームの妥当性（有限値・正のサイズ）を検査する。
//   2. WindowServer 上で window_id が本当にその pid のものか確認する（他アプリの窓を動かさない）。
//   3. アプリの AX 要素から対象の AXWindow を探し、AXPosition/AXSize が書き込み可能か確認する。
//   4. 位置→サイズの順に書き込み、50ms 間隔で最大 20 回 WindowServer のフレームを読み戻す。
//      最初の 6 回は、ずれている成分だけを再設定して収束を促す。
//   5. 取得した AX オブジェクトを CFRelease で解放し（手動の参照カウント管理）、結果を返す。
// AXUIElementSetMessagingTimeout(2.0) は応答しないアプリで無限に待たないための 2 秒のタイムアウト。
fn mutate_and_verify(input: &SetWindowFrameInput) -> Result<FrameOutcome, String> {
    use crate::{
        ax::bindings::{
            ax_get_window_id, copy_ax_windows, element_screen_rect, is_attribute_settable,
            kAXErrorSuccess, set_point_attr, set_size_attr, AXUIElementCreateApplication,
            AXUIElementSetMessagingTimeout,
        },
        windows::WindowOwner,
    };

    let pid = i32::try_from(input.pid)
        .map_err(|_| format!("pid {} is out of range on macOS", input.pid))?;
    let window_id = u32::try_from(input.window_id)
        .map_err(|_| format!("window_id {} is out of range on macOS", input.window_id))?;
    let requested = Frame::from_input(input);
    if !requested.is_valid() {
        return Err("x/y must be finite and width/height must be finite positive numbers".into());
    }

    match crate::windows::resolve_window_owner(pid, window_id) {
        WindowOwner::SamePid => {}
        WindowOwner::ForeignPid {
            owner_pid,
            owner_app_name,
        } => {
            return Err(format!(
                "window_id {window_id} belongs to pid {owner_pid} ({owner_app_name}), not pid {pid}"
            ));
        }
        WindowOwner::Unknown => {
            return Err(format!(
                "window_id {window_id} is closed, stale, or unknown to WindowServer"
            ));
        }
    }

    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return Err(format!(
                "could not create an accessibility element for pid {pid}"
            ));
        }
        AXUIElementSetMessagingTimeout(app, 2.0);
        let windows = copy_ax_windows(app);
        let target = windows
            .iter()
            .copied()
            .find(|window| ax_get_window_id(*window) == Some(window_id));

        let result = if let Some(target) = target {
            AXUIElementSetMessagingTimeout(target, 2.0);
            if !is_attribute_settable(target, "AXPosition") {
                Err(format!(
                    "window_id {window_id} does not expose a settable AXPosition"
                ))
            } else if !is_attribute_settable(target, "AXSize") {
                Err(format!(
                    "window_id {window_id} does not expose a settable AXSize"
                ))
            } else {
                let before = window_server_frame(window_id).ok_or_else(|| {
                    format!(
                        "could not read the current WindowServer frame of window_id {window_id}"
                    )
                });
                before.and_then(|before| {
                    let mut mutation_errors = Vec::new();
                    let apply_mutations = |mutations: &[FrameMutation]| {
                        let mut errors = Vec::new();
                        for mutation in mutations {
                            let (attribute, error) = match mutation {
                                FrameMutation::Position => (
                                    "AXPosition",
                                    set_point_attr(target, "AXPosition", requested.x, requested.y),
                                ),
                                FrameMutation::Size => (
                                    "AXSize",
                                    set_size_attr(
                                        target,
                                        "AXSize",
                                        requested.width,
                                        requested.height,
                                    ),
                                ),
                            };
                            if error != kAXErrorSuccess {
                                errors
                                    .push(format!("{attribute} was rejected with AXError {error}"));
                            }
                        }
                        errors
                    };
                    mutation_errors.extend(apply_mutations(&FRAME_MUTATION_ORDER));

                    let mut observed = None;
                    for attempt in 0..20 {
                        std::thread::sleep(std::time::Duration::from_millis(50));

                        // Tahoe can settle either mutation while rolling the other one
                        // back. Correct only the component that still differs so the two
                        // writes converge instead of continually undoing each other.
                        // Tahoe では一方の変更が確定し、もう一方が元に戻る場合がある。書き込みが互いを
                        // 繰り返し打ち消さず、目的の値に収束するよう、まだ違っている方だけを修正する。
                        if attempt < 6 {
                            if let Some(rect) = element_screen_rect(target) {
                                let corrections =
                                    corrective_mutations(requested, Frame::from_ax(rect));
                                mutation_errors.extend(apply_mutations(corrections));
                            }
                        }

                        // Confirmation comes from WindowServer, not the AX values written
                        // above. This is also the coordinate source exposed by list_windows.
                        // 確認には書き込んだ AX 値でなく、list_windows と同じ WindowServer の座標を使う。
                        if let Some(frame) = window_server_frame(window_id) {
                            observed = Some(frame);
                            if frame.approximately_eq(requested, 2.0) {
                                break;
                            }
                        }
                    }
                    let confirmed =
                        observed.is_some_and(|frame| frame.approximately_eq(requested, 2.0));
                    let changed =
                        observed.is_some_and(|frame| !frame.approximately_eq(before, 2.0));
                    Ok(FrameOutcome {
                        requested,
                        observed,
                        confirmed,
                        changed,
                        mutation_errors,
                    })
                })
            }
        } else {
            Err(format!(
                "window_id {window_id} belongs to pid {pid} in WindowServer but has no matching AXWindow"
            ))
        };

        for window in windows {
            CFRelease(window as CFTypeRef);
        }
        CFRelease(app as CFTypeRef);
        result
    }
}

// 【補足】結果を操作記録（ActionExecutionRecord）に変換する。読み戻せた場合だけ証拠（ValueReadback）を付け、
// 読めなかった場合に「確認済み」と偽らないようにする（下のテストで検証）。
fn action_record(outcome: &FrameOutcome) -> ActionExecutionRecord {
    let effect = effect_from_value_readback(
        outcome.confirmed,
        outcome.changed,
        outcome.observed.is_some(),
    );
    let mut builder = ActionExecutionRecord::builder(
        effect,
        ActionTransport::MacosAxWindowFrame,
        RequestedDelivery::NotApplicable,
    )
    .actual_delivery(ActualDelivery::NotApplicable)
    .detail(format!(
        "requested={:?} observed={:?} mutation_errors={:?}",
        outcome.requested, outcome.observed, outcome.mutation_errors,
    ));
    if outcome.observed.is_some() {
        builder = builder.evidence(ActionEvidence {
            kind: EvidenceKind::ValueReadback,
            detail: if outcome.confirmed {
                "WindowServer matched the requested frame within 2 points".into()
            } else {
                "WindowServer returned a frame that did not match the request".into()
            },
        });
    }
    builder.build().expect("set_window_frame record is valid")
}

#[async_trait]
impl Tool for SetWindowFrameTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let input: SetWindowFrameInput =
            match cua_driver_core::tool_args::parse_typed_input("set_window_frame", args) {
                Ok(input) => input,
                Err(result) => return result,
            };
        let outcome = match tokio::task::spawn_blocking(move || mutate_and_verify(&input)).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(error)) => return ToolResult::error(format!("set_window_frame: {error}")),
            Err(error) => {
                return ToolResult::error(format!(
                    "set_window_frame: blocking task failed: {error}"
                ));
            }
        };
        ToolResult::text(if outcome.confirmed {
            "Set and verified the requested window frame."
        } else if outcome.observed.is_none() {
            "The native window mutation was attempted, but its resulting frame could not be read back."
        } else {
            "The window frame did not settle at the requested geometry."
        })
        .with_action_record(action_record(&outcome))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】サイズ 0 や NaN を含むフレームが不正と判定されることを検証する（不正値を AX に渡さないため）。
    #[test]
    fn frame_validation_rejects_non_positive_or_non_finite_size() {
        assert!(Frame {
            x: 0.0,
            y: 0.0,
            width: 800.0,
            height: 600.0,
        }
        .is_valid());
        assert!(!Frame {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 600.0,
        }
        .is_valid());
        assert!(!Frame {
            x: f64::NAN,
            y: 0.0,
            width: 800.0,
            height: 600.0,
        }
        .is_valid());
    }

    // 【補足】読み戻し比較の許容誤差が 2pt であることを検証する。OS 側の丸めで 1〜1.5pt ずれても成功、
    // 3pt ずれたら失敗と判定される。
    #[test]
    fn frame_readback_uses_small_platform_tolerance() {
        let requested = Frame {
            x: 10.0,
            y: 20.0,
            width: 800.0,
            height: 600.0,
        };
        assert!(requested.approximately_eq(
            Frame {
                x: 11.5,
                y: 19.0,
                width: 799.0,
                height: 601.0,
            },
            2.0
        ));
        assert!(!requested.approximately_eq(
            Frame {
                x: 13.0,
                ..requested
            },
            2.0
        ));
    }

    // 【補足】macOS Tahoe のサイズ巻き戻り問題を避けるため、書き込み順が位置→サイズであることを固定する回帰テスト。
    #[test]
    fn macos_applies_position_before_size_to_avoid_size_rollback() {
        assert_eq!(
            FRAME_MUTATION_ORDER,
            [FrameMutation::Position, FrameMutation::Size]
        );
    }

    // 【補足】位置だけずれていれば位置だけ、サイズだけずれていればサイズだけを再設定することを検証する。
    // 両方を毎回書くと互いに打ち消し合って収束しないため。
    #[test]
    fn corrective_pass_updates_only_the_component_that_did_not_settle() {
        let requested = Frame {
            x: 10.0,
            y: 20.0,
            width: 800.0,
            height: 600.0,
        };
        assert_eq!(
            corrective_mutations(
                requested,
                Frame {
                    x: 30.0,
                    y: 40.0,
                    ..requested
                }
            ),
            &POSITION_ONLY
        );
        assert_eq!(
            corrective_mutations(
                requested,
                Frame {
                    width: 900.0,
                    height: 700.0,
                    ..requested
                }
            ),
            &SIZE_ONLY
        );
    }

    // 【補足】フレームを読み戻せなかった場合、効果は Unverifiable（検証不能）で、証拠も付かないことを検証する。
    // 存在しない証拠を捏造してエージェントに成功と誤認させないため。
    #[test]
    fn missing_frame_readback_is_unverifiable_without_fabricated_evidence() {
        let frame = Frame {
            x: 10.0,
            y: 20.0,
            width: 800.0,
            height: 600.0,
        };
        let record = action_record(&FrameOutcome {
            requested: frame,
            observed: None,
            confirmed: false,
            changed: false,
            mutation_errors: vec!["AXPosition timed out".into()],
        });
        let projection = record.stable_projection().expect("valid projection");
        assert_eq!(
            projection.effect,
            cua_driver_core::action_record::ActionEffect::Unverifiable
        );
        assert_eq!(projection.evidence, None);
    }
}
