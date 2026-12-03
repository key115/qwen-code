use cursor_overlay::{
    render_frame, CursorAction, CursorConfig, DeliveryModifier, OverlayCommand, RenderStateCore,
    TargetModifier,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

// 【補足】このファイルの役割:
// - エージェント用カーソルオーバーレイの見た目を確認するための「ギャラリー用フレーム書き出し」サンプル
//   （Cargo の examples。`cargo run -p cursor-overlay --example export_gallery_frames -- <出力先>` で実行）。
// - 本番の描画関数 render_frame()（src/lib.rs）をそのまま使い、各状態を 4 秒分（30fps × 4 = 120 枚）の
//   PNG 連番として書き出す。画面やウィンドウは使わずオフスクリーンで描画する。
// - 出力構成:
//   1. <出力先>/actions/<アクション名>/0000.png…  … 修飾なしの素のアクション 12 種
//   2. <出力先>/previews/<アクション>--<配信方法>--<対象>/… … 全組み合わせ（12 × 3 × 5 = 180 通り）
//      にセッションラベル付きバッジを重ねた本番相当の見た目

// 【補足】出力画像は 256x256 ピクセル、30fps で 4 秒分。PREVIEW_BACKING_SCALE は Retina 等の
// 高解像度ディスプレイの倍率（論理座標 1 = 1.5 物理ピクセル）を模擬する値。
// RUNTIME_SESSION_LABEL はプレビューのバッジに表示するセッション名の例。
const SIZE: u32 = 256;
const FPS: u32 = 30;
const DURATION_SECS: u32 = 4;
const PREVIEW_BACKING_SCALE: f32 = 1.5;
const RUNTIME_SESSION_LABEL: &str = "Research";

// 【補足】書き出す 1 状態分の設定。action = 操作種別（クリック等）、delivery = 入力の届け方
// （バックグラウンド/フォアグラウンド）、target = 操作対象の種類（アクセシビリティ要素・ピクセル座標・
// ブラウザ・デスクトップ）、session_label = バッジに出すラベル。
// Option<T> は Java の Optional / null 許容に相当し、None なら「その修飾なし」を意味する。
#[derive(Clone, Copy)]
struct GalleryState {
    action: CursorAction,
    delivery: Option<DeliveryModifier>,
    target: Option<TargetModifier>,
    session_label: Option<&'static str>,
}

// 【補足】本番で典型的な「全部入り」の状態（観察中・バックグラウンド配信・ブラウザ対象・ラベルあり）。
// #[cfg(test)] によりテストビルド時だけコンパイルされる（下のテストで使用）。
#[cfg(test)]
fn runtime_state() -> GalleryState {
    GalleryState {
        action: CursorAction::Observe,
        delivery: Some(DeliveryModifier::Background),
        target: Some(TargetModifier::Browser),
        session_label: Some(RUNTIME_SESSION_LABEL),
    }
}

// 【補足】プレビューで総当たりする配信方法（3 通り）と操作対象（5 通り）。None は「修飾なし」。
const DELIVERIES: [Option<DeliveryModifier>; 3] = [
    None,
    Some(DeliveryModifier::Background),
    Some(DeliveryModifier::Foreground),
];

const TARGETS: [Option<TargetModifier>; 5] = [
    None,
    Some(TargetModifier::Ax),
    Some(TargetModifier::Pixel),
    Some(TargetModifier::Browser),
    Some(TargetModifier::Desktop),
];

// 【補足】出力ディレクトリ名に使う短い文字列（slug）へ変換する。match は Java の switch 式に近いが、
// 列挙型の全ケースを網羅しないとコンパイルエラーになる点が異なる。
fn delivery_slug(delivery: Option<DeliveryModifier>) -> &'static str {
    match delivery {
        None => "none",
        Some(DeliveryModifier::Background) => "background",
        Some(DeliveryModifier::Foreground) => "foreground",
    }
}

fn target_slug(target: Option<TargetModifier>) -> &'static str {
    match target {
        None => "none",
        Some(TargetModifier::Ax) => "ax",
        Some(TargetModifier::Pixel) => "pixel",
        Some(TargetModifier::Browser) => "browser",
        Some(TargetModifier::Desktop) => "desktop",
    }
}

// 【補足】例えば Observe + Background + Browser なら "observe--background--browser" になる。
fn preview_slug(state: GalleryState) -> String {
    format!(
        "{}--{}--{}",
        state.action.as_str(),
        delivery_slug(state.delivery),
        target_slug(state.target),
    )
}

// 【補足】全アクション × 全配信方法 × 全対象の組み合わせを列挙し、
// (書き出し先ディレクトリ, 状態) のリストを返す。セッションラベルは常に付ける（本番の見た目を再現）。
fn preview_states(output: &Path) -> Vec<(PathBuf, GalleryState)> {
    let mut states = Vec::with_capacity(CursorAction::ALL.len() * DELIVERIES.len() * TARGETS.len());
    for action in CursorAction::ALL {
        for delivery in DELIVERIES {
            for target in TARGETS {
                let state = GalleryState {
                    action,
                    delivery,
                    target,
                    session_label: Some(RUNTIME_SESSION_LABEL),
                };
                states.push((output.join("previews").join(preview_slug(state)), state));
            }
        }
    }
    states
}

// 【補足】状態リストを複数スレッドで並列に書き出す。
// 1. ワーカー数 = CPU 並列数（取得失敗時 4）を上限 12 かつ状態数以下に制限
// 2. リストをワーカー数で均等に分割（div_ceil = 切り上げ除算）
// 3. std::thread::scope でスレッドを起動。scope を抜ける時に全スレッドの終了を待つので、
//    借用中の states をスレッドに安全に渡せる（Java の ExecutorService + invokeAll に近い）
fn export_states(states: Vec<(PathBuf, GalleryState)>) {
    let worker_count = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(4)
        .min(12)
        .min(states.len().max(1));
    let chunk_size = states.len().div_ceil(worker_count);
    std::thread::scope(|scope| {
        for chunk in states.chunks(chunk_size) {
            scope.spawn(move || {
                for (path, state) in chunk {
                    export_state(path, *state);
                }
            });
        }
    });
}

// 【補足】エントリポイント。第 1 引数で出力先を受け取り、まず素のアクション 12 種、
// 次に全組み合わせのプレビューを書き出す。引数がなければ expect() で使い方を表示して panic する。
fn main() {
    let output = std::env::args()
        .nth(1)
        .expect("usage: export_gallery_frames <output-directory>");
    let output = Path::new(&output);

    let mut states = Vec::new();
    for action in CursorAction::ALL {
        states.push((
            output.join("actions").join(action.as_str()),
            GalleryState {
                action,
                delivery: None,
                target: None,
                session_label: None,
            },
        ));
    }
    export_states(states);
    export_states(preview_states(output));
}

// 【補足】1 状態分の 120 フレームを PNG として書き出す。
// フレームごとに描画状態（RenderStateCore）を作り直し、経過時間 elapsed_secs だけを変えて描画する。
// 手順:
// 1. idle_hide_ms = 0 で「しばらく動かないとカーソルを隠す」挙動を無効化
// 2. カーソル位置を画像中央（論理座標）に置き、向き heading を 45 度（π/4）に固定
// 3. 本番と同じ OverlayCommand（セッションラベル設定 → アクション開始）を適用して状態を作る
// 4. render_frame() で描画し、乗算済みアルファを戻してから PNG 保存
fn export_state(output: &Path, state: GalleryState) {
    fs::create_dir_all(output).expect("create frame output");
    for frame in 0..FPS * DURATION_SECS {
        let mut config = CursorConfig::default();
        config.cursor_id = "gallery-session".into();
        let mut core = RenderStateCore::new(config);
        core.motion.idle_hide_ms = 0.0;
        core.pos = (
            f64::from(SIZE) / (2.0 * f64::from(PREVIEW_BACKING_SCALE)),
            f64::from(SIZE) / (2.0 * f64::from(PREVIEW_BACKING_SCALE)),
        );
        core.heading = f64::from(std::f32::consts::FRAC_PI_4);
        if let Some(session_label) = state.session_label {
            core.apply_command_base(
                OverlayCommand::SetSessionLabel(session_label.into()),
                false,
                false,
            );
        }
        core.apply_command_base(
            OverlayCommand::BeginAction {
                action: state.action,
                delivery: state.delivery,
                target: state.target,
            },
            false,
            false,
        );
        core.visual.elapsed_secs = f64::from(frame) / f64::from(FPS);
        let pixmap = render_frame(&core, SIZE, SIZE, 0.0, 0.0, None, PREVIEW_BACKING_SCALE);
        let pixels = unpremultiply_rgba(pixmap.data().to_vec());
        image::save_buffer_with_format(
            output.join(format!("{frame:04}.png")),
            &pixels,
            SIZE,
            SIZE,
            image::ColorType::Rgba8,
            image::ImageFormat::Png,
        )
        .expect("write frame");
    }
}

// 【補足】テスト: ギャラリー用の状態定義が本番構成を正しく反映しているかを検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】runtime_state() が本番の全要素（アクション・配信・対象・ラベル）を含むことを確認する。
    #[test]
    fn runtime_preview_uses_the_complete_production_composition() {
        let state = runtime_state();
        assert_eq!(state.action, CursorAction::Observe);
        assert_eq!(state.delivery, Some(DeliveryModifier::Background));
        assert_eq!(state.target, Some(TargetModifier::Browser));
        assert_eq!(state.session_label, Some(RUNTIME_SESSION_LABEL));
    }

    // 【補足】プレビューが 12 アクション × 3 配信 × 5 対象 = 180 通りを漏れなく、かつ重複なく
    // （slug が一意 = 出力ディレクトリが衝突しない）列挙していることを確認する。
    #[test]
    fn preview_inventory_covers_every_runtime_combination_once() {
        let root = Path::new("gallery");
        let states = preview_states(root);
        assert_eq!(states.len(), 12 * 3 * 5);

        let slugs = states
            .iter()
            .map(|(_, state)| preview_slug(*state))
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(slugs.len(), states.len());
        assert!(slugs.contains("observe--background--browser"));
        assert!(slugs.contains("idle--none--none"));
        assert!(slugs.contains("system--foreground--desktop"));
    }
}

// 【補足】描画ライブラリ（tiny-skia）の画素は「乗算済みアルファ（premultiplied alpha）」形式
// （RGB に既に α を掛けてある）だが、PNG は非乗算（straight alpha）を前提とする。
// そのため各画素の RGB を α で割り戻す（+ alpha / 2 は四捨五入のため）。α=0 の完全透明画素は黒にする。
// これをしないと半透明部分（光彩など）が暗く濁って保存される。
fn unpremultiply_rgba(mut pixels: Vec<u8>) -> Vec<u8> {
    for pixel in pixels.chunks_exact_mut(4) {
        let alpha = u16::from(pixel[3]);
        if alpha == 0 {
            pixel[0] = 0;
            pixel[1] = 0;
            pixel[2] = 0;
            continue;
        }
        pixel[0] = ((u16::from(pixel[0]) * 255 + alpha / 2) / alpha).min(255) as u8;
        pixel[1] = ((u16::from(pixel[1]) * 255 + alpha / 2) / alpha).min(255) as u8;
        pixel[2] = ((u16::from(pixel[2]) * 255 + alpha / 2) / alpha).min(255) as u8;
    }
    pixels
}
