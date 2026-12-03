//! Canonical cursor-theme semantics and `cua.default` runtime parameters.
//!
//! The default artwork is authored as a checked-in dotLottie archive and
//! compiled into the bounded artifact embedded by [`crate::theme_artifact`].
//! This module owns transport-neutral state, session colors, and the shared
//! runtime float transform. It does not parse Lottie at runtime.
//!
//! カーソルテーマに共通する操作の意味付けと、`cua.default` の実行時パラメーター。
//!
//! 既定の絵柄の原本はリポジトリに含めた dotLottie アーカイブである。
//! コンパイルして制限付き形式の成果物とし、[`crate::theme_artifact`] が埋め込む。
//! このモジュールは通信方式に依存しない状態、セッションの色、実行時に共用する
//! 浮遊アニメーションの変換を担当する。実行時に Lottie 自体を解析することはない。

// 【補足】このファイルの役割:
// - カーソルの「今どの操作を表示しているか」という表示状態（CursorVisualState）の状態遷移、
//   セッションごとのカーソル色の決定、全アクション共通の「ふわふわ浮く」動きの計算を担う。
// - 実際の絵柄の描画は theme_artifact.rs（コンパイル済みテーマの描画）に委譲する。
// - 主な呼び出し元: src/render_state.rs（BeginAction/EndAction で begin()/end()、毎フレーム tick()、
//   描画時に paint_default_theme_with_fill() 等）。
// - CursorAction 等の列挙型は cua_driver_contract クレート（言語間で共有する API 定義）から
//   別名を付けて再公開している（`as` で改名。例: CursorDelivery → DeliveryModifier）。
use serde::{Deserialize, Serialize};

pub use cua_driver_contract::{
    CursorAction, CursorDelivery as DeliveryModifier, CursorPlayback as PlaybackKind,
    CursorReducedMotion as ReducedMotion, CursorTarget as TargetModifier,
};

// 【補足】既定テーマの ID・版・互換プロファイル（assets/build_default_theme.py の
// semantic_manifest() と一致させる値）。CANVAS_SIZE はテーマの描画キャンバス（128）、
// DISPLAY_SIZE は画面上でのカーソルの表示サイズ（42 ポイント）。浮遊アニメーションは 4 秒周期。
pub const DEFAULT_THEME_ID: &str = "cua.default";
pub const DEFAULT_THEME_VERSION: &str = "2.0.0";
pub const THEME_PROFILE: &str = "cua-driver-actions-v2";
pub const CANVAS_SIZE: f32 = 128.0;
pub const DISPLAY_SIZE: f32 = 42.0;
const FLOAT_DURATION_SECS: f32 = 4.0;

// 【補足】既定カーソルの色（Cua ブルー、RGBA）と、名前付きセッションに割り当てる 9 色のパレット。
// 複数のエージェントが同時に動くとき、カーソルの色で見分けられるようにする。
pub const DEFAULT_CURSOR_FILL: [u8; 4] = [94, 192, 232, 255];

const SESSION_CURSOR_FILLS: &[[u8; 4]] = &[
    [178, 132, 255, 255],
    [247, 132, 170, 255],
    [96, 218, 174, 255],
    [244, 178, 66, 255],
    [76, 204, 224, 255],
    [221, 113, 236, 255],
    [232, 82, 98, 255],
    [184, 220, 54, 255],
    [80, 126, 236, 255],
];

/// Return the stable fill color for one session-owned cursor.
///
/// The anonymous/default cursor keeps the original Cua blue. Named sessions
/// hash into the former multi-cursor palette so concurrent runs are visually
/// distinct without accepting an agent-controlled styling argument.
///
/// セッションが所有する一つのカーソルの、安定した塗り色を返す。
///
/// 匿名または既定のカーソルには元の Cua ブルーを使う。名前付きセッションは
/// ハッシュで従来の複数カーソル用パレットに割り当てる。エージェントから
/// スタイルを指定する引数を受け取らず、同時に動くセッションを見分けられる。
pub fn session_fill_rgba(session_id: &str) -> [u8; 4] {
    if session_id.is_empty() || session_id == "default" {
        return DEFAULT_CURSOR_FILL;
    }

    SESSION_CURSOR_FILLS[stable_session_index(session_id, SESSION_CURSOR_FILLS.len())]
}

// 【補足】同じ色を "#RRGGBB" 形式の文字列で返す（例: "default" → "#5EC0E8"）。
pub fn session_fill_hex(session_id: &str) -> String {
    let [r, g, b, _] = session_fill_rgba(session_id);
    format!("#{r:02X}{g:02X}{b:02X}")
}

// 【補足】セッション ID からパレットの添字を決める。同じ ID なら常に同じ色になる（安定）。
// 1. 末尾の区切り（- _ .）以降が正の整数なら (番号 - 1) % 色数（例: "agent-1" → 0, "agent-2" → 1）
//    → 連番のセッションが確実に別の色になる
// 2. 末尾が英字 1 文字なら a=0, b=1, ... で割り当てる（例: "worker-b" → 1）
// 3. それ以外は ID 全体の FNV-1a ハッシュ（定数 2166136261 / 16777619 が FNV の基準値と係数）で決める
//    wrapping_mul はオーバーフロー時に折り返す掛け算（Java の int 演算と同じ挙動を明示的に指定）。
fn stable_session_index(id: &str, count: usize) -> usize {
    let suffix = id
        .rfind(['-', '_', '.'])
        .map(|index| &id[index + 1..])
        .unwrap_or(id);
    if let Ok(number) = suffix.parse::<usize>() {
        if number > 0 {
            return (number - 1) % count;
        }
    }
    if suffix.len() == 1 {
        if let Some(character) = suffix.chars().next() {
            if character.is_ascii_alphabetic() {
                return (character.to_ascii_lowercase() as usize - b'a' as usize) % count;
            }
        }
    }

    let mut hash: u32 = 2_166_136_261;
    for character in id.chars() {
        hash ^= character as u32;
        hash = hash.wrapping_mul(16_777_619);
    }
    hash as usize % count
}

// 【補足】カーソル 1 個の表示状態。
// - requested_action / resolved_action: 要求された操作と実際に表示中の操作（現状は常に同じ値を設定）
// - delivery / target: バッジに出す修飾（入力の届け方・操作対象）
// - elapsed_secs: 現在の操作アニメーション開始からの経過秒（フレーム番号の計算に使う）
// - reduced_motion: 動きを減らす設定（On なら浮遊アニメを止める）
// - preempted_count: 前の操作が終わる前に別の操作で上書きされた回数（診断用）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CursorVisualState {
    pub requested_action: CursorAction,
    pub resolved_action: CursorAction,
    pub delivery: Option<DeliveryModifier>,
    pub target: Option<TargetModifier>,
    pub elapsed_secs: f64,
    /// Grace period remaining after a short tool call ends, so observe/key
    /// cues remain visible for at least one rendered frame.
    ///
    /// 短いツール呼び出しが終わってから表示を残す猶予時間。観測やキー操作を
    /// 示す印が、少なくとも 1 フレームは描画されるようにする。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ending_secs: Option<f64>,
    pub reduced_motion: ReducedMotion,
    pub preempted_count: u64,
}

impl Default for CursorVisualState {
    fn default() -> Self {
        Self {
            requested_action: CursorAction::Idle,
            resolved_action: CursorAction::Idle,
            delivery: None,
            target: None,
            elapsed_secs: 0.0,
            ending_secs: None,
            reduced_motion: ReducedMotion::Auto,
            preempted_count: 0,
        }
    }
}

impl CursorVisualState {
    // 【補足】操作の表示を開始する（OverlayCommand::BeginAction から呼ばれる）。別の操作の表示中に
    // 割り込んだ場合は preempted_count を数え、経過時間と終了猶予をリセットする。
    pub fn begin(
        &mut self,
        action: CursorAction,
        delivery: Option<DeliveryModifier>,
        target: Option<TargetModifier>,
    ) {
        if self.resolved_action != CursorAction::Idle && self.resolved_action != action {
            self.preempted_count = self.preempted_count.saturating_add(1);
        }
        self.requested_action = action;
        self.resolved_action = action;
        self.delivery = delivery;
        self.target = target;
        self.elapsed_secs = 0.0;
        self.ending_secs = None;
    }

    // 【補足】操作の表示を終える要求（EndAction）。表示中の操作と一致し、かつ押し続け（Held）や
    // 繰り返し（Loop）型の場合だけ、0.4 秒の猶予（ending_secs）を設定する。すぐ Idle にしないのは、
    // 短いツール呼び出しでも合図が一瞬は見えるようにするため。1 回再生（OneShot）型は tick() で自然に終わる。
    // 別の操作の end が来ても無視する（後から始まった操作の表示を誤って消さないため）。
    pub fn end(&mut self, action: CursorAction) {
        if self.resolved_action == action
            && matches!(action.playback(), PlaybackKind::Held | PlaybackKind::Loop)
        {
            self.ending_secs = Some(0.4);
        }
    }

    pub fn to_idle(&mut self) {
        self.requested_action = CursorAction::Idle;
        self.resolved_action = CursorAction::Idle;
        self.delivery = None;
        self.target = None;
        self.elapsed_secs = 0.0;
        self.ending_secs = None;
    }

    // 【補足】毎フレーム呼ばれ、dt 秒だけ時間を進める。
    // 1. 経過時間を加算（1 日 = 86400 秒で頭打ちにして浮動小数点の精度劣化を防ぐ）
    // 2. 終了猶予中なら残り時間を減らし、尽きたら Idle に戻す
    // 3. 1 回再生型の操作はアニメーションの長さを過ぎたら Idle に戻す
    pub fn tick(&mut self, dt: f64) {
        let dt = dt.max(0.0);
        self.elapsed_secs = (self.elapsed_secs + dt).min(86_400.0);
        if let Some(remaining) = self.ending_secs {
            if remaining <= dt {
                self.to_idle();
                return;
            }
            self.ending_secs = Some(remaining - dt);
        }
        let action = self.resolved_action;
        if action.playback() == PlaybackKind::OneShot && self.elapsed_secs >= action.duration_secs()
        {
            self.to_idle();
        }
    }

    // 【補足】再生方式を外部向けの文字列（"loop" / "sustain" / "one_shot"）にする。状態報告用。
    pub fn phase(&self) -> &'static str {
        match self.resolved_action.playback() {
            PlaybackKind::Resting | PlaybackKind::Loop => "loop",
            PlaybackKind::Held => "sustain",
            PlaybackKind::OneShot => "one_shot",
        }
    }

    // 【補足】現在表示すべきアニメーションのフレーム番号（30fps 換算）を求める。
    // 繰り返し系は経過時間を長さで割った余り（rem_euclid は負にならない剰余）、1 回再生は最後のフレームで止める。
    pub fn frame(&self) -> u32 {
        let duration = self.resolved_action.duration_secs().max(1.0 / 30.0);
        let elapsed = match self.resolved_action.playback() {
            PlaybackKind::Resting | PlaybackKind::Loop | PlaybackKind::Held => {
                self.elapsed_secs.rem_euclid(duration)
            }
            PlaybackKind::OneShot => self.elapsed_secs.min(duration),
        };
        (elapsed * 30.0).floor() as u32
    }
}

// 【補足】全アクション共通の浮遊アニメーション。4 秒周期で (x ずれ, y ずれ, 回転[ラジアン]) を返す。
// x は ±5、y は -11〜+1 の範囲で円を描くように動き、回転は ±2.5 度で揺れる。
// reduced_motion が On（OS の「視差効果を減らす」等）のときは動かさない。
// pub(crate) はクレート内だけに公開する可視性（Java のパッケージプライベートに近い）。
pub(crate) fn shared_float_motion(visual: &CursorVisualState) -> (f32, f32, f32) {
    if visual.reduced_motion == ReducedMotion::On {
        return (0.0, 0.0, 0.0);
    }

    let progress =
        (visual.elapsed_secs as f32).rem_euclid(FLOAT_DURATION_SECS) / FLOAT_DURATION_SECS;
    let angle = progress * std::f32::consts::TAU;
    (
        angle.sin() * 5.0,
        6.0 * angle.cos() - 5.0,
        2.5_f32.to_radians() * angle.cos(),
    )
}

/// Paint one frame of the embedded actions-v2 theme.
///
/// `anchor_x/y` is the existing overlay's cursor centre. The Lottie canvas is
/// centred there so the established click offset and path physics remain
/// unchanged. `heading` rotates the artwork around the canvas centre.
///
/// 組み込みの actions-v2 テーマを 1 フレーム描画する。
///
/// `anchor_x/y` は既存オーバーレイのカーソルの中心。Lottie の
/// キャンバスをそこに揃え、従来のクリックオフセットと経路の物理計算を
/// 維持する。`heading` の角度でキャンバスの中心を軸に絵柄を回す。
pub fn paint_default_theme(
    pm: &mut tiny_skia::Pixmap,
    visual: &CursorVisualState,
    anchor_x: f32,
    anchor_y: f32,
    heading: f32,
    backing_scale: f32,
    alpha: f32,
) {
    paint_default_theme_with_fill(
        pm,
        visual,
        anchor_x,
        anchor_y,
        heading,
        backing_scale,
        alpha,
        DEFAULT_CURSOR_FILL,
    );
}

// 【補足】埋め込みの既定テーマを取得し、ティントキーの青を fill_rgba（セッション色）に置き換えて描く。
// paint_default_theme() は既定色（Cua ブルー）固定版。
#[allow(clippy::too_many_arguments)]
pub fn paint_default_theme_with_fill(
    pm: &mut tiny_skia::Pixmap,
    visual: &CursorVisualState,
    anchor_x: f32,
    anchor_y: f32,
    heading: f32,
    backing_scale: f32,
    alpha: f32,
    fill_rgba: [u8; 4],
) {
    let theme = crate::theme_artifact::embedded_default_theme();
    crate::theme_artifact::paint_compiled_theme_with_tint(
        pm,
        &theme,
        visual,
        anchor_x,
        anchor_y,
        heading,
        backing_scale,
        alpha,
        Some(fill_rgba),
    );
}

// 【補足】テスト: アクション定義の網羅、セッション色の決定、既定テーマの描画結果（色・光彩の範囲）、
// 表示状態の遷移（OneShot の自動終了、Held の終了待ち）、浮遊アニメの共通性を検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】アクションが 12 種類で名前が重複しないこと（テーマ側の 12 アニメーションと対応）。
    #[test]
    fn full_profile_has_twelve_unique_actions() {
        let mut names = std::collections::BTreeSet::new();
        for action in CursorAction::ALL {
            assert!(names.insert(action.as_str()));
        }
        assert_eq!(names.len(), 12);
    }

    // 【補足】表示サイズが 42 ポイントであること（変更するとレイアウト全体に影響するため固定値を確認）。
    #[test]
    fn default_theme_uses_compact_42_point_footprint() {
        assert_eq!(DISPLAY_SIZE, 42.0);
    }

    // 【補足】"default" セッションは元の Cua ブルーのままであること。
    #[test]
    fn default_cursor_keeps_original_blue_fill() {
        assert_eq!(session_fill_rgba("default"), DEFAULT_CURSOR_FILL);
        assert_eq!(session_fill_hex("default"), "#5EC0E8");
    }

    // 【補足】同じ名前なら同じ色、連番の別セッションは別の色、かつ既定色とも異なること。
    #[test]
    fn named_session_colors_are_stable_and_distinct() {
        assert_eq!(session_fill_rgba("agent-1"), session_fill_rgba("agent-1"));
        assert_ne!(session_fill_rgba("agent-1"), session_fill_rgba("agent-2"));
        assert_ne!(session_fill_rgba("agent-2"), DEFAULT_CURSOR_FILL);
    }

    // 【補足】指定した塗り色 [12,34,56] がそのまま現れ（ティント置換が効いている）、白い縁取りと、
    // 塗り色と同系統の半透明の光彩も描かれていることを画素から確認する。
    #[test]
    fn default_cursor_uses_parameterized_fill_white_ink_and_matching_glow() {
        let mut pixmap = tiny_skia::Pixmap::new(256, 256).unwrap();
        paint_default_theme_with_fill(
            &mut pixmap,
            &CursorVisualState::default(),
            128.0,
            128.0,
            std::f32::consts::FRAC_PI_4,
            2.0,
            1.0,
            [12, 34, 56, 255],
        );

        let pixels = pixmap.data().chunks_exact(4).collect::<Vec<_>>();
        assert!(pixels.iter().any(|pixel| *pixel == [12, 34, 56, 255]));
        assert!(pixels.iter().any(|pixel| *pixel == [255, 255, 255, 255]));
        assert!(pixels.iter().any(|pixel| pixel[2] > pixel[1]
            && pixel[1] > pixel[0]
            && pixel[0] > 0
            && pixel[3] > 16
            && pixel[3] < 200));
    }

    // 【補足】光彩がカーソル本体の上下左右すべてで 4px 以上外側まで広がっていることを確認する。
    // 本体色の画素と光彩らしい画素それぞれの外接矩形を求めて比較している。
    // reduced_motion=On で浮遊を止め、描画位置を決定的にしている。
    #[test]
    fn matching_glow_surrounds_the_full_pointer_silhouette() {
        let mut pixmap = tiny_skia::Pixmap::new(256, 256).unwrap();
        let visual = CursorVisualState {
            reduced_motion: ReducedMotion::On,
            ..CursorVisualState::default()
        };
        paint_default_theme_with_fill(
            &mut pixmap,
            &visual,
            128.0,
            128.0,
            std::f32::consts::FRAC_PI_4,
            2.0,
            1.0,
            [12, 34, 56, 255],
        );

        let bounds = |predicate: &dyn Fn(&[u8]) -> bool| {
            let mut result = (u32::MAX, u32::MAX, 0, 0);
            for (index, pixel) in pixmap.data().chunks_exact(4).enumerate() {
                if predicate(pixel) {
                    let x = index as u32 % pixmap.width();
                    let y = index as u32 / pixmap.width();
                    result.0 = result.0.min(x);
                    result.1 = result.1.min(y);
                    result.2 = result.2.max(x);
                    result.3 = result.3.max(y);
                }
            }
            result
        };
        let body = bounds(&|pixel| pixel == [12, 34, 56, 255]);
        let glow = bounds(&|pixel| {
            pixel[2] > pixel[1]
                && pixel[1] > pixel[0]
                && pixel[0] > 0
                && pixel[3] > 8
                && pixel[3] < 220
        });

        assert!(
            glow.0 + 4 <= body.0,
            "glow should cover the pointer's left edge: body={body:?}, glow={glow:?}"
        );
        assert!(
            glow.1 + 4 <= body.1,
            "glow should cover the pointer's top edge: body={body:?}, glow={glow:?}"
        );
        assert!(
            glow.2 >= body.2 + 4,
            "glow should cover the pointer's right edge: body={body:?}, glow={glow:?}"
        );
        assert!(
            glow.3 >= body.3 + 4,
            "glow should cover the pointer's bottom edge: body={body:?}, glow={glow:?}"
        );
    }

    // 【補足】delivery/target の修飾はバッジ（ホスト側）が描くもので、テーマの絵柄には影響しない
    // ことを、修飾あり/なしの描画結果がバイト単位で一致することで確認する。
    #[test]
    fn action_theme_ignores_host_owned_modifiers() {
        let mut base = tiny_skia::Pixmap::new(128, 128).unwrap();
        let mut pixmap = tiny_skia::Pixmap::new(128, 128).unwrap();
        let base_visual = CursorVisualState {
            reduced_motion: ReducedMotion::On,
            ..CursorVisualState::default()
        };
        let visual = CursorVisualState {
            delivery: Some(DeliveryModifier::Foreground),
            target: Some(TargetModifier::Pixel),
            reduced_motion: ReducedMotion::On,
            ..CursorVisualState::default()
        };
        paint_default_theme_with_fill(
            &mut base,
            &base_visual,
            64.0,
            64.0,
            std::f32::consts::FRAC_PI_4,
            1.0,
            1.0,
            [12, 34, 56, 255],
        );
        paint_default_theme_with_fill(
            &mut pixmap,
            &visual,
            64.0,
            64.0,
            std::f32::consts::FRAC_PI_4,
            1.0,
            1.0,
            [12, 34, 56, 255],
        );

        assert_eq!(pixmap.data(), base.data());
    }

    // 【補足】どのアクション中でも同じ時刻なら浮遊の動きが同一であること（全レイヤーが揃って動く）。
    #[test]
    fn every_action_inherits_the_same_floating_base_motion() {
        let idle = CursorVisualState {
            elapsed_secs: 0.75,
            ..CursorVisualState::default()
        };
        let expected = shared_float_motion(&idle);
        assert_ne!(expected, (0.0, 0.0, 0.0));

        for action in CursorAction::ALL {
            let mut visual = CursorVisualState::default();
            visual.begin(action, None, None);
            visual.elapsed_secs = 0.75;
            assert_eq!(
                shared_float_motion(&visual),
                expected,
                "{} did not inherit the shared floating motion",
                action.as_str()
            );
        }
    }

    // 【補足】reduced_motion=On では浮遊の動きが完全に 0 になること（アクセシビリティ対応）。
    #[test]
    fn reduced_motion_disables_shared_floating_motion() {
        let visual = CursorVisualState {
            elapsed_secs: 0.75,
            reduced_motion: ReducedMotion::On,
            ..CursorVisualState::default()
        };
        assert_eq!(shared_float_motion(&visual), (0.0, 0.0, 0.0));
    }

    // 【補足】クリック（1 回再生型）はアニメーションの長さを過ぎると Idle に戻り、修飾も消えること。
    #[test]
    fn one_shot_returns_to_idle() {
        let mut state = CursorVisualState::default();
        state.begin(CursorAction::Click, None, Some(TargetModifier::Pixel));
        state.tick(CursorAction::Click.duration_secs() + 0.01);
        assert_eq!(state.resolved_action, CursorAction::Idle);
        assert_eq!(state.target, None);
    }

    // 【補足】文字入力（押し続け型）は 30 秒経っても終わらず、別アクションの end では終わらず、
    // 一致する end の後 0.4 秒の猶予を過ぎて初めて Idle に戻ることを確認する。
    #[test]
    fn held_action_waits_for_matching_end() {
        let mut state = CursorVisualState::default();
        state.begin(CursorAction::Text, Some(DeliveryModifier::Foreground), None);
        state.tick(30.0);
        assert_eq!(state.resolved_action, CursorAction::Text);
        state.end(CursorAction::Click);
        assert_eq!(state.resolved_action, CursorAction::Text);
        state.end(CursorAction::Text);
        assert_eq!(state.resolved_action, CursorAction::Text);
        state.tick(0.41);
        assert_eq!(state.resolved_action, CursorAction::Idle);
    }

    // 【補足】全アクション × 等倍/2 倍で、何かしらの画素が描かれる（描画が空にならない）ことを確認。
    #[test]
    fn every_action_renders_pixels_at_one_and_two_x() {
        for action in CursorAction::ALL {
            for scale in [1.0, 2.0] {
                let mut pm = tiny_skia::Pixmap::new(256, 256).unwrap();
                let mut visual = CursorVisualState::default();
                visual.begin(
                    action,
                    Some(DeliveryModifier::Background),
                    Some(TargetModifier::Ax),
                );
                visual.elapsed_secs = action.duration_secs() * 0.4;
                paint_default_theme(&mut pm, &visual, 128.0, 128.0, 0.0, scale, 1.0);
                assert!(
                    pm.data().chunks_exact(4).any(|pixel| pixel[3] != 0),
                    "{} did not render at {scale}x",
                    action.as_str()
                );
            }
        }
    }
}
