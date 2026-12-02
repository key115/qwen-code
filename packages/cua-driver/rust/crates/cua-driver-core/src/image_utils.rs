//! Cross-platform PNG / JPEG / crosshair / resize helpers.
//!
//! These functions are pure consumers of the [`image`] crate with no
//! platform-specific dependencies, so they were perfect candidates for
//! deduplication. Until 2026-05 they lived as near-identical copies in
//! `platform-{macos,windows,linux}/src/capture.rs` — see
//! [`CUA_DRIVER_RS_DEDUP_AUDIT.md`] for the full audit trail.
//!
//! Each platform's `capture.rs` still owns its own
//! `screenshot_window_bytes` / `screenshot_display_bytes` (CGImage on
//! macOS, BitBlt+PrintWindow on Windows, XGetImage / ImageMagick
//! `import` on Linux). Everything downstream of "I have RGBA pixels" —
//! PNG encoding, JPEG encoding, downscaling to a max long edge, drawing
//! a crosshair, reading width/height from an IHDR — is here.
//!
//! No public API removed: the platform `capture.rs` modules re-export
//! the same function names so existing callers keep compiling.
//!
//! PNG、JPEG、照準マーク、リサイズ用のプラットフォーム共通処理。
//!
//! いずれも [`image`] クレートを利用するだけで OS 固有の依存関係が
//! ないため、重複を整理して共通化できた。2026 年 5 月まで
//! は `platform-{macos,windows,linux}/src/capture.rs` に
//! ほぼ同じ実装が存在した。調査の全記録は
//! [`CUA_DRIVER_RS_DEDUP_AUDIT.md`] を参照。
//!
//! スクリーンショット取得用の `screenshot_window_bytes` と
//! `screenshot_display_bytes` は引き続き各プラットフォームの `capture.rs` が
//! 担当する（macOS は CGImage、Windows は BitBlt+PrintWindow、
//! Linux は XGetImage または ImageMagick の `import`）。RGBA の
//! 取得後に行う PNG／JPEG のエンコード、長辺の上限による縮小、
//! 照準マークの描画、IHDR からの寸法取得はここにまとめる。
//!
//! 公開 API はすべて維持する。各プラットフォームの `capture.rs` が同じ名前の
//! 関数を再エクスポートするため、既存の呼び出し元もそのままコンパイルできる。

use anyhow::{anyhow, bail, Result};
use image::{ColorType, DynamicImage, ImageBuffer, ImageDecoder, ImageFormat};

// ── PNG → JPEG ────────────────────────────────────────────────────────────

/// Convert raw PNG bytes to JPEG at the given quality (1-95).
///
/// Strips alpha (RGBA → RGB) since JPEG doesn't carry alpha. Quality is
/// clamped to the encoder's accepted range by the underlying `image`
/// crate.
///
/// PNG の生バイト列を、指定の品質（1～95）の JPEG に変換する。
///
/// JPEG にはアルファチャンネルがないため、
/// RGBA から RGB に変換する。品質は `image`
/// クレートがエンコーダーの許容範囲に収める。
pub fn png_bytes_to_jpeg(png_bytes: &[u8], quality: u8) -> Result<Vec<u8>> {
    let cursor = std::io::Cursor::new(png_bytes);
    let decoder = image::codecs::png::PngDecoder::new(cursor)?;
    let (w, h) = decoder.dimensions();
    let color = decoder.color_type();
    let mut buf = vec![0u8; decoder.total_bytes() as usize];
    decoder.read_image(&mut buf)?;

    // RGBA → RGB if needed (drop the alpha channel — JPEG can't store it).
    // 必要なら RGBA を RGB に変換する。JPEG に格納できないアルファチャンネルは取り除く。
    let rgb_buf: Vec<u8> = if color == ColorType::Rgba8 {
        buf.chunks_exact(4)
            .flat_map(|px| [px[0], px[1], px[2]])
            .collect()
    } else {
        buf
    };

    let mut jpeg_bytes = Vec::new();
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_bytes, quality);
    enc.encode(&rgb_buf, w, h, ColorType::Rgb8.into())?;
    Ok(jpeg_bytes)
}

// ── Downscale ─────────────────────────────────────────────────────────────
// ── 縮小 ──

/// Downscale `png_bytes` so neither dimension exceeds `max_dim`.
///
/// `max_dim == 0` is treated as "no cap"; the original bytes are
/// returned unchanged. Aspect ratio is preserved. The resampler is
/// Lanczos3 — same choice the platform crates made before extraction.
///
/// 幅も高さも `max_dim` 以下に収まるように `png_bytes` を縮小する。
///
/// `max_dim == 0` は上限なしとして、元のバイト列を
/// そのまま返す。縮小する場合も縦横比を保つ。共通化する前の
/// 各 OS 実装と同じ Lanczos3 を使って再サンプリングする。
pub fn resize_png_if_needed(png_bytes: &[u8], max_dim: u32) -> Result<Vec<u8>> {
    if max_dim == 0 {
        return Ok(png_bytes.to_vec());
    }
    let (w, h) = png_dimensions(png_bytes)?;
    if w <= max_dim && h <= max_dim {
        return Ok(png_bytes.to_vec());
    }
    let scale = (max_dim as f64) / (w.max(h) as f64);
    let new_w = (w as f64 * scale).round() as u32;
    let new_h = (h as f64 * scale).round() as u32;

    let cursor = std::io::Cursor::new(png_bytes);
    let decoder = image::codecs::png::PngDecoder::new(cursor)?;
    let color = decoder.color_type();
    let mut buf = vec![0u8; decoder.total_bytes() as usize];
    decoder.read_image(&mut buf)?;

    let img = match color {
        ColorType::Rgba8 => DynamicImage::ImageRgba8(
            ImageBuffer::from_raw(w, h, buf).ok_or_else(|| anyhow!("invalid RGBA buffer"))?,
        ),
        ColorType::Rgb8 => DynamicImage::ImageRgb8(
            ImageBuffer::from_raw(w, h, buf).ok_or_else(|| anyhow!("invalid RGB buffer"))?,
        ),
        _ => bail!("unsupported color type for resize: {color:?}"),
    };

    let resized = img.resize(new_w, new_h, image::imageops::FilterType::Lanczos3);
    let mut out = Vec::new();
    resized.write_to(&mut std::io::Cursor::new(&mut out), ImageFormat::Png)?;
    Ok(out)
}

// ── Crosshair ─────────────────────────────────────────────────────────────
// ── 照準マーク ──

/// Draw a red crosshair at pixel (cx, cy) on a PNG and write it to `path`.
/// Used by `click`'s `debug_image_out` param to verify coordinate spaces.
/// The crosshair uses top-left-origin coords matching the click tool's
/// convention.
///
/// Tilde-expands `~` in `path` to `$HOME` (or `%USERPROFILE%` via the same
/// env-var name on Windows).
///
/// PNG のピクセル (cx, cy) に赤い照準マークを描き、
/// `path` に書き込む。`click` の `debug_image_out`
/// パラメーターが座標系の確認に使う。照準の
/// 座標はクリックツールと同じ左上原点である。
///
/// `path` の `~` を `$HOME` にチルダ展開する。
/// Windows では同様に `%USERPROFILE%` の環境変数を使う。
pub fn write_crosshair_png(png_bytes: &[u8], cx: f64, cy: f64, path: &str) -> Result<()> {
    let mut img = decode_png_to_rgba8(png_bytes)?;
    draw_crosshair(&mut img, cx, cy);

    let path = if let Some(rest) = path.strip_prefix('~') {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .map_err(|_| {
                anyhow::anyhow!(
                    "Cannot expand `~` in path {path:?}: neither HOME nor USERPROFILE is set"
                )
            })?;
        if home.is_empty() {
            anyhow::bail!("Cannot expand `~` in path {path:?}: HOME/USERPROFILE is empty");
        }
        format!("{home}{rest}")
    } else {
        path.to_owned()
    };
    img.save_with_format(&path, ImageFormat::Png)?;
    Ok(())
}

/// Draw a red crosshair at pixel (cx, cy) and return the modified PNG bytes.
/// Used by the recording subsystem's click-marker callback to produce
/// `click.png` without a temp file.
///
/// ピクセル (cx, cy) に赤い照準マークを描き、変更後の PNG バイト列を
/// 返す。録画処理のクリックマーカー用コールバックが、
/// 一時ファイルを作らず `click.png` を生成するために使う。
pub fn crosshair_png_bytes(png_bytes: &[u8], cx: f64, cy: f64) -> Result<Vec<u8>> {
    let mut img = decode_png_to_rgba8(png_bytes)?;
    draw_crosshair(&mut img, cx, cy);

    let mut out = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut out), ImageFormat::Png)?;
    Ok(out)
}

/// Internal: decode PNG to a mutable RGBA8 image buffer.
///
/// 内部用。PNG を書き換え可能な RGBA8 の画像バッファーにデコードする。
fn decode_png_to_rgba8(png_bytes: &[u8]) -> Result<ImageBuffer<image::Rgba<u8>, Vec<u8>>> {
    let cursor = std::io::Cursor::new(png_bytes);
    let decoder = image::codecs::png::PngDecoder::new(cursor)?;
    let (w, h) = decoder.dimensions();
    let color = decoder.color_type();
    let mut buf = vec![0u8; decoder.total_bytes() as usize];
    decoder.read_image(&mut buf)?;

    let img: DynamicImage = match color {
        ColorType::Rgba8 => DynamicImage::ImageRgba8(
            ImageBuffer::from_raw(w, h, buf).ok_or_else(|| anyhow!("invalid RGBA buffer"))?,
        ),
        ColorType::Rgb8 => DynamicImage::ImageRgb8(
            ImageBuffer::from_raw(w, h, buf).ok_or_else(|| anyhow!("invalid RGB buffer"))?,
        ),
        _ => bail!("unsupported color type for crosshair: {color:?}"),
    };
    Ok(img.to_rgba8())
}

/// Internal: draw the red ring + horizontal + vertical arms in place.
///
/// 内部用。赤い円と水平・垂直の線をバッファー上で直接描く。
fn draw_crosshair(img: &mut ImageBuffer<image::Rgba<u8>, Vec<u8>>, cx: f64, cy: f64) {
    let w = img.width();
    let h = img.height();

    let ring_r = (w as f64 / 80.0).max(6.0) as i32;
    let arm_len = (w as f64 / 40.0).max(12.0) as i32;
    let line_w = ((w as f64 / 400.0).max(1.5)) as i32;
    let red = image::Rgba([255u8, 26, 26, 242]);
    let cx = cx as i32;
    let cy = cy as i32;

    // Horizontal + vertical arms.
    // 照準の横線と縦線。
    for lw in 0..=line_w {
        let off = lw - line_w / 2;
        for dx in -arm_len..=arm_len {
            if let Some(p) = img.get_pixel_mut_checked(
                (cx + dx).clamp(0, w as i32 - 1) as u32,
                (cy + off).clamp(0, h as i32 - 1) as u32,
            ) {
                *p = red;
            }
        }
        for dy in -arm_len..=arm_len {
            if let Some(p) = img.get_pixel_mut_checked(
                (cx + off).clamp(0, w as i32 - 1) as u32,
                (cy + dy).clamp(0, h as i32 - 1) as u32,
            ) {
                *p = red;
            }
        }
    }

    // Stroked ring.
    // 円の輪郭線。
    let steps = (ring_r * 12).max(48) as usize;
    for i in 0..steps {
        let theta = 2.0 * std::f64::consts::PI * i as f64 / steps as f64;
        let rx = (cx as f64 + ring_r as f64 * theta.cos()) as i32;
        let ry = (cy as f64 + ring_r as f64 * theta.sin()) as i32;
        for lw in 0..=line_w {
            let off = lw - line_w / 2;
            for dx in 0..=1 {
                let fx = (rx + off + dx).clamp(0, w as i32 - 1) as u32;
                let fy = (ry + off).clamp(0, h as i32 - 1) as u32;
                *img.get_pixel_mut(fx, fy) = red;
            }
        }
    }
}

// ── PNG dimensions ────────────────────────────────────────────────────────
// ── PNG の寸法 ──

/// Parse width and height from a PNG file's IHDR chunk.
///
/// Pure byte-slice parsing — does not depend on the `image` crate's
/// decoder. Used by `resize_png_if_needed`'s fast-path size check.
///
/// PNG ファイルの IHDR チャンクから幅と高さを読み取る。
///
/// バイトスライスを直接解析し、`image` クレートのデコーダーには依存しない。
/// `resize_png_if_needed` で寸法だけをすばやく確認する際に使う。
pub fn png_dimensions(data: &[u8]) -> Result<(u32, u32)> {
    // PNG signature: 8 bytes.
    // Then IHDR chunk: 4-byte length, 4-byte "IHDR", 4-byte width, 4-byte height.
    // PNG のシグネチャは 8 バイト。続く IHDR チャンクは 4 バイトの
    // 長さ、4 バイトの「IHDR」、4 バイトの幅、4 バイトの高さが並ぶ。
    if data.len() < 24 {
        bail!("PNG data too small");
    }
    const PNG_SIG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
    if data[..8] != PNG_SIG {
        bail!("not a PNG: signature mismatch");
    }
    if &data[12..16] != b"IHDR" {
        bail!("not a PNG: missing IHDR chunk");
    }
    let w = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
    let h = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
    Ok((w, h))
}

// ── Raw RGBA → PNG (used by Windows + Linux capture paths) ────────────────
// ── 生の RGBA から PNG への変換（Windows／Linux のキャプチャ経路で使用） ──

/// Encode raw RGBA bytes (top-down, row-major) as a PNG.
///
/// Uses the `image` crate's encoder rather than the hand-rolled
/// uncompressed-PNG path that Windows + Linux previously carried — that
/// path was a workspace-local optimization that traded ~5x larger output
/// for less code, but the `image` crate's encoder is fast enough (it
/// already ships in every consumer of `image`, no new code paths) and
/// the smaller output saves more bytes downstream than the encode cost.
///
/// Caller guarantees `rgba.len() == w * h * 4`.
///
/// 上から下へ行優先で並んだ RGBA バイト列を PNG にエンコードする。
///
/// Windows／Linux が以前持っていた自作の無圧縮 PNG 処理ではなく、
/// `image` クレートのエンコーダーを使う。従来の実装はコード量を
/// 減らす代わりに出力が約 5 倍になるワークスペース内の最適化だった。
/// `image` のエンコーダーは十分に速く、すでに `image` を使うすべての
/// 利用先に同梱されるため、新たな処理経路は増えない。後続処理で
/// 節約できるデータ量のメリットがエンコードのコストを上回る。
///
/// `rgba.len() == w * h * 4` が成り立つことは呼び出し元が保証する。
pub fn encode_rgba_to_png(rgba: &[u8], w: u32, h: u32) -> Result<Vec<u8>> {
    if rgba.len() as u64 != (w as u64) * (h as u64) * 4 {
        bail!(
            "encode_rgba_to_png: buffer size {} != w({w}) * h({h}) * 4",
            rgba.len()
        );
    }
    let buf: ImageBuffer<image::Rgba<u8>, Vec<u8>> = ImageBuffer::from_raw(w, h, rgba.to_vec())
        .ok_or_else(|| anyhow!("invalid RGBA buffer for w={w} h={h}"))?;
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(buf)
        .write_to(&mut std::io::Cursor::new(&mut out), ImageFormat::Png)?;
    Ok(out)
}

/// Encode raw BGRA bytes (top-down, row-major) as a PNG.
///
/// Windows GDI gives us BGRA; we swap channels in-place then defer to
/// [`encode_rgba_to_png`]. Caller guarantees the buffer's size invariant.
///
/// 上から下へ行優先で並んだ BGRA バイト列を PNG にエンコードする。
///
/// Windows GDI の出力は BGRA なので、バッファー内でチャンネルを入れ替えた後に
/// [`encode_rgba_to_png`] を呼ぶ。バッファーの寸法に関する制約は呼び出し元が保証する。
pub fn encode_bgra_to_png(bgra: &[u8], w: u32, h: u32) -> Result<Vec<u8>> {
    let mut rgba = bgra.to_vec();
    for px in rgba.chunks_exact_mut(4) {
        px.swap(0, 2); // B ↔ R
    }
    encode_rgba_to_png(&rgba, w, h)
}

// ── Tests ─────────────────────────────────────────────────────────────────
// ── テスト ──

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_dimensions_round_trip() {
        // Build a tiny 3x2 RGBA image then read its dimensions back.
        // 3x2 の小さな RGBA 画像を作り、寸法を読み戻す。
        let rgba = vec![0xFFu8; 3 * 2 * 4];
        let png = encode_rgba_to_png(&rgba, 3, 2).expect("encode");
        let (w, h) = png_dimensions(&png).expect("dimensions");
        assert_eq!((w, h), (3, 2));
    }

    #[test]
    fn png_dimensions_rejects_non_png() {
        assert!(png_dimensions(&[0; 100]).is_err());
        assert!(png_dimensions(b"not a PNG file at all").is_err());
        assert!(png_dimensions(&[]).is_err());
    }

    #[test]
    fn resize_no_op_when_within_bound() {
        let rgba = vec![0u8; 10 * 10 * 4];
        let png = encode_rgba_to_png(&rgba, 10, 10).unwrap();
        let resized = resize_png_if_needed(&png, 100).unwrap();
        // Returned bytes should match the input exactly (no re-encode).
        // 再エンコードせずに返したバイト列は入力と完全に一致する。
        assert_eq!(resized, png);
    }

    #[test]
    fn resize_no_op_when_max_dim_zero() {
        let rgba = vec![0u8; 100 * 100 * 4];
        let png = encode_rgba_to_png(&rgba, 100, 100).unwrap();
        let resized = resize_png_if_needed(&png, 0).unwrap();
        assert_eq!(resized, png);
    }

    #[test]
    fn resize_downscales_to_long_edge() {
        // 200x100 → max_dim=50 → 50x25 (long edge dictates).
        // 長辺を基準に縮小するため、200x100 の画像で max_dim=50 なら結果は 50x25。
        let rgba = vec![0u8; 200 * 100 * 4];
        let png = encode_rgba_to_png(&rgba, 200, 100).unwrap();
        let resized = resize_png_if_needed(&png, 50).unwrap();
        let (w, h) = png_dimensions(&resized).unwrap();
        assert_eq!(w, 50);
        assert_eq!(h, 25);
    }

    #[test]
    fn png_to_jpeg_strips_alpha() {
        let rgba = vec![0x80u8; 4 * 4 * 4];
        let png = encode_rgba_to_png(&rgba, 4, 4).unwrap();
        let jpeg = png_bytes_to_jpeg(&png, 80).unwrap();
        // JPEG file signature: FF D8 FF.
        // JPEG ファイルのシグネチャは FF D8 FF。
        assert_eq!(&jpeg[..3], &[0xFF, 0xD8, 0xFF]);
    }

    #[test]
    fn crosshair_returns_valid_png() {
        let rgba = vec![0u8; 40 * 40 * 4];
        let png = encode_rgba_to_png(&rgba, 40, 40).unwrap();
        let marked = crosshair_png_bytes(&png, 20.0, 20.0).unwrap();
        let (w, h) = png_dimensions(&marked).unwrap();
        assert_eq!((w, h), (40, 40));
    }

    #[test]
    fn bgra_to_png_swaps_channels() {
        // 1x1 BGRA pixel: B=10, G=20, R=30, A=40.
        // BGRA の 1x1 ピクセル。B=10, G=20, R=30, A=40。
        let bgra = vec![10u8, 20, 30, 40];
        let png = encode_bgra_to_png(&bgra, 1, 1).unwrap();
        // Decode and check the RGBA bytes have R↔B swapped.
        // デコードした RGBA バイト列で R と B が入れ替わったことを確認する。
        let decoder = image::codecs::png::PngDecoder::new(std::io::Cursor::new(&png)).unwrap();
        let mut decoded = vec![0u8; decoder.total_bytes() as usize];
        decoder.read_image(&mut decoded).unwrap();
        assert_eq!(decoded, vec![30u8, 20, 10, 40]); // RGBA: R=30, G=20, B=10, A=40
    }
}
