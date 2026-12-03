//! Shared image-manipulation utilities for the `zoom` tool.
//!
//! All three platform crates depend on cursor-overlay, so this is the natural
//! home for a pure-Rust crop + JPEG-encode helper.
//!
//! `zoom` ツールで共用する画像処理。
//!
//! 三つのプラットフォームのクレートはいずれも cursor-overlay に依存する
//! ため、Rust だけで画像を切り抜いて JPEG に変換する共通処理をここに置く。

// 【補足】このファイルの役割:
// - AI エージェントの `zoom` ツール（画面の一部を拡大して詳しく見る機能）用に、ウィンドウの
//   スクリーンショット PNG から指定範囲を切り抜き、LLM に渡しやすい小さめの JPEG に変換する。
// - 呼び出し元の例: crates/platform-macos/src/tools/zoom.rs（max_width=500 で呼ぶ）。
// - 拡大画像上でエージェントが指定したクリック座標などは、各プラットフォームの
//   zoom_to_window()（platform-macos/src/tools/mod.rs、platform-linux/src/tools/impl_.rs）で
//   ここで返す origin / scale_inv を使ってウィンドウ座標に戻される。
// - 名前は cursor-overlay だが、カーソル描画とは独立した汎用の画像ユーティリティ。
use image::{imageops::FilterType, DynamicImage, GenericImageView};

/// Result of a crop-and-encode operation; carries coordinate metadata so callers
/// can translate zoom-image pixel coordinates back to full-window pixel coordinates.
///
/// 切り抜きとエンコードの結果。呼び出し元が拡大画像上のピクセル座標を
/// ウィンドウ全体のピクセル座標に戻せるよう、座標のメタデータも含める。
pub struct CropResult {
    pub jpeg_bytes: Vec<u8>,
    /// Output image width in pixels.
    ///
    /// 出力画像の幅（ピクセル）。
    pub out_w: u32,
    /// Output image height in pixels.
    ///
    /// 出力画像の高さ（ピクセル）。
    pub out_h: u32,
    /// X of the padded crop origin in full-window pixel space.
    ///
    /// 余白を含む切り抜きの原点を、ウィンドウ全体のピクセル座標で表した X 値。
    pub origin_x: f64,
    /// Y of the padded crop origin in full-window pixel space.
    ///
    /// 余白を含む切り抜きの原点を、ウィンドウ全体のピクセル座標で表した Y 値。
    pub origin_y: f64,
    /// Inverse of the resize scale: `cw / out_w`.
    /// Multiply a zoom-image X coordinate by this to get the full-window offset from origin.
    /// Equal to 1.0 when no downscale was applied.
    ///
    /// リサイズ倍率の逆数 `cw / out_w`。拡大画像の X 座標に
    /// 掛けると、ウィンドウ全体の座標系での原点から
    /// の移動量が得られる。縮小していなければ 1.0。
    pub scale_inv: f64,
}

impl CropResult {
    /// Convert a zoom-image coordinate `(px, py)` back to full-window pixel coordinates.
    ///
    /// 拡大画像の座標 `(px, py)` を、ウィンドウ全体のピクセル座標に戻す。
    pub fn zoom_to_window(&self, px: f64, py: f64) -> (f64, f64) {
        (
            self.origin_x + px * self.scale_inv,
            self.origin_y + py * self.scale_inv,
        )
    }
}

/// Decode a PNG, crop to the given region with 20% padding on all sides,
/// optionally scale down to `max_width`, and re-encode as JPEG.
///
/// PNG をデコードし、各辺に 20% の余白を足して指定領域を切り抜く。
/// 必要なら `max_width` まで縮小し、JPEG にエンコードし直す。
pub fn crop_png_to_jpeg(
    png_bytes: &[u8],
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    max_width: u32,
) -> anyhow::Result<CropResult> {
    let img = image::load_from_memory_with_format(png_bytes, image::ImageFormat::Png)?;
    let (img_w, img_h) = img.dimensions();

    // Region dimensions (at least 1px to avoid divide-by-zero).
    // 領域の寸法。ゼロ除算を防ぐため、最小値は 1 px。
    let rw = (x2 - x1).max(1.0);
    let rh = (y2 - y1).max(1.0);

    // 20% outward padding on each side.
    // 各辺の外側に 20% ずつ余白を付ける。
    let pad_x = rw * 0.20;
    let pad_y = rh * 0.20;

    // 【補足】余白込みの範囲を画像の内側に収める（負の座標は 0 に、はみ出しは画像サイズに切り詰め）。
    // 例: 1000x800 の画像で (100,100)-(200,150) を指定 → 余白 20x10 を足し (80,90)-(220,160) を切り抜く。
    let cx1 = ((x1 - pad_x).max(0.0) as u32).min(img_w);
    let cy1 = ((y1 - pad_y).max(0.0) as u32).min(img_h);
    let cx2 = ((x2 + pad_x).min(img_w as f64) as u32).min(img_w);
    let cy2 = ((y2 + pad_y).min(img_h as f64) as u32).min(img_h);

    // 【補足】saturating_sub は負にならない引き算（u32 のアンダーフローを防ぐ）。幅・高さは最低 1px。
    let cw = cx2.saturating_sub(cx1).max(1);
    let ch = cy2.saturating_sub(cy1).max(1);

    let cropped = img.crop_imm(cx1, cy1, cw, ch);

    // Scale down if the crop is wider than max_width.
    // 切り抜いた領域が max_width より広ければ縮小する。
    let out: DynamicImage = if cw > max_width {
        let scale = max_width as f64 / cw as f64;
        let new_h = ((ch as f64) * scale).round().max(1.0) as u32;
        cropped.resize_exact(max_width, new_h, FilterType::Lanczos3)
    } else {
        cropped
    };

    let (out_w, out_h) = out.dimensions();
    let scale_inv = cw as f64 / out_w as f64; // 1.0 if no resize
                                              // リサイズしない場合は 1.0。

    // Encode as JPEG.
    // JPEG にエンコードする。
    let mut buf = Vec::new();
    out.write_to(
        &mut std::io::Cursor::new(&mut buf),
        image::ImageFormat::Jpeg,
    )?;

    Ok(CropResult {
        jpeg_bytes: buf,
        out_w,
        out_h,
        origin_x: cx1 as f64,
        origin_y: cy1 as f64,
        scale_inv,
    })
}
