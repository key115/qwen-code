//! Window screenshot on Linux.
//!
//! Strategy (in order of preference) for per-window X11 capture:
//! 1. Persistent MIT-SHM (`shm_get_image`) via x11rb — warm path, no subprocess
//! 2. Persistent plain `XGetImage` via x11rb — still in-process
//! 3. `import -window <xid> png:-` (ImageMagick compatibility fallback)
//!
//! Main-display capture uses ImageMagick then root `XGetImage`.
//!
//! x11rb MIT-SHM API (pinned 0.13.2):
//! - https://docs.rs/x11rb/0.13.2/x11rb/protocol/shm/trait.ConnectionExt.html
//! - https://docs.rs/x11rb/0.13.2/x11rb/protocol/shm/struct.GetImageReply.html
//! - https://docs.rs/x11rb/0.13.2/x11rb/protocol/shm/struct.CreateSegmentReply.html
//!
//! Request order: `shm_query_version().reply()` before any other SHM call;
//! `generate_id`; `shm_create_segment(seg, size, false).reply()` → `OwnedFd`;
//! map FD; `shm_get_image(..., seg, 0).reply()` writes into mapped memory;
//! `shm_detach(seg)` on replacement/drop.
//!
//! Linux でウィンドウのスクリーンショットを取得する。
//!
//! X11 ウィンドウごとのキャプチャーは、次の優先順で試す。
//! 1. x11rb の MIT-SHM（`shm_get_image`）。接続済みならサブプロセスを起動せずに使える。
//! 2. x11rb で永続接続上の通常の `XGetImage` を使う。これもプロセス内で完結する。
//! 3. `import -window <xid> png:-`（ImageMagick を使う互換経路）。
//!
//! メインディスプレイは ImageMagick を試し、次にルートウィンドウの `XGetImage` を使う。
//!
//! x11rb の MIT-SHM API（0.13.2 に固定）
//!
//! 要求の順序。ほかの SHM 呼び出しに先立って `shm_query_version().reply()` を
//! 実行し、`generate_id`、`shm_create_segment(seg, size, false).reply()` の順に
//! 呼んで `OwnedFd` を得る。FD をマップし、`shm_get_image(..., seg, 0).reply()` で
//! マップ領域へ書き込む。置換時または破棄時に `shm_detach(seg)` を呼ぶ。

// 【補足】このファイルの役割:
// AI エージェントが「画面を見る」ためのスクリーンショット取得を Linux（X11）で行う。
// - 主な呼び出し元: platform-linux/src/tools/impl_.rs の GetWindowStateTool（ウィンドウ単位、
//   screenshot_window_bytes）と GetDesktopStateTool（画面全体、screenshot_display_bytes）、
//   platform-linux/src/recording_hooks.rs（操作録画時のフレーム取得）。
// - 取得した画像は PNG バイト列で返し、LLM に送る前に resize_png_if_needed で縮小される。
// 【補足】用語:
// - X11: Linux の伝統的なウィンドウシステム。アプリ（クライアント）と X サーバーがソケットで通信する。
//   DISPLAY 環境変数（例 ":0"）で接続先サーバーを選ぶ。XID はウィンドウの識別番号。
// - MIT-SHM: X サーバーとクライアントが共有メモリ（Shared Memory）で画像を受け渡す拡張。
//   ソケット経由でピクセルを転送する通常の XGetImage より高速。
// - ZPixmap: ピクセルを行ごとに詰めて並べた画像形式。1 行の長さ（stride）には行末パディングが入る。
// - Visual: ピクセル値をどう色に解釈するかの定義（RGB マスクや TrueColor/DirectColor などのクラス）。
// 【補足】接続（セッション）はグローバルな Mutex 付き静的変数にキャッシュし、毎回の接続コストを避けている。

use anyhow::{anyhow, bail, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use x11rb::connection::Connection as _;
use x11rb::protocol::xproto::{Format, ImageOrder, Setup, VisualClass, Visualtype};

/// Max edge length accepted for a single SHM/XGetImage capture (px).
///
/// 1回の SHM／XGetImage キャプチャーで受け付ける辺の長さの上限（ピクセル）。
const MAX_CAPTURE_DIM: u32 = 16_384;
/// Max SHM segment size (1 GiB).
///
/// SHM セグメントの最大サイズ（1 GiB）。
const MAX_CAPTURE_BYTES: usize = 1 << 30;
/// After MIT-SHM init/extension failure, same-DISPLAY may be probed again only
/// after this backoff. Request/capture failures never use this path.
///
/// MIT-SHM の初期化または拡張機能の検査に失敗したら、この待機時間が経過するまで
/// 同じ DISPLAY を調べ直さない。要求やキャプチャー自体の失敗には適用しない。
const XSHM_INIT_RETRY_BACKOFF: Duration = Duration::from_secs(30);
// 【補足】ImageMagick の import コマンドの実行時間上限。超えたら強制終了する（capture_import_target 参照）。
const IMPORT_TIMEOUT: Duration = Duration::from_secs(5);

/// Capture a window by X11 XID. Returns raw PNG bytes.
///
/// X11 の XID を指定してウィンドウをキャプチャーし、PNG の生バイト列を返す。
pub fn screenshot_window_bytes(xid: u64) -> Result<Vec<u8>> {
    capture_window_with_backends(
        xid,
        capture_via_xshm,
        capture_via_persistent_xgetimage,
        capture_via_import,
    )
}

/// Capture a window by X11 XID. Returns (base64_png, width, height).
///
/// X11 の XID を指定してウィンドウをキャプチャーし、(base64_png, width, height) を返す。
pub fn screenshot_window(xid: u64) -> Result<(String, u32, u32)> {
    let bytes = screenshot_window_bytes(xid)?;
    let (w, h) = cua_driver_core::image_utils::png_dimensions(&bytes)?;
    Ok((BASE64.encode(&bytes), w, h))
}

/// Ordered window-capture backend cascade.
///
/// Non-empty XShm success returns immediately; otherwise try non-empty
/// XGetImage; otherwise ImageMagick. If all fail or return empty, the final
/// error preserves all three contexts. Closures are `FnOnce` only (no
/// `Send`/`Sync` bounds) so unit tests can drive them with `Rc`/`Cell`.
///
/// 優先順位に従いウィンドウキャプチャーのバックエンドを順に試す。
///
/// XShm が空でない結果を返せば即座に返す。それ以外は XGetImage を試し、
/// 空でない結果が得られなければ ImageMagick を試す。すべてが失敗または空なら、
/// 最終エラーに3つとも失敗の経緯を残す。クロージャーの制約は `FnOnce` だけ
/// で `Send` や `Sync` を要求しないため、単体テストで `Rc` や `Cell` を使える。
fn capture_window_with_backends(
    xid: u64,
    xshm: impl FnOnce(u64) -> Result<Vec<u8>>,
    xgetimage: impl FnOnce(u64) -> Result<Vec<u8>>,
    imagemagick: impl FnOnce(u64) -> Result<Vec<u8>>,
) -> Result<Vec<u8>> {
    let xshm_err = match xshm(xid) {
        Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
        Ok(_) => "XShm returned empty image".to_string(),
        Err(e) => format!("{e:#}"),
    };

    let xgetimage_err = match xgetimage(xid) {
        Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
        Ok(_) => "XGetImage returned empty image".to_string(),
        Err(e) => format!("{e:#}"),
    };

    let imagemagick_err = match imagemagick(xid) {
        Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
        Ok(_) => "ImageMagick returned empty image".to_string(),
        Err(e) => format!("{e:#}"),
    };

    Err(anyhow!(
        "all Linux window capture backends failed\n- XShm: {xshm_err}\n- XGetImage: {xgetimage_err}\n- ImageMagick: {imagemagick_err}"
    ))
}

// 【補足】最後の手段: ImageMagick の import コマンドでウィンドウを PNG 化する。
fn capture_via_import(xid: u64) -> Result<Vec<u8>> {
    capture_import_target(&xid.to_string())
}

// 【補足】`import -window <target> png:-` を子プロセスとして起動し、標準出力の PNG を受け取る。
// target はウィンドウ ID か "root"（画面全体）。
// 1. stdout/stderr をパイプにして起動
// 2. std::thread::scope で読み取りスレッドを 2 本立て、両パイプを並行して読み切る
//    （親が wait だけしていると、パイプのバッファが満杯になった子が書き込みで止まりデッドロックする）
// 3. 10ms 間隔で終了を確認し、IMPORT_TIMEOUT を超えたら kill して回収（ゾンビ化防止）
// 4. 終了コードが失敗なら stderr の先頭 512 文字をエラーに含め、空出力もエラーにする
// 【補足】std::thread::scope は、スコープ内で作ったスレッドがスコープ終了までに必ず join されることを
// 保証する仕組み。そのため外側の変数（child など）をスレッドから安全に借用できる。
fn capture_import_target(target: &str) -> Result<Vec<u8>> {
    let mut child = Command::new("import")
        .args(["-window", target, "png:-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| anyhow!("failed to launch ImageMagick import: {e}"))?;
    let stdout = child.stdout.take().expect("piped import stdout");
    let stderr = child.stderr.take().expect("piped import stderr");
    let (status, stdout, stderr) = std::thread::scope(|scope| -> Result<_> {
        fn read(mut pipe: impl Read) -> std::io::Result<Vec<u8>> {
            let mut bytes = Vec::new();
            pipe.read_to_end(&mut bytes).map(|_| bytes)
        }
        // Drain both pipes while waiting: a PNG can exceed the pipe capacity.
        // PNG はパイプの容量を超えうるので、待機中に両方のパイプを読み出す。
        let stdout = scope.spawn(move || read(stdout));
        let stderr = scope.spawn(move || read(stderr));
        let deadline = Instant::now() + IMPORT_TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                result => {
                    // A destroyed XID can leave import holding an X server grab.
                    // Kill and reap it before returning so other clients recover.
                    // 破棄済みの XID を指定すると、import が X サーバーのグラブを保持し続けることがある。
                    // ほかのクライアントが処理を再開できるよう、戻る前にプロセスを終了させて回収する。
                    let _ = child.kill();
                    let _ = child.wait();
                    break match result {
                        Err(error) => {
                            Err(anyhow!("failed to wait for ImageMagick import: {error}"))
                        }
                        _ => Err(anyhow!(
                            "ImageMagick import timed out after {IMPORT_TIMEOUT:?}"
                        )),
                    };
                }
            }
        };
        let stdout = stdout
            .join()
            .map_err(|_| anyhow!("import stdout reader panicked"))??;
        let stderr = stderr
            .join()
            .map_err(|_| anyhow!("import stderr reader panicked"))??;
        Ok((status?, stdout, stderr))
    })?;
    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr);
        let detail = stderr.trim().chars().take(512).collect::<String>();
        bail!("ImageMagick import exited {status}: {detail}");
    }
    if stdout.is_empty() {
        bail!("ImageMagick import returned empty stdout");
    }
    Ok(stdout)
}

// ── shared pixel conversion ───────────────────────────────────────────────
// ── 共通のピクセル変換 ───────────────────────────────────────────────

// 【補足】X サーバー接続時に受け取る Setup 情報のうち、ピクセル解釈に必要な部分を保持する。
// - image_byte_order: ピクセル内のバイト順（リトルエンディアン/ビッグエンディアン）
// - formats: 色深度（depth）ごとの 1 ピクセルのビット数と行パディング
// - visuals: 全画面・全深度の Visual 一覧（RGB マスクやクラス）
#[derive(Clone)]
struct PixelCatalog {
    image_byte_order: ImageOrder,
    formats: Vec<Format>,
    visuals: Vec<Visualtype>,
}

// 【補足】ZPixmap 画像バッファのメモリ配置。stride は 1 行のバイト数（パディング込み）、len は全体のバイト数。
#[derive(Clone, Copy)]
struct PackedLayout {
    byte_order: ImageOrder,
    bytes_per_pixel: usize,
    stride: usize,
    len: usize,
}

// 【補足】1 枚の画像をピクセル値 → RGB に変換するための情報一式。
// direct_colors は DirectColor 方式のときだけ Some で、成分値をカラーマップで引いた実際の RGB 表。
#[derive(Clone)]
struct PixelDecoder {
    layout: PackedLayout,
    red_mask: u32,
    green_mask: u32,
    blue_mask: u32,
    direct_colors: Option<Vec<[u8; 3]>>,
}

impl PixelCatalog {
    fn from_setup(setup: &Setup) -> Self {
        Self {
            image_byte_order: setup.image_byte_order,
            formats: setup.pixmap_formats.clone(),
            visuals: setup
                .roots
                .iter()
                .flat_map(|screen| screen.allowed_depths.iter())
                .flat_map(|depth| depth.visuals.iter().copied())
                .collect(),
        }
    }

    // 【補足】幅 w・高さ h・色深度 depth の画像が何バイトになるかを、サーバーの形式情報から計算する。
    // 例: 幅 3、24bpp、行パディング 32 ビットなら 1 行 72 ビット → 32 の倍数に切り上げて 96 ビット = 12 バイト。
    // 掛け算のオーバーフローは checked_* で検出し、巨大な値で過大なメモリ確保をしないよう上限も確認する。
    fn packed_layout(&self, w: u32, h: u32, depth: u8) -> Result<PackedLayout> {
        checked_capture_dimensions(w, h)?;
        let format = self
            .formats
            .iter()
            .find(|format| format.depth == depth)
            .ok_or_else(|| anyhow!("no X11 pixmap format for depth {depth}"))?;
        if !matches!(format.bits_per_pixel, 16 | 24 | 32) {
            bail!(
                "unsupported X11 bits-per-pixel {} for depth {depth}",
                format.bits_per_pixel
            );
        }
        if !matches!(format.scanline_pad, 8 | 16 | 32) {
            bail!(
                "unsupported X11 scanline pad {} for depth {depth}",
                format.scanline_pad
            );
        }

        let row_bits = u64::from(w)
            .checked_mul(u64::from(format.bits_per_pixel))
            .ok_or_else(|| anyhow!("window geometry {w}x{h} overflows row length"))?;
        let pad = u64::from(format.scanline_pad);
        let stride_bits = row_bits
            .checked_add(pad - 1)
            .map(|bits| (bits / pad) * pad)
            .ok_or_else(|| anyhow!("window geometry {w}x{h} overflows padded row length"))?;
        let stride = usize::try_from(stride_bits / 8)
            .map_err(|_| anyhow!("window geometry {w}x{h} stride does not fit usize"))?;
        let len = stride
            .checked_mul(h as usize)
            .ok_or_else(|| anyhow!("window geometry {w}x{h} overflows byte length"))?;
        if len == 0 || len > MAX_CAPTURE_BYTES {
            bail!("window capture size {len} out of bounds (max {MAX_CAPTURE_BYTES})");
        }
        Ok(PackedLayout {
            byte_order: self.image_byte_order,
            bytes_per_pixel: usize::from(format.bits_per_pixel / 8),
            stride,
            len,
        })
    }

    // 【補足】キャプチャー結果の depth と visual_id から PixelDecoder を組み立てる。
    // TrueColor（ピクセル値の各ビット範囲がそのまま RGB 強度）と DirectColor（ビット範囲がカラーマップの番号）
    // のみ対応し、パレット方式（PseudoColor 等）は拒否する。RGB マスクが連続したビットで重なっていないことも検証する。
    // query_colormap はクロージャー（Java のラムダに相当）として外から渡し、DirectColor のときだけ呼ぶ。
    // こうすることでテストでは X サーバー無しで差し替えられる。
    fn decoder(
        &self,
        w: u32,
        h: u32,
        depth: u8,
        visual_id: u32,
        query_colormap: impl FnOnce(&Visualtype) -> Result<Vec<[u8; 3]>>,
    ) -> Result<PixelDecoder> {
        let layout = self.packed_layout(w, h, depth)?;
        let visual = self
            .visuals
            .iter()
            .find(|visual| visual.visual_id == visual_id)
            .ok_or_else(|| anyhow!("unknown X11 visual 0x{visual_id:x} for depth {depth}"))?;
        if !matches!(
            visual.class,
            VisualClass::TRUE_COLOR | VisualClass::DIRECT_COLOR
        ) {
            bail!(
                "unsupported X11 visual class {:?} for visual 0x{visual_id:x}",
                visual.class
            );
        }
        for (name, mask) in [
            ("red", visual.red_mask),
            ("green", visual.green_mask),
            ("blue", visual.blue_mask),
        ] {
            validate_component_mask(name, mask)?;
        }
        if visual.red_mask & visual.green_mask != 0
            || visual.red_mask & visual.blue_mask != 0
            || visual.green_mask & visual.blue_mask != 0
        {
            bail!("overlapping RGB masks for X11 visual 0x{visual_id:x}");
        }
        let direct_colors = if visual.class == VisualClass::DIRECT_COLOR {
            Some(query_colormap(visual)?)
        } else {
            None
        };
        Ok(PixelDecoder {
            layout,
            red_mask: visual.red_mask,
            green_mask: visual.green_mask,
            blue_mask: visual.blue_mask,
            direct_colors,
        })
    }
}

/// DirectColor masks address separate color ramps, not RGB intensities. Fetch
/// them from the window on every frame: applications can replace the colormap
/// or change its entries without changing the pixels or the visual.
///
/// DirectColor のマスクは RGB の強度そのものではなく、成分別のカラーマップを
/// 参照する。アプリケーションはピクセル値やビジュアルを変えずに
/// カラーマップを交換・更新できるため、フレームごとにウィンドウから取得する。
///
/// 【補足】処理の流れ:
/// 1. 各マスクの幅から必要なエントリ数を求める（例: 8 ビット幅なら 256）
/// 2. ウィンドウの属性から実際のカラーマップを得て、Visual が一致することを確認
/// 3. 番号 i を全成分の位置に配置したピクセル値を作り、QueryColors で 1024 件ずつ RGB を問い合わせる
/// 4. X11 の 16 ビット色値（0〜65535）を 8 ビット（0〜255）に丸めて変換（÷257）
fn query_direct_colors(
    conn: &x11rb::rust_connection::RustConnection,
    window: u32,
    visual: &Visualtype,
) -> Result<Vec<[u8; 3]>> {
    use x11rb::protocol::xproto::ConnectionExt as _;

    let masks = [visual.red_mask, visual.green_mask, visual.blue_mask];
    let entries = masks
        .iter()
        .map(|mask| (mask >> mask.trailing_zeros()) + 1)
        .max()
        .unwrap_or(0);
    if entries == 0 || entries > u32::from(visual.colormap_entries) {
        bail!("DirectColor masks exceed the visual's colormap entries");
    }
    let attributes = conn.get_window_attributes(window)?.reply()?;
    if attributes.visual != visual.visual_id {
        bail!("X11 capture visual differs from window visual");
    }
    let mut colors = Vec::with_capacity(entries as usize);
    // Fit ordinary X11 request limits even for 16-bit component maps.
    // 16 ビットの成分マップでも X11 の通常の要求サイズ制限に収める。
    for start in (0..entries).step_by(1024) {
        let pixels: Vec<_> = (start..entries.min(start + 1024))
            .map(|index| {
                masks.iter().fold(0, |pixel, mask| {
                    pixel | ((index << mask.trailing_zeros()) & mask)
                })
            })
            .collect();
        let reply = conn.query_colors(attributes.colormap, &pixels)?.reply()?;
        if reply.colors.len() != pixels.len() {
            bail!("X11 QueryColors returned an incomplete DirectColor map");
        }
        colors.extend(reply.colors.iter().map(|color| {
            [color.red, color.green, color.blue].map(|value| ((u32::from(value) + 128) / 257) as u8)
        }));
    }
    Ok(colors)
}

// 【補足】寸法が 0 または上限（MAX_CAPTURE_DIM）超えならエラー。
fn checked_capture_dimensions(w: u32, h: u32) -> Result<()> {
    if w == 0 || h == 0 {
        bail!("window geometry is 0x0");
    }
    if w > MAX_CAPTURE_DIM || h > MAX_CAPTURE_DIM {
        bail!("window geometry {w}x{h} exceeds max {MAX_CAPTURE_DIM}px edge");
    }
    Ok(())
}

// 【補足】色成分マスクが「0 でない」かつ「1 のビットが連続している」ことを検証する。
// 末尾の 0 を取り除いた値に 1 を足すと、連続した 1 なら 2 のべき乗（例 0b111 + 1 = 0b1000）になり、
// 元の値との AND が 0 になる性質を使っている。
fn validate_component_mask(name: &str, mask: u32) -> Result<()> {
    if mask == 0 {
        bail!("X11 {name} mask is zero");
    }
    let normalized = mask >> mask.trailing_zeros();
    if normalized & normalized.wrapping_add(1) != 0 {
        bail!("X11 {name} mask 0x{mask:x} is not contiguous");
    }
    Ok(())
}

// 【補足】ピクセル値からマスク部分を取り出し、0〜255 に四捨五入でスケーリングする。
// 例: RGB565 の赤（5 ビット、最大 31）の 31 は 255 に、緑（6 ビット、最大 63）の 63 も 255 になる。
fn component_to_u8(pixel: u32, mask: u32) -> u8 {
    let shifted_mask = mask >> mask.trailing_zeros();
    let value = (pixel & mask) >> mask.trailing_zeros();
    ((u64::from(value) * 255 + u64::from(shifted_mask) / 2) / u64::from(shifted_mask)) as u8
}

// 【補足】X サーバーから受け取った生の ZPixmap バッファを RGBA に変換し、PNG にエンコードする。
// 1. バッファ長がレイアウトの想定と一致するか確認
// 2. 行ごとに stride 分を切り出し（行末パディングは読み飛ばす）、各ピクセルのバイトを
//    バイト順（LSB_FIRST / MSB_FIRST）に従って 32 ビット整数に組み立てる
// 3. 各成分を TrueColor ならマスクからスケーリング、DirectColor ならカラーマップ表で引いて RGBA に詰める（A は常に 255）
// 4. 共通モジュールの encode_rgba_to_png で PNG 化
fn packed_zpixmap_to_png(data: &[u8], w: u32, h: u32, decoder: PixelDecoder) -> Result<Vec<u8>> {
    if data.len() != decoder.layout.len {
        bail!(
            "pixel buffer length {} != expected {} ({}x{})",
            data.len(),
            decoder.layout.len,
            w,
            h
        );
    }
    let rgba_len = (w as usize)
        .checked_mul(h as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| anyhow!("window geometry {w}x{h} overflows RGBA length"))?;
    let mut rgba = Vec::with_capacity(rgba_len);
    for y in 0..h as usize {
        let row = &data[y * decoder.layout.stride..(y + 1) * decoder.layout.stride];
        for x in 0..w as usize {
            let start = x * decoder.layout.bytes_per_pixel;
            let bytes = &row[start..start + decoder.layout.bytes_per_pixel];
            let pixel = if decoder.layout.byte_order == ImageOrder::LSB_FIRST {
                bytes.iter().enumerate().fold(0u32, |value, (index, byte)| {
                    value | (u32::from(*byte) << (index * 8))
                })
            } else if decoder.layout.byte_order == ImageOrder::MSB_FIRST {
                bytes
                    .iter()
                    .fold(0u32, |value, byte| (value << 8) | u32::from(*byte))
            } else {
                bail!("unsupported X11 image byte order");
            };
            let masks = [decoder.red_mask, decoder.green_mask, decoder.blue_mask];
            for (channel, mask) in masks.into_iter().enumerate() {
                let value = match &decoder.direct_colors {
                    Some(colors) => {
                        colors[((pixel & mask) >> mask.trailing_zeros()) as usize][channel]
                    }
                    None => component_to_u8(pixel, mask),
                };
                rgba.push(value);
            }
            rgba.push(255);
        }
    }
    cua_driver_core::image_utils::encode_rgba_to_png(&rgba, w, h)
}

// 【補足】ドライバー全体では XID を u64 で扱うが、X11 プロトコル上は 32 ビットなので範囲を確認して変換する。
fn xid_to_window(xid: u64) -> Result<u32> {
    u32::try_from(xid).map_err(|_| anyhow!("X11 window id {xid} does not fit u32"))
}

fn current_display() -> String {
    std::env::var("DISPLAY").unwrap_or_default()
}

// 【補足】Mutex をロックする。以前の保持者がパニックしてロックが「汚染（poisoned）」されていても、
// 中身を取り出して処理を続ける（キャプチャー状態は次回の呼び出しで回復できるため、止めるより続ける方を選んでいる）。
fn lock_mutex<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ── persistent MIT-SHM session ────────────────────────────────────────────
// ── MIT-SHM の永続セッション ────────────────────────────────────────────

// 【補足】X サーバーと共有しているメモリ領域。seg はサーバー側のセグメント ID、map はこのプロセスに
// マップ（mmap）したメモリ、capacity はそのサイズ。大きな画像が来たときだけ作り直し、それ以外は再利用する。
struct ShmBuffer {
    seg: u32,
    map: memmap2::MmapMut,
    capacity: usize,
}

// 【補足】1 つの DISPLAY に対する MIT-SHM キャプチャー用の永続接続。
struct XShmSession {
    display: String,
    conn: x11rb::rust_connection::RustConnection,
    pixels: PixelCatalog,
    #[allow(dead_code)]
    screen_num: usize,
    buffer: Option<ShmBuffer>,
}

// 【補足】MIT-SHM キャプチャーの状態機械。Rust の enum は各状態がデータを持てる（Java の sealed クラス階層に近い）。
// 遷移: Uninit --接続成功--> Ready / Uninit --初期化失敗--> Unsupported（30 秒間は再試行しない）
//       Ready --キャプチャー失敗（再接続しても失敗）--> Uninit / Unsupported --期限切れ or DISPLAY 変更--> Uninit
enum XShmState {
    /// No live session yet (or after a full reset).
    ///
    /// 有効なセッションがまだない状態（全体をリセットした直後も含む）。
    Uninit,
    /// MIT-SHM init/extension unavailable for `display` until `retry_after`.
    /// Do not reprob each frame while the backoff is active. Request/capture
    /// failures must never land here — they reset to `Uninit` instead.
    ///
    /// `retry_after` までは `display` で MIT-SHM の初期化または
    /// 拡張を利用できない。待機時間中はフレームごとに調べ直さない。
    /// 要求やキャプチャー自体の失敗はこの状態にせず `Uninit` に戻す。
    Unsupported {
        display: String,
        reason: String,
        retry_after: Instant,
    },
    // 【補足】接続済みで、すぐにキャプチャーできる状態。
    Ready(XShmSession),
}

impl XShmState {
    /// Build `Unsupported` from an initialization/extension failure.
    /// `now` is injected so pure policy tests need not sleep.
    ///
    /// 初期化または拡張機能の検査失敗から `Unsupported` を組み立てる。
    /// 判定だけを調べるテストで待機しなくて済むよう、`now` を外部から渡す。
    fn unsupported_after_init_failure(display: String, reason: String, now: Instant) -> Self {
        Self::Unsupported {
            display,
            reason,
            retry_after: now + XSHM_INIT_RETRY_BACKOFF,
        }
    }

    /// State after a failed capture request even after reconnect+retry.
    /// Never caches as `Unsupported` — stale windows and transport blips must
    /// remain recoverable on the next call.
    ///
    /// キャプチャー要求が、再接続して再試行しても失敗した後の状態。
    /// 消滅したウィンドウや一時的な通信エラーから次回の呼び出しで
    /// 回復できるよう、`Unsupported` としてキャッシュしてはならない。
    fn after_capture_retry_failure() -> Self {
        Self::Uninit
    }

    /// Consume init backoff for `display` at caller-supplied `now`.
    ///
    /// - Same-DISPLAY `Unsupported` before `retry_after`: leave state, `Err(reason)`.
    /// - Same-DISPLAY `Unsupported` at/after deadline: reset to `Uninit`, `Ok(())`.
    /// - Different-DISPLAY `Unsupported`: reset to `Uninit`, `Ok(())`.
    /// - `Ready` / `Uninit`: leave state, `Ok(())`.
    ///
    /// 呼び出し元が渡した `now` を基準に、`display` の初期化の待機状態を処理する。
    ///
    /// - 同じ DISPLAY が `Unsupported` で `retry_after` より前なら、状態を変えず `Err(reason)` を返す。
    /// - 同じ DISPLAY が `Unsupported` で期限に達したか過ぎていれば、`Uninit` に戻して `Ok(())` を返す。
    /// - 別の DISPLAY が `Unsupported` なら、`Uninit` に戻して `Ok(())` を返す。
    /// - `Ready` または `Uninit` なら、状態を変えず `Ok(())` を返す。
    fn consume_init_backoff(
        &mut self,
        display: &str,
        now: Instant,
    ) -> std::result::Result<(), String> {
        match self {
            Self::Unsupported {
                display: d,
                reason,
                retry_after,
            } if d.as_str() == display => {
                if now < *retry_after {
                    Err(reason.clone())
                } else {
                    *self = Self::Uninit;
                    Ok(())
                }
            }
            Self::Unsupported { .. } => {
                *self = Self::Uninit;
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

// 【補足】Drop は Rust のデストラクター（Java の close() を自動で呼ぶイメージ）。
// セッションが破棄されるとき、サーバー側の共有メモリセグメントを切り離してリークを防ぐ。
impl Drop for XShmSession {
    fn drop(&mut self) {
        self.detach_buffer_best_effort();
    }
}

/// Run `map` after a server SHM segment has been created. On map error,
/// invoke `cleanup` exactly once (best-effort detach) and return the
/// original map error unchanged. Success path never calls cleanup.
///
/// サーバー側に SHM セグメントを作成した後に `map` を実行する。
/// マップに失敗したら `cleanup` をちょうど1回呼んで可能な範囲で
/// 切り離し、元のマップエラーをそのまま返す。成功時は後処理を呼ばない。
fn map_created_segment_with_cleanup<T>(
    map: impl FnOnce() -> Result<T>,
    cleanup: impl FnOnce(),
) -> Result<T> {
    match map() {
        Ok(v) => Ok(v),
        Err(e) => {
            cleanup();
            Err(e)
        }
    }
}

impl XShmSession {
    // 【補足】X サーバーに接続し、MIT-SHM 1.2 以上（FD 渡しの CreateSegment が使える版）であることを確認する。
    // 共有メモリのバッファはここでは作らず、最初のキャプチャー時に ensure_buffer で作る。
    fn connect(display: String) -> Result<Self> {
        use x11rb::protocol::shm::ConnectionExt as _;

        let (conn, screen_num) = x11rb::rust_connection::RustConnection::connect(Some(&display))
            .map_err(|e| anyhow!("X11 connect for SHM: {e}"))?;
        let pixels = PixelCatalog::from_setup(conn.setup());

        // MUST query version before any other SHM request.
        // 他の SHM 要求の前に、必ずバージョンを問い合わせる。
        let ver = conn
            .shm_query_version()
            .map_err(|e| anyhow!("shm_query_version request: {e}"))?
            .reply()
            .map_err(|e| anyhow!("shm_query_version reply: {e}"))?;

        // CreateSegment requires MIT-SHM >= 1.2.
        // CreateSegment には MIT-SHM 1.2 以降が必要。
        if ver.major_version < 1 || (ver.major_version == 1 && ver.minor_version < 2) {
            bail!(
                "MIT-SHM {}.{} < 1.2 (CreateSegment unsupported)",
                ver.major_version,
                ver.minor_version
            );
        }

        Ok(Self {
            display,
            conn,
            pixels,
            screen_num,
            buffer: None,
        })
    }

    fn detach_buffer_best_effort(&mut self) {
        let _ = self.detach_buffer();
    }

    // 【補足】現在の共有メモリバッファをサーバーから切り離し（shm_detach）、ローカルのマッピングも解放する。
    // take() で self.buffer を None にしつつ中身を取り出すので、二重解放にならない。
    fn detach_buffer(&mut self) -> Result<()> {
        use x11rb::protocol::shm::ConnectionExt as _;
        if let Some(buf) = self.buffer.take() {
            let seg = buf.seg;
            let detach = self
                .conn
                .shm_detach(seg)
                .map_err(|e| anyhow!("shm_detach request for segment 0x{seg:x}: {e}"))?
                .check()
                .map_err(|e| anyhow!("shm_detach reply for segment 0x{seg:x}: {e}"));
            // Drop the mapping even when the connection is already broken.
            // 接続がすでに切れていてもマッピングを解放する。
            drop(buf);
            detach?;
        }
        Ok(())
    }

    // 【補足】need バイト以上の共有メモリバッファを用意する。既存バッファが十分大きければ再利用（warm path）。
    // 足りなければ古いものを切り離し、サーバーに新しいセグメントを作らせ（shm_create_segment）、
    // 返ってきたファイルディスクリプタ（FD）を mmap して自プロセスから読めるようにする。
    fn ensure_buffer(&mut self, need: usize) -> Result<()> {
        use x11rb::connection::Connection;
        use x11rb::protocol::shm::ConnectionExt as _;

        if need == 0 {
            bail!("SHM buffer size must be nonzero");
        }
        if need > MAX_CAPTURE_BYTES {
            bail!("SHM buffer size {need} exceeds max {MAX_CAPTURE_BYTES}");
        }
        if let Some(buf) = &self.buffer {
            if buf.capacity >= need {
                return Ok(());
            }
        }

        // Grow: detach old segment and drop old mapping before allocating.
        // 拡張時は、新規割り当ての前に古いセグメントを切り離し、古いマッピングを解放する。
        self.detach_buffer()?;

        let size_u32 =
            u32::try_from(need).map_err(|_| anyhow!("SHM buffer size {need} does not fit u32"))?;
        let seg = self
            .conn
            .generate_id()
            .map_err(|e| anyhow!("generate_id for SHM segment: {e}"))?;
        let reply = self
            .conn
            .shm_create_segment(seg, size_u32, false)
            .map_err(|e| anyhow!("shm_create_segment request: {e}"))?
            .reply()
            .map_err(|e| anyhow!("shm_create_segment reply: {e}"))?;

        let fd = reply.shm_fd;
        // SAFETY: we own the server-returned FD for a segment of exactly
        // `need` bytes (fixed nonzero size from CreateSegment). We never
        // truncate the underlying object while the mapping is live.
        // On map failure, detach the just-created server segment before
        // returning so it is not leaked until connection teardown.
        // サーバーから返された FD はここで所有し、セグメントは
        // ちょうど `need` バイト（CreateSegment に指定したゼロで
        // ない固定サイズ）。マッピングが有効な間は元のオブジェクトを
        // 切り詰めない。マップに失敗した場合は、接続終了までセグメントが
        // 残らないよう、作成したサーバー側のセグメントを切り離してから戻る。
        let map = map_created_segment_with_cleanup(
            || unsafe {
                memmap2::MmapOptions::new()
                    .len(need)
                    .map_mut(&fd)
                    .map_err(|e| anyhow!("mmap MIT-SHM CreateSegment FD: {e}"))
            },
            || {
                if let Ok(cookie) = self.conn.shm_detach(seg) {
                    let _ = cookie.check();
                }
            },
        )?;
        // Mapping retains the pages; FD can close.
        // マッピングがページを保持するため、FD は閉じてよい。
        drop(fd);

        self.buffer = Some(ShmBuffer {
            seg,
            map,
            capacity: need,
        });
        Ok(())
    }

    /// Geometry + SHM request/reply + copy into owned Vec. Caller encodes off-lock.
    ///
    /// 寸法の取得、SHM の要求と応答、所有する Vec へのコピーまでを行う。エンコードは呼び出し元がロックの外で行う。
    // 【補足】手順: 1. ウィンドウの寸法と深度を取得 2. 必要バイト数を計算しバッファを確保
    // 3. shm_get_image でサーバーに共有メモリへ画像を書かせる（!0u32 は全ビットプレーン取得の意）
    // 4. 返ってきたサイズが計算値と一致するか検証 5. 共有メモリから Vec にコピー
    // （共有メモリは次のキャプチャーで上書きされるため、ロック解放前にコピーしておく必要がある）
    fn capture_raw(&mut self, xid: u64) -> Result<RawFrame> {
        use x11rb::protocol::shm::ConnectionExt as _;
        use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat};

        let window = xid_to_window(xid)?;
        let geom = self
            .conn
            .get_geometry(window)
            .map_err(|e| anyhow!("get_geometry request: {e}"))?
            .reply()
            .map_err(|e| anyhow!("get_geometry reply: {e}"))?;
        let w = u32::from(geom.width);
        let h = u32::from(geom.height);
        let layout = self.pixels.packed_layout(w, h, geom.depth)?;
        let need = layout.len;

        self.ensure_buffer(need)?;
        let (seg, map_len) = {
            let buf = self
                .buffer
                .as_ref()
                .ok_or_else(|| anyhow!("SHM buffer missing after ensure"))?;
            if buf.map.len() < need {
                bail!("mapped SHM length {} < required {need}", buf.map.len());
            }
            (buf.seg, buf.map.len())
        };

        let reply = self
            .conn
            .shm_get_image(
                window,
                0,
                0,
                geom.width,
                geom.height,
                !0u32,
                u8::from(ImageFormat::Z_PIXMAP),
                seg,
                0,
            )
            .map_err(|e| anyhow!("shm_get_image request: {e}"))?
            .reply()
            .map_err(|e| anyhow!("shm_get_image reply: {e}"))?;

        match reply.depth {
            16 | 24 | 32 => {}
            other => bail!("Unsupported depth: {other}"),
        }

        let size = reply.size as usize;
        if size != need {
            bail!(
                "shm_get_image size {size} != expected {need} ({}x{}, depth {}, stride {})",
                w,
                h,
                reply.depth,
                layout.stride
            );
        }
        if size > map_len {
            bail!("shm_get_image size {size} exceeds mapped {map_len}");
        }

        let data = {
            let buf = self
                .buffer
                .as_ref()
                .ok_or_else(|| anyhow!("SHM buffer missing after get_image"))?;
            buf.map[..size].to_vec()
        };
        Ok(RawFrame {
            data,
            w,
            h,
            decoder: self
                .pixels
                .decoder(w, h, reply.depth, reply.visual, |visual| {
                    query_direct_colors(&self.conn, window, visual)
                })?,
        })
    }
}

// 【補足】サーバーから取り出したままの画像データと、それを解釈するための寸法・デコーダー。
// PNG 化（重い処理）はロックの外で行うため、いったんこの形で受け渡す。
struct RawFrame {
    data: Vec<u8>,
    w: u32,
    h: u32,
    decoder: PixelDecoder,
}

// 【補足】プロセス全体で 1 つの MIT-SHM 状態。OnceLock で初回アクセス時に Uninit で初期化される。
fn xshm_state() -> &'static Mutex<XShmState> {
    static STATE: OnceLock<Mutex<XShmState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(XShmState::Uninit))
}

fn capture_via_xshm(xid: u64) -> Result<Vec<u8>> {
    let display = current_display();
    let mut guard = lock_mutex(xshm_state());
    let frame = capture_raw_via_xshm_state(&mut guard, &display, xid)?;

    // Release the session mutex before pixel conversion and PNG encode.
    // ピクセル変換と PNG のエンコードの前に、セッションの Mutex を解放する。
    drop(guard);
    packed_zpixmap_to_png(&frame.data, frame.w, frame.h, frame.decoder)
}

// 【補足】MIT-SHM キャプチャーの本体（状態を引数で受け取るのでテストからも直接呼べる）。
// 1. 初期化失敗のバックオフ中ならすぐ失敗（次のバックエンドへ）
// 2. セッションを Ready にする。初期化に失敗したら Unsupported にして 30 秒間は試さない
// 3. キャプチャーを試す。失敗したら接続を作り直して 1 回だけ再試行
// 4. 再試行も失敗したら Uninit に戻す（ウィンドウ消滅などの一時的な失敗で SHM 自体を無効化しないため）
fn capture_raw_via_xshm_state(guard: &mut XShmState, display: &str, xid: u64) -> Result<RawFrame> {
    // Init backoff for this DISPLAY — no per-frame reprobe while active.
    // Expired same-DISPLAY / different-DISPLAY Unsupported → Uninit (probeable).
    // この DISPLAY の初期化待機中は、フレームごとに調べ直さない。同じ DISPLAY で期限切れ、
    // または別の DISPLAY なら Unsupported を Uninit に戻し、再検査できるようにする。
    if let Err(reason) = guard.consume_init_backoff(display, Instant::now()) {
        bail!("MIT-SHM disabled for DISPLAY={display}: {reason}");
    }

    // Ensure Ready session for current DISPLAY (connect only on init/recovery).
    // 現在の DISPLAY のセッションを Ready にする。接続が必要なのは初期化時と回復時だけ。
    match ensure_xshm_ready(guard, display) {
        Ok(()) => {}
        Err(e) => {
            let reason = format!("{e:#}");
            *guard = XShmState::unsupported_after_init_failure(
                display.to_string(),
                reason.clone(),
                Instant::now(),
            );
            bail!("MIT-SHM init failed for DISPLAY={display}: {reason}");
        }
    }

    // Warm capture under lock (geometry + SHM + copy only).
    // ロック中に行うのは、既存接続での寸法の取得、SHM の処理、コピーだけ。
    let first = {
        let session = match &mut *guard {
            XShmState::Ready(session) => session,
            _ => bail!("internal: XShm state not Ready after ensure"),
        };
        session.capture_raw(xid)
    };

    match first {
        Ok(frame) => Ok(frame),
        Err(first_err) => {
            // Cached session failure: discard/detach and reconnect+retry once.
            // キャッシュ済みセッションの失敗時は破棄・切り離しを行い、再接続して一度だけやり直す。
            *guard = XShmState::Uninit;
            let retry_init = ensure_xshm_ready(guard, display);
            let second = match retry_init {
                Ok(()) => {
                    let session = match &mut *guard {
                        XShmState::Ready(session) => session,
                        _ => {
                            return Err(anyhow!("internal: XShm not Ready after reconnect"));
                        }
                    };
                    session.capture_raw(xid)
                }
                Err(e) => Err(e),
            };
            match second {
                Ok(frame) => Ok(frame),
                Err(second_err) => {
                    let combined = format!("first: {first_err:#}; retry: {second_err:#}");
                    // Request/capture failures never enter Unsupported.
                    // 要求やキャプチャーの失敗時は Unsupported に移行しない。
                    *guard = XShmState::after_capture_retry_failure();
                    bail!(
                        "MIT-SHM capture failed after reconnect for DISPLAY={display}: {combined}"
                    );
                }
            }
        }
    }
}

// 【補足】現在の DISPLAY 用の Ready セッションがあれば何もせず、なければ（DISPLAY が変わった場合も）接続し直す。
fn ensure_xshm_ready(guard: &mut XShmState, display: &str) -> Result<()> {
    match guard {
        XShmState::Ready(session) if session.display == display => Ok(()),
        XShmState::Unsupported {
            display: d, reason, ..
        } if d == display => {
            // Defensive: call sites should consume backoff first.
            // 念のための処理。呼び出し元は先に初期化の待機状態を処理する必要がある。
            bail!("MIT-SHM disabled for DISPLAY={display}: {reason}");
        }
        _ => {
            // DISPLAY change or Uninit: drop old session (Detach on Drop) and reconnect.
            // DISPLAY が変わったか Uninit なら、古いセッションを破棄（Drop で切り離し）して再接続する。
            *guard = XShmState::Uninit;
            let session = XShmSession::connect(display.to_string())?;
            *guard = XShmState::Ready(session);
            Ok(())
        }
    }
}

// ── persistent plain XGetImage session ────────────────────────────────────
// ── 通常の XGetImage の永続セッション ────────────────────────────────────

// 【補足】MIT-SHM が使えないとき（リモート X など共有メモリが使えない環境）の 2 番手。
// 画像データを X11 ソケット経由で受け取る。接続は MIT-SHM と同様にグローバルにキャッシュする。
struct XGetImageSession {
    display: String,
    conn: x11rb::rust_connection::RustConnection,
    pixels: PixelCatalog,
}

fn xgetimage_state() -> &'static Mutex<Option<XGetImageSession>> {
    static STATE: OnceLock<Mutex<Option<XGetImageSession>>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(None))
}

// 【補足】キャッシュ済み接続でキャプチャーし、失敗したら 1 回だけ再接続して再試行する。
// PNG 化はロック解放（drop(guard)）後に行い、他スレッドの待ち時間を短くする。
fn capture_via_persistent_xgetimage(xid: u64) -> Result<Vec<u8>> {
    let display = current_display();
    let mut guard = lock_mutex(xgetimage_state());

    ensure_xgetimage_ready(&mut guard, &display)
        .map_err(|e| anyhow!("XGetImage connect: {e:#}"))?;

    let first = match guard.as_mut() {
        Some(session) => session.capture_raw(xid),
        None => Err(anyhow!("internal: XGetImage session missing after ensure")),
    };

    let frame = match first {
        Ok(frame) => frame,
        Err(first_err) => {
            // Cached connection failure → reconnect once.
            // キャッシュした接続が失敗したら、一度だけ再接続する。
            *guard = None;
            ensure_xgetimage_ready(&mut guard, &display)
                .map_err(|e| anyhow!("XGetImage reconnect after error ({first_err:#}): {e:#}"))?;
            match guard.as_mut() {
                Some(session) => session.capture_raw(xid).map_err(|e| {
                    anyhow!("XGetImage failed after reconnect (first: {first_err:#}): {e:#}")
                })?,
                None => {
                    bail!("XGetImage session missing after reconnect (first: {first_err:#})")
                }
            }
        }
    };

    drop(guard);
    packed_zpixmap_to_png(&frame.data, frame.w, frame.h, frame.decoder)
}

fn ensure_xgetimage_ready(guard: &mut Option<XGetImageSession>, display: &str) -> Result<()> {
    if let Some(session) = guard.as_ref() {
        if session.display == display {
            return Ok(());
        }
    }
    *guard = None;
    *guard = Some(XGetImageSession::connect(display.to_string())?);
    Ok(())
}

impl XGetImageSession {
    fn connect(display: String) -> Result<Self> {
        let (conn, _screen) = x11rb::rust_connection::RustConnection::connect(Some(&display))
            .map_err(|e| anyhow!("{e}"))?;
        let pixels = PixelCatalog::from_setup(conn.setup());
        Ok(Self {
            display,
            conn,
            pixels,
        })
    }

    fn capture_raw(&mut self, xid: u64) -> Result<RawFrame> {
        use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat};

        let window = xid_to_window(xid)?;
        let geom = self
            .conn
            .get_geometry(window)
            .map_err(|e| anyhow!("get_geometry request: {e}"))?
            .reply()
            .map_err(|e| anyhow!("get_geometry reply: {e}"))?;
        let w = u32::from(geom.width);
        let h = u32::from(geom.height);
        let layout = self.pixels.packed_layout(w, h, geom.depth)?;
        let need = layout.len;

        let img = self
            .conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                window,
                0,
                0,
                geom.width,
                geom.height,
                !0u32,
            )
            .map_err(|e| anyhow!("get_image request: {e}"))?
            .reply()
            .map_err(|e| anyhow!("get_image reply: {e}"))?;

        match img.depth {
            16 | 24 | 32 => {}
            other => bail!("Unsupported depth: {other}"),
        }
        if img.data.len() != need {
            bail!(
                "XGetImage data length {} != expected {need} ({}x{})",
                img.data.len(),
                w,
                h
            );
        }

        Ok(RawFrame {
            data: img.data,
            w,
            h,
            decoder: self.pixels.decoder(w, h, img.depth, img.visual, |visual| {
                query_direct_colors(&self.conn, window, visual)
            })?,
        })
    }
}

/// Public version of png_dimensions for use in tool code.
///
/// ツールのコードから使える、png_dimensions の公開版。
pub fn png_dimensions_pub(data: &[u8]) -> Result<(u32, u32)> {
    cua_driver_core::image_utils::png_dimensions(data)
}

// NOTE: the previously-inline `png_dimensions`, `write_uncompressed_png`,
// `write_png_chunk`, `zlib_store`, `adler32` (and `crc32_ieee` below)
// were extracted to `cua_driver_core::image_utils` in the 2026-05 dedup
// audit so all three platforms call the same code. See
// `CUA_DRIVER_RS_DEDUP_AUDIT.md`. RGBA-encoding callers below now go
// through `cua_driver_core::image_utils::encode_rgba_to_png`.
// 以前このファイルにあった `png_dimensions`、`write_uncompressed_png`、
// `write_png_chunk`、`zlib_store`、`adler32`（および後出の `crc32_ieee`）は、
// 2026年5月の重複調査で `cua_driver_core::image_utils` に
// 移した。これにより3つのプラットフォームが同じコードを使う。
// `CUA_DRIVER_RS_DEDUP_AUDIT.md` を参照。以下の RGBA エンコード処理は
// 現在 `cua_driver_core::image_utils::encode_rgba_to_png` を経由する。

/// Capture the X11 primary display as raw PNG bytes.
///
/// X11 のプライマリーディスプレイをキャプチャーし、PNG の生バイト列を返す。
pub fn screenshot_display_bytes() -> Result<Vec<u8>> {
    crate::require_x11()?;
    screenshot_display_bytes_x11()
}

// 【補足】画面全体のキャプチャー。ウィンドウ単位と違い MIT-SHM は使わず、
// ImageMagick → ルートウィンドウの XGetImage の順に試す。
// 【補足】XGetImage 経路は、深度 24/32 かつ 1 ピクセル 4 バイトの BGRX 並び（一般的なリトルエンディアン環境）を
// 前提にした簡易変換で、ウィンドウ用の PixelDecoder は使っていない。
pub(crate) fn screenshot_display_bytes_x11() -> Result<Vec<u8>> {
    // Try `import -window root png:-` (ImageMagick).
    // `import -window root png:-`（ImageMagick）を試す。
    if let Ok(bytes) = capture_import_target("root") {
        return Ok(bytes);
    }
    // Fallback: x11rb XGetImage on the root window.
    // 代替経路は、ルートウィンドウに対する x11rb の XGetImage。
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::*;
    use x11rb::rust_connection::RustConnection;
    let (conn, screen_num) = RustConnection::connect(None)
        .map_err(|e| anyhow::anyhow!("{e}{}", crate::no_display_hint()))?;
    let root = conn.setup().roots[screen_num].root;
    // Get root geometry.
    // ルートウィンドウの寸法を取得する。
    let geom = conn.get_geometry(root)?.reply()?;
    let w = geom.width as u32;
    let h = geom.height as u32;
    // WSLg / headless XWayland quirk: the X server connects but the root
    // window reports a 0-px geometry until a real output is attached.
    // `get_image` with w/h == 0 yields an empty buffer that later decodes
    // to null/zero dimensions downstream. Fail with an actionable, typed
    // error instead of emitting a 0-px image. See issue #2005.
    // WSLg やヘッドレス XWayland では、X サーバーに接続できても、
    // 実際の出力を接続するまでルートウィンドウの寸法が 0 px になる。
    // 幅か高さが 0 の `get_image` は空のバッファーを返し、後段の
    // デコードで寸法が null または 0 になる。0 px の画像を出力せず、
    // 対処方法が分かる型付きエラーを返す。issue #2005 を参照。
    if w == 0 || h == 0 {
        anyhow::bail!(
            "X11 root window reports a 0x0 geometry — no usable display to capture.{}",
            crate::no_display_hint()
        );
    }
    let img = conn
        .get_image(ImageFormat::Z_PIXMAP, root, 0, 0, w as u16, h as u16, !0u32)?
        .reply()?;
    let bytes = img.data;
    let bpp = match img.depth {
        32 | 24 => 4usize,
        _ => anyhow::bail!("Unsupported depth"),
    };
    let mut rgba = Vec::with_capacity((w * h * 4) as usize);
    for chunk in bytes.chunks_exact(bpp) {
        let (b, g, r) = (chunk[0], chunk[1], chunk[2]);
        rgba.extend_from_slice(&[r, g, b, 255]);
    }
    cua_driver_core::image_utils::encode_rgba_to_png(&rgba, w, h)
}

/// Capture the primary display, returning (base64_png, width, height).
///
/// プライマリーディスプレイをキャプチャーし、(base64_png, width, height) を返す。
pub fn screenshot_display() -> Result<(String, u32, u32)> {
    let png_bytes = screenshot_display_bytes()?;
    let (w, h) = cua_driver_core::image_utils::png_dimensions(&png_bytes)?;
    Ok((BASE64.encode(&png_bytes), w, h))
}

// PNG/JPEG/resize/crosshair helpers — re-exports of the shared
// `cua_driver_core::image_utils` module. The previous file-local copies were
// near-identical to the macOS and Windows versions; the dedup-audit
// (2026-05) moved them all to one place.
// PNG、JPEG、縮小、十字マーカーの補助関数。
// 共通モジュール `cua_driver_core::image_utils` から再公開する。
// 従来のファイル内の実装が macOS 版および Windows 版と
// ほぼ同じだったため、2026年5月の重複調査で1か所に集約した。

/// Convert PNG bytes to JPEG at the given quality (1–95).
///
/// PNG のバイト列を指定品質（1～95）の JPEG に変換する。
pub fn png_bytes_to_jpeg(png_bytes: &[u8], quality: u8) -> Result<Vec<u8>> {
    cua_driver_core::image_utils::png_bytes_to_jpeg(png_bytes, quality)
}

/// Downscale `png_bytes` so neither dimension exceeds `max_dim`.
/// If `max_dim == 0` or the image already fits, returns a copy of the
/// original bytes unchanged.
///
/// `png_bytes` の縦横がいずれも `max_dim` 以下に
/// なるように縮小する。`max_dim == 0` の場合や画像がすでに
/// 収まる場合は、元のバイト列のコピーをそのまま返す。
pub fn resize_png_if_needed(png_bytes: &[u8], max_dim: u32) -> Result<Vec<u8>> {
    cua_driver_core::image_utils::resize_png_if_needed(png_bytes, max_dim)
}

/// Draw a red crosshair at pixel (cx, cy) on a PNG image and return
/// modified PNG bytes. Used by recording's click-marker callback to
/// produce click.png.
///
/// PNG 画像のピクセル (cx, cy) に赤い十字を描き、
/// 変更後の PNG バイト列を返す。録画のクリックマーカー
/// 用コールバックが click.png を生成するために使う。
pub fn crosshair_png_bytes(png_bytes: &[u8], cx: f64, cy: f64) -> Result<Vec<u8>> {
    cua_driver_core::image_utils::crosshair_png_bytes(png_bytes, cx, cy)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    // 【補足】テスト用: 生成された PNG を image クレートで復号し、RGBA のバイト列に戻して比較できるようにする。
    fn decode_png_rgba(png: &[u8]) -> Vec<u8> {
        image::load_from_memory_with_format(png, image::ImageFormat::Png)
            .expect("decode PNG")
            .to_rgba8()
            .into_raw()
    }

    // 【補足】リトルエンディアン・1 ピクセル 3 バイト・行パディングありの画像が、パディングを読み飛ばして
    // 正しい RGB に変換されることを検証する（バイト列 33 22 11 → RGB 11 22 33）。
    #[test]
    fn zpixmap_decoder_honors_little_endian_24bpp_stride_and_masks() {
        let decoder = PixelDecoder {
            layout: PackedLayout {
                byte_order: ImageOrder::LSB_FIRST,
                bytes_per_pixel: 3,
                stride: 12,
                len: 24,
            },
            red_mask: 0x00ff_0000,
            green_mask: 0x0000_ff00,
            blue_mask: 0x0000_00ff,
            direct_colors: None,
        };
        // Width 3 at 24bpp with 32-bit scanline padding: 9 payload bytes +
        // 3 ignored padding bytes per row. Colors are deliberately varied.
        // 幅 3、24 bpp、走査線を 32 ビット境界にそろえる場合、各行は9バイトの
        // 画素データと読み飛ばす3バイトのパディングになる。色は意図的に変えてある。
        let packed = [
            0x33, 0x22, 0x11, 0x66, 0x55, 0x44, 0x99, 0x88, 0x77, 0xde, 0xad, 0xbe, 0xcc, 0xbb,
            0xaa, 0xff, 0xee, 0xdd, 0x03, 0x02, 0x01, 0xef, 0xca, 0xfe,
        ];
        let png = packed_zpixmap_to_png(&packed, 3, 2, decoder).expect("decode little-endian");
        assert_eq!(
            decode_png_rgba(&png),
            vec![
                0x11, 0x22, 0x33, 0xff, 0x44, 0x55, 0x66, 0xff, 0x77, 0x88, 0x99, 0xff, 0xaa, 0xbb,
                0xcc, 0xff, 0xdd, 0xee, 0xff, 0xff, 0x01, 0x02, 0x03, 0xff,
            ]
        );
    }

    // 【補足】ビッグエンディアンの 16 ビット RGB565 形式で、純赤（0xf800）・純緑（0x07e0）が
    // それぞれ 255 に正しくスケーリングされることを検証する。
    #[test]
    fn zpixmap_decoder_honors_big_endian_rgb565_masks() {
        let decoder = PixelDecoder {
            layout: PackedLayout {
                byte_order: ImageOrder::MSB_FIRST,
                bytes_per_pixel: 2,
                stride: 4,
                len: 4,
            },
            red_mask: 0xf800,
            green_mask: 0x07e0,
            blue_mask: 0x001f,
            direct_colors: None,
        };
        let packed = [0xf8, 0x00, 0x07, 0xe0];
        let png = packed_zpixmap_to_png(&packed, 2, 1, decoder).expect("decode big-endian");
        assert_eq!(decode_png_rgba(&png), vec![255, 0, 0, 255, 0, 255, 0, 255]);
    }

    // 【補足】サーバーの形式情報（24bpp, 32 ビットパディング）から stride=12・len=24 が計算されること、
    // TrueColor ではカラーマップ問い合わせが呼ばれない（呼ばれたら panic）こと、
    // ビットが不連続なマスク（0x00f0_f000）は拒否されることを検証する。
    #[test]
    fn pixel_catalog_uses_server_bpp_padding_and_rejects_bad_masks() {
        let valid = Visualtype {
            visual_id: 0x21,
            class: VisualClass::TRUE_COLOR,
            bits_per_rgb_value: 8,
            colormap_entries: 256,
            red_mask: 0x00ff_0000,
            green_mask: 0x0000_ff00,
            blue_mask: 0x0000_00ff,
        };
        let mut catalog = PixelCatalog {
            image_byte_order: ImageOrder::LSB_FIRST,
            formats: vec![Format {
                depth: 24,
                bits_per_pixel: 24,
                scanline_pad: 32,
            }],
            visuals: vec![valid],
        };
        let decoder = catalog
            .decoder(3, 2, 24, 0x21, |_| {
                panic!("TrueColor does not query a colormap")
            })
            .expect("valid decoder");
        assert_eq!(decoder.layout.bytes_per_pixel, 3);
        assert_eq!(decoder.layout.stride, 12);
        assert_eq!(decoder.layout.len, 24);

        catalog.visuals[0].red_mask = 0x00f0_f000;
        let err = catalog
            .decoder(3, 2, 24, 0x21, |_| {
                panic!("TrueColor does not query a colormap")
            })
            .err()
            .expect("non-contiguous mask must fail");
        assert!(format!("{err:#}").contains("not contiguous"));
    }

    // 【補足】DirectColor では、各成分のビット値を「カラーマップの番号」として別々に引くことを検証する。
    // ピクセル 0x0843 は赤 1・緑 2・青 3 番 → 表から (101, 198, 6)。残り 2 バイトは行パディングで読み飛ばす。
    #[test]
    fn directcolor_decoder_uses_independent_rgb565_indices() {
        let catalog = PixelCatalog {
            image_byte_order: ImageOrder::MSB_FIRST,
            formats: vec![Format {
                depth: 16,
                bits_per_pixel: 16,
                scanline_pad: 32,
            }],
            visuals: vec![Visualtype {
                visual_id: 0x42,
                class: VisualClass::DIRECT_COLOR,
                bits_per_rgb_value: 8,
                colormap_entries: 64,
                red_mask: 0xf800,
                green_mask: 0x07e0,
                blue_mask: 0x001f,
            }],
        };
        let decoder = catalog
            .decoder(1, 1, 16, 0x42, |_| {
                Ok((0..64)
                    .map(|index| [100 + index, 200 - index, index * 2])
                    .collect())
            })
            .expect("DirectColor decoder");
        let png = packed_zpixmap_to_png(&[0x08, 0x43, 0xde, 0xad], 1, 1, decoder)
            .expect("decode independently indexed channels and skip padding");
        assert_eq!(decode_png_rgba(&png), vec![101, 198, 6, 255]);
    }

    // 【補足】u32 の最大値までは変換でき、それを超える XID はエラーになることを検証する。
    #[test]
    fn xid_narrowing_rejects_values_above_x11_range() {
        assert_eq!(xid_to_window(u64::from(u32::MAX)).unwrap(), u32::MAX);
        let err = xid_to_window(u64::from(u32::MAX) + 1).expect_err("overflow must fail");
        assert!(format!("{err:#}").contains("does not fit u32"));
    }

    /// Mapping failure after a server SHM segment exists must run cleanup
    /// exactly once and still surface the original map error.
    ///
    /// サーバーに SHM セグメントを作成した後でマップに失敗した場合は、
    /// 後処理をちょうど1回だけ行い、元のマップエラーを返す必要がある。
    #[test]
    fn xshm_mapping_failure_detaches_created_segment() {
        let cleanups = Rc::new(Cell::new(0u32));
        let cleanups_c = Rc::clone(&cleanups);

        let err = map_created_segment_with_cleanup(
            || Err::<(), _>(anyhow!("mmap failed")),
            || {
                cleanups_c.set(cleanups_c.get() + 1);
            },
        )
        .expect_err("map failure must propagate");

        assert_eq!(
            cleanups.get(),
            1,
            "cleanup must run exactly once on map error"
        );
        let msg = format!("{err:#}");
        assert!(
            msg.contains("mmap failed"),
            "original map error must be preserved, got: {msg}"
        );
    }

    // 【補足】以下 4 つは XShmState のバックオフ判定のテスト。now を引数で渡せる設計なので、
    // 実際に 30 秒待たずに時刻を指定して検証できる。
    // ここでは、同じ DISPLAY で期限前（29 秒後）なら状態はそのままで、失敗理由が返ることを検証する。
    #[test]
    fn xshm_same_display_unsupported_blocked_before_retry_deadline() {
        let t0 = Instant::now();
        let mut state =
            XShmState::unsupported_after_init_failure(":0".into(), "connect refused".into(), t0);
        let before = t0 + Duration::from_secs(29);
        let err = state
            .consume_init_backoff(":0", before)
            .expect_err("must stay blocked before deadline");
        assert_eq!(err, "connect refused");
        match &state {
            XShmState::Unsupported {
                display,
                reason,
                retry_after,
            } => {
                assert_eq!(display, ":0");
                assert_eq!(reason, "connect refused");
                assert_eq!(*retry_after, t0 + XSHM_INIT_RETRY_BACKOFF);
            }
            XShmState::Uninit | XShmState::Ready(_) => {
                panic!("expected Unsupported still cached before deadline")
            }
        }
    }

    // 【補足】期限ちょうどの時刻で Uninit に戻り、再検査できるようになることを検証する（境界値テスト）。
    #[test]
    fn xshm_same_display_unsupported_becomes_uninit_at_retry_deadline() {
        let t0 = Instant::now();
        let mut state = XShmState::unsupported_after_init_failure(
            ":0".into(),
            "shm_query_version failed".into(),
            t0,
        );
        let at_deadline = t0 + XSHM_INIT_RETRY_BACKOFF;
        state
            .consume_init_backoff(":0", at_deadline)
            .expect("deadline must make same DISPLAY probeable");
        assert!(
            matches!(state, XShmState::Uninit),
            "expired backoff must reset to Uninit"
        );
    }

    // 【補足】期限を 1ms 過ぎた時刻でも Uninit に戻ることを検証する。
    #[test]
    fn xshm_same_display_unsupported_becomes_uninit_after_retry_deadline() {
        let t0 = Instant::now();
        let mut state =
            XShmState::unsupported_after_init_failure(":1".into(), "extension missing".into(), t0);
        let after = t0 + XSHM_INIT_RETRY_BACKOFF + Duration::from_millis(1);
        state
            .consume_init_backoff(":1", after)
            .expect("past deadline must make same DISPLAY probeable");
        assert!(matches!(state, XShmState::Uninit));
    }

    // 【補足】別の DISPLAY（:1）に切り替わった場合は、:0 のバックオフ中でもすぐ再検査できることを検証する。
    #[test]
    fn xshm_different_display_unsupported_is_immediately_probeable() {
        let t0 = Instant::now();
        let mut state =
            XShmState::unsupported_after_init_failure(":0".into(), "init failed on :0".into(), t0);
        // Still well inside the 30s window for :0.
        // :0 の30秒間の待機時間にはまだ十分余裕がある。
        let now = t0 + Duration::from_secs(1);
        state
            .consume_init_backoff(":1", now)
            .expect("DISPLAY change must ignore prior backoff");
        assert!(
            matches!(state, XShmState::Uninit),
            "different DISPLAY must reset Unsupported to Uninit"
        );
    }

    // 【補足】キャプチャー失敗後は Uninit（次回すぐ再試行可）になり、Unsupported（30 秒停止）にはならないことを検証する。
    #[test]
    fn xshm_capture_retry_failure_yields_uninit_not_unsupported() {
        let state = XShmState::after_capture_retry_failure();
        assert!(
            matches!(state, XShmState::Uninit),
            "request/capture retry failure must never enter Unsupported"
        );
        // Explicit counter-check: constructing init-failure Unsupported is a
        // different path and must remain distinct from capture retry policy.
        // 初期化失敗時に Unsupported を組み立てる経路と、キャプチャーを再試行する
        // 判定は異なる。両者の区別が保たれていることを明示的に確かめる。
        let init_fail =
            XShmState::unsupported_after_init_failure(":0".into(), "init".into(), Instant::now());
        assert!(matches!(init_fail, XShmState::Unsupported { .. }));
        assert!(!matches!(
            XShmState::after_capture_retry_failure(),
            XShmState::Unsupported { .. }
        ));
    }

    // 【補足】以下 3 つはバックエンドの切り替え（カスケード）のテスト。各バックエンドをクロージャーで差し替える。
    // Rc<Cell<u32>> は「複数のクロージャーから共有して書き換えられるカウンター」（単一スレッド用）。
    // ここでは、XShm が成功したら XGetImage・ImageMagick は一度も呼ばれないことを検証する。
    #[test]
    fn xshm_success_short_circuits_other_linux_capture_backends() {
        use std::rc::Rc;

        let png = cua_driver_core::image_utils::encode_rgba_to_png(&[255, 0, 0, 255], 1, 1)
            .expect("1x1 PNG");
        assert!(!png.is_empty());

        let xshm_calls = Rc::new(Cell::new(0u32));
        let xgetimage_calls = Rc::new(Cell::new(0u32));
        let imagemagick_calls = Rc::new(Cell::new(0u32));

        let xshm_calls_c = Rc::clone(&xshm_calls);
        let xgetimage_calls_c = Rc::clone(&xgetimage_calls);
        let imagemagick_calls_c = Rc::clone(&imagemagick_calls);
        let png_ret = png.clone();

        let result = capture_window_with_backends(
            42,
            move |xid| {
                xshm_calls_c.set(xshm_calls_c.get() + 1);
                assert_eq!(xid, 42);
                Ok(png_ret)
            },
            move |_xid| {
                xgetimage_calls_c.set(xgetimage_calls_c.get() + 1);
                Err(anyhow::anyhow!("XGetImage must not be invoked"))
            },
            move |_xid| {
                imagemagick_calls_c.set(imagemagick_calls_c.get() + 1);
                Err(anyhow::anyhow!("ImageMagick must not be invoked"))
            },
        );

        assert_eq!(result.expect("xshm success"), png);
        assert_eq!(xshm_calls.get(), 1);
        assert_eq!(xgetimage_calls.get(), 0);
        assert_eq!(imagemagick_calls.get(), 0);
    }

    // 【補足】全バックエンドが失敗した場合、最終エラーに 3 つすべての失敗理由が含まれることを検証する（原因調査のため）。
    #[test]
    fn capture_cascade_preserves_every_backend_error() {
        let err = capture_window_with_backends(
            42,
            |_| Err(anyhow!("shm transport disconnected")),
            |_| Err(anyhow!("get-image bad drawable")),
            |_| Err(anyhow!("import executable unavailable")),
        )
        .expect_err("all failures must be returned");
        let message = format!("{err:#}");
        assert!(message.contains("shm transport disconnected"));
        assert!(message.contains("get-image bad drawable"));
        assert!(message.contains("import executable unavailable"));
    }

    // 【補足】高速経路が「成功だが空の画像」を返した場合も失敗とみなし、ImageMagick まで進むことを検証する。
    #[test]
    fn empty_fast_paths_fall_through_to_imagemagick() {
        let png = vec![1, 2, 3];
        let result = capture_window_with_backends(
            42,
            |_| Ok(Vec::new()),
            |_| Ok(Vec::new()),
            |_| Ok(png.clone()),
        )
        .expect("fallback succeeds");
        assert_eq!(result, png);
    }

    // 【補足】ここから下は実際の X サーバーを使う統合テスト用の道具と、#[ignore] 付きのテスト
    // （通常の cargo test では実行されず、`--ignored` 指定時のみ実行）。
    // LiveFixture はテスト用に作ったウィンドウとその接続。
    struct LiveFixture {
        conn: x11rb::rust_connection::RustConnection,
        window: u32,
    }

    // 【補足】Xvfb（画面を持たない仮想 X サーバー）を子プロセスとして起動・停止するヘルパー。
    // Drop で自動停止するので、テストが panic しても Xvfb が残らない。
    struct XvfbServer {
        child: Option<std::process::Child>,
    }

    impl XvfbServer {
        fn start(display: &str) -> Self {
            let mut child = Command::new("Xvfb")
                .args([
                    display,
                    "-screen",
                    "0",
                    "640x480x24",
                    "-ac",
                    "-nolisten",
                    "tcp",
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("start restart-test Xvfb");
            for _ in 0..100 {
                if x11rb::rust_connection::RustConnection::connect(Some(display)).is_ok() {
                    return Self { child: Some(child) };
                }
                if let Some(status) = child.try_wait().expect("poll restart-test Xvfb") {
                    panic!("restart-test Xvfb exited before ready: {status}");
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let _ = child.kill();
            let _ = child.wait();
            panic!("restart-test Xvfb did not become ready on {display}");
        }

        fn stop(&mut self) {
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    impl Drop for XvfbServer {
        fn drop(&mut self) {
            self.stop();
        }
    }

    // 【補足】指定サイズのウィンドウを作って表示（map）し、3 色の縦帯で塗る。
    fn create_live_fixture(display: &str, width: u16, height: u16) -> LiveFixture {
        use x11rb::protocol::xproto::{ConnectionExt as _, CreateWindowAux, WindowClass};
        use x11rb::rust_connection::RustConnection;

        let (conn, screen_num) = RustConnection::connect(Some(display)).expect("connect fixture");
        let screen = &conn.setup().roots[screen_num];
        let window = conn.generate_id().expect("generate window id");
        conn.create_window(
            screen.root_depth,
            window,
            screen.root,
            0,
            0,
            width,
            height,
            0,
            WindowClass::INPUT_OUTPUT,
            screen.root_visual,
            &CreateWindowAux::new().background_pixel(0x0011_2233),
        )
        .expect("create_window request")
        .check()
        .expect("create_window sync check");
        conn.map_window(window)
            .expect("map_window request")
            .check()
            .expect("map_window sync check");
        let fixture = LiveFixture { conn, window };
        paint_live_fixture(&fixture, width, height);
        fixture
    }

    // 【補足】ウィンドウを 3 等分し、それぞれ異なる色で塗りつぶす。最後に get_input_focus の往復で
    // サーバー側の描画完了を待つ（同期をとる）ので、直後のキャプチャーに描画結果が確実に反映される。
    fn paint_live_fixture(fixture: &LiveFixture, width: u16, height: u16) {
        use x11rb::protocol::xproto::{ConnectionExt as _, CreateGCAux, Rectangle};

        let split1 = width / 3;
        let split2 = width.saturating_mul(2) / 3;
        for (pixel, rectangle) in [
            (
                0x0017_5b_a8,
                Rectangle {
                    x: 0,
                    y: 0,
                    width: split1,
                    height,
                },
            ),
            (
                0x00c4_3d_52,
                Rectangle {
                    x: split1 as i16,
                    y: 0,
                    width: split2 - split1,
                    height,
                },
            ),
            (
                0x002d_b8_71,
                Rectangle {
                    x: split2 as i16,
                    y: 0,
                    width: width - split2,
                    height,
                },
            ),
        ] {
            let gc = fixture.conn.generate_id().expect("generate GC id");
            fixture
                .conn
                .create_gc(gc, fixture.window, &CreateGCAux::new().foreground(pixel))
                .expect("create_gc request")
                .check()
                .expect("create_gc sync check");
            fixture
                .conn
                .poly_fill_rectangle(fixture.window, gc, &[rectangle])
                .expect("poly_fill_rectangle request")
                .check()
                .expect("poly_fill_rectangle sync check");
            fixture.conn.free_gc(gc).expect("free_gc request");
        }
        fixture.conn.flush().expect("flush fixture paint");
        fixture
            .conn
            .get_input_focus()
            .expect("fixture sync request")
            .reply()
            .expect("fixture sync reply");
    }

    /// DirectColor pixels index independently mutable red, green and blue maps.
    /// A non-linear map and a map-only update distinguish correct capture from
    /// treating the pixel masks as TrueColor intensities or caching the palette.
    ///
    /// DirectColor の各ピクセルは個別に変更できる赤、緑、青のマップを参照する。
    /// 非線形のマップとマップだけの更新を使うと、マスクを TrueColor の強度として
    /// 扱ったり、古いパレットをキャッシュしたりする誤った実装を見分けられる。
    #[test]
    #[ignore = "requires a live X11 server with DirectColor and MIT-SHM 1.2"]
    fn live_directcolor_capture_tracks_window_colormap() {
        use x11rb::protocol::xproto::{
            ColorFlag, Coloritem, ColormapAlloc, ConnectionExt as _, CreateWindowAux, WindowClass,
        };
        use x11rb::rust_connection::RustConnection;

        let display = std::env::var("DISPLAY").expect("DISPLAY must be set");
        let (conn, screen_num) = RustConnection::connect(Some(&display)).expect("connect fixture");
        let screen = &conn.setup().roots[screen_num];
        let visual = screen
            .allowed_depths
            .iter()
            .filter(|depth| depth.depth == 24)
            .flat_map(|depth| &depth.visuals)
            .find(|visual| {
                visual.class == VisualClass::DIRECT_COLOR
                    && visual.red_mask == 0xff0000
                    && visual.green_mask == 0xff00
                    && visual.blue_mask == 0xff
            })
            .expect("24-bit DirectColor visual");
        let colormap = conn.generate_id().expect("colormap id");
        conn.create_colormap(ColormapAlloc::ALL, colormap, screen.root, visual.visual_id)
            .unwrap()
            .check()
            .unwrap();
        let window = conn.generate_id().expect("window id");
        conn.create_window(
            24,
            window,
            screen.root,
            0,
            0,
            67,
            43,
            0,
            WindowClass::INPUT_OUTPUT,
            visual.visual_id,
            &CreateWindowAux::new()
                .background_pixel(0x175ba8)
                .border_pixel(0)
                .colormap(colormap),
        )
        .unwrap()
        .check()
        .unwrap();
        conn.map_window(window).unwrap().check().unwrap();
        let fixture = LiveFixture { conn, window };
        paint_live_fixture(&fixture, 67, 43);
        let mut shm = XShmSession::connect(display.clone()).expect("connect SHM capture");
        let mut xget = XGetImageSession::connect(display).expect("connect XGetImage capture");
        for phase in 0..2u16 {
            let colors: Vec<_> = (0..256u16)
                .map(|index| Coloritem {
                    pixel: u32::from(index) * 0x010101,
                    red: ((index + 73 + phase * 19) % 256) * 257,
                    green: (255 - index) * 257,
                    blue: ((index * 3 + phase * 31) % 256) * 257,
                    flags: ColorFlag::RED | ColorFlag::GREEN | ColorFlag::BLUE,
                })
                .collect();
            fixture
                .conn
                .store_colors(colormap, &colors)
                .unwrap()
                .check()
                .unwrap();
            for frame in [
                shm.capture_raw(u64::from(window))
                    .expect("DirectColor SHM capture"),
                xget.capture_raw(u64::from(window))
                    .expect("DirectColor XGetImage capture"),
            ] {
                let png = raw_frame_png(frame);
                assert_eq!(
                    cua_driver_core::image_utils::png_dimensions(&png).unwrap(),
                    (67, 43)
                );
                let rgba = decode_png_rgba(&png);
                for (x, indices) in [
                    (0, [0x17u16, 0x5b, 0xa8]),
                    (33, [0xc4, 0x3d, 0x52]),
                    (66, [0x2d, 0xb8, 0x71]),
                ] {
                    assert_eq!(
                        &rgba[x * 4..x * 4 + 4],
                        &[
                            ((indices[0] + 73 + phase * 19) % 256) as u8,
                            (255 - indices[1]) as u8,
                            ((indices[2] * 3 + phase * 31) % 256) as u8,
                            255,
                        ]
                    );
                }
            }
        }
        fixture
            .conn
            .destroy_window(window)
            .unwrap()
            .check()
            .unwrap();
        fixture
            .conn
            .free_colormap(colormap)
            .unwrap()
            .check()
            .unwrap();
    }

    // 【補足】RawFrame を PNG に変換するテスト用ヘルパー。
    fn raw_frame_png(frame: RawFrame) -> Vec<u8> {
        packed_zpixmap_to_png(&frame.data, frame.w, frame.h, frame.decoder)
            .expect("encode raw frame")
    }

    // 【補足】性能測定用: マイクロ秒の計測値を並べ替えて指定パーセンタイル（例 50 = 中央値）を返す。
    fn percentile_micros(samples: &mut [u128], percentile: usize) -> u128 {
        samples.sort_unstable();
        samples[(samples.len() - 1) * percentile / 100]
    }

    // 【補足】ImageMagick 経路の堅牢性を検証する実サーバーテスト:
    // 1. 64KiB を超える大きな PNG（乱数画素）でも、パイプを並行して読み切るため詰まらずに取得できる
    // 2. 破棄済みウィンドウのキャプチャーはタイムアウト程度で失敗して返る
    // 3. その後 X サーバーのグラブが解放され、別のウィンドウを正常にキャプチャーできる
    #[test]
    #[ignore = "requires an isolated X11 display and ImageMagick import"]
    fn live_destroyed_window_capture_releases_server_and_recovers() {
        use x11rb::protocol::xproto::{ConnectionExt as _, CreateGCAux, ImageFormat};

        let display = std::env::var("DISPLAY").expect("isolated DISPLAY must be set");
        let fixture = create_live_fixture(&display, 256, 128);
        let gc = fixture.conn.generate_id().unwrap();
        fixture
            .conn
            .create_gc(gc, fixture.window, &CreateGCAux::new())
            .unwrap();
        let mut seed = 7u32;
        let pixels: Vec<u8> = (0..256 * 128 * 4)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect();
        fixture
            .conn
            .put_image(
                ImageFormat::Z_PIXMAP,
                fixture.window,
                gc,
                256,
                128,
                0,
                0,
                0,
                24,
                &pixels,
            )
            .unwrap()
            .check()
            .unwrap();
        let png = capture_via_import(u64::from(fixture.window)).expect("capture large image");
        assert!(png.len() > 65_536, "exercise concurrent stdout draining");
        fixture
            .conn
            .destroy_window(fixture.window)
            .unwrap()
            .check()
            .unwrap();

        let started = Instant::now();
        let error = screenshot_window_bytes(u64::from(fixture.window))
            .expect_err("destroyed window must fail");
        assert!(started.elapsed() < IMPORT_TIMEOUT + Duration::from_secs(2));
        assert!(error.to_string().contains("ImageMagick import"));
        fixture
            .conn
            .get_input_focus()
            .unwrap()
            .reply()
            .expect("server grab released");
        let next = create_live_fixture(&display, 120, 80);
        let png = screenshot_window_bytes(u64::from(next.window)).expect("capture after failure");
        assert_eq!(
            cua_driver_core::image_utils::png_dimensions(&png).unwrap(),
            (120, 80)
        );
    }

    /// Live correctness and bounded-performance evidence against three Xvfb
    /// servers. The fixture uses nontrivial colors and a non-power-of-two row
    /// width, then proves MIT-SHM and XGetImage decode to identical pixels,
    /// survive resize and DISPLAY switches, reuse one warm segment, and detach
    /// it before replacement. CreateSegment is FD-backed MIT-SHM 1.2, so no
    /// SysV `IPC_RMID` lifecycle exists in this implementation.
    ///
    /// 3台の Xvfb サーバーで実測し、正しさと処理量の上限を確かめる。
    /// フィクスチャーには単調でない色と2のべき乗でない行幅を使い、
    /// MIT-SHM と XGetImage が同じピクセルに復号されること、リサイズや DISPLAY の
    /// 切り替えをまたげること、初期化済みセグメントを1つ再利用し交換前に
    /// 切り離すことを確認する。CreateSegment は FD を使う MIT-SHM 1.2 なので、
    /// この実装には SysV の `IPC_RMID` による寿命管理はない。
    #[test]
    #[ignore = "requires two live X11 servers with MIT-SHM 1.2"]
    fn live_xshm_matches_xgetimage_across_resize_reconnect_and_repetition() {
        use x11rb::connection::Connection;
        use x11rb::protocol::shm::ConnectionExt as _;
        use x11rb::protocol::xproto::{ConfigureWindowAux, ConnectionExt as _, ImageFormat};

        const W1: u16 = 67;
        const H1: u16 = 43;
        const W2: u16 = 131;
        const H2: u16 = 79;
        const REPEATS: usize = 40;
        const IMPORT_REPEATS: usize = 10;

        let display = std::env::var("DISPLAY").expect("DISPLAY must be set");
        let second_display =
            std::env::var("CUA_X11_SECOND_DISPLAY").expect("CUA_X11_SECOND_DISPLAY must be set");
        let restart_display =
            std::env::var("CUA_X11_RESTART_DISPLAY").expect("CUA_X11_RESTART_DISPLAY must be set");
        assert_ne!(
            display, second_display,
            "tests require distinct DISPLAY values"
        );
        assert_ne!(display, restart_display, "restart DISPLAY must be distinct");
        assert_ne!(
            second_display, restart_display,
            "restart DISPLAY must be distinct"
        );
        let fixture = create_live_fixture(&display, W1, H1);
        let second_fixture = create_live_fixture(&second_display, W1, H1);

        let mut xshm = XShmSession::connect(display.clone()).expect("connect XShm session");
        let ver = xshm
            .conn
            .shm_query_version()
            .expect("shm_query_version request")
            .reply()
            .expect("shm_query_version reply");
        assert!(
            ver.major_version > 1 || (ver.major_version == 1 && ver.minor_version >= 2),
            "MIT-SHM {}.{} < 1.2",
            ver.major_version,
            ver.minor_version
        );

        let mut xget = XGetImageSession::connect(display.clone()).expect("connect XGetImage");
        let shm_png = raw_frame_png(
            xshm.capture_raw(u64::from(fixture.window))
                .expect("initial XShm capture"),
        );
        let xget_png = raw_frame_png(
            xget.capture_raw(u64::from(fixture.window))
                .expect("initial XGetImage capture"),
        );
        let import_png = capture_via_import(u64::from(fixture.window))
            .expect("initial ImageMagick capture oracle");
        let shm_rgba = decode_png_rgba(&shm_png);
        assert_eq!(shm_rgba, decode_png_rgba(&xget_png));
        assert_eq!(shm_rgba, decode_png_rgba(&import_png));
        assert_eq!(&shm_rgba[0..4], &[0x17, 0x5b, 0xa8, 0xff]);
        let middle = ((usize::from(H1 / 2) * usize::from(W1) + usize::from(W1 / 2)) * 4)
            ..((usize::from(H1 / 2) * usize::from(W1) + usize::from(W1 / 2)) * 4 + 4);
        assert_eq!(&shm_rgba[middle], &[0xc4, 0x3d, 0x52, 0xff]);

        let warm_seg = xshm.buffer.as_ref().expect("warm SHM buffer").seg;
        let mut shm_micros = Vec::with_capacity(REPEATS);
        let mut xget_micros = Vec::with_capacity(REPEATS);
        let mut import_micros = Vec::with_capacity(IMPORT_REPEATS);
        for _ in 0..REPEATS {
            let started = Instant::now();
            let frame = xshm
                .capture_raw(u64::from(fixture.window))
                .expect("repeated XShm capture");
            let _ = raw_frame_png(frame);
            shm_micros.push(started.elapsed().as_micros());
            assert_eq!(xshm.buffer.as_ref().expect("reused buffer").seg, warm_seg);

            let started = Instant::now();
            let frame = xget
                .capture_raw(u64::from(fixture.window))
                .expect("repeated XGetImage capture");
            let _ = raw_frame_png(frame);
            xget_micros.push(started.elapsed().as_micros());
        }
        for _ in 0..IMPORT_REPEATS {
            let started = Instant::now();
            let _ = capture_via_import(u64::from(fixture.window))
                .expect("repeated ImageMagick capture");
            import_micros.push(started.elapsed().as_micros());
        }

        fixture
            .conn
            .configure_window(
                fixture.window,
                &ConfigureWindowAux::new()
                    .width(u32::from(W2))
                    .height(u32::from(H2)),
            )
            .expect("resize request")
            .check()
            .expect("resize reply");
        paint_live_fixture(&fixture, W2, H2);
        let resized_shm = raw_frame_png(
            xshm.capture_raw(u64::from(fixture.window))
                .expect("resized XShm capture"),
        );
        let resized_xget = raw_frame_png(
            xget.capture_raw(u64::from(fixture.window))
                .expect("resized XGetImage capture"),
        );
        let resized_import = capture_via_import(u64::from(fixture.window))
            .expect("resized ImageMagick capture oracle");
        assert_eq!(
            decode_png_rgba(&resized_shm),
            decode_png_rgba(&resized_xget)
        );
        assert_eq!(
            decode_png_rgba(&resized_shm),
            decode_png_rgba(&resized_import)
        );
        assert_eq!(
            cua_driver_core::image_utils::png_dimensions(&resized_shm).unwrap(),
            (u32::from(W2), u32::from(H2))
        );
        let resized_seg = xshm.buffer.as_ref().expect("resized SHM buffer").seg;
        assert_ne!(resized_seg, warm_seg, "growth must replace the segment");

        // Explicit detach is synchronous. Reusing the old XID must be rejected
        // by the server while the connection remains healthy.
        // 明示的な切り離しは同期的に行う。接続が健全なままでも、
        // 古い XID の再利用はサーバーに拒否される必要がある。
        xshm.detach_buffer().expect("detach resized segment");
        let detached = xshm
            .conn
            .shm_get_image(
                fixture.window,
                0,
                0,
                W2,
                H2,
                !0u32,
                u8::from(ImageFormat::Z_PIXMAP),
                resized_seg,
                0,
            )
            .expect("detached-segment request")
            .reply();
        assert!(detached.is_err(), "server accepted a detached SHM segment");
        xshm.capture_raw(u64::from(fixture.window))
            .expect("capture allocates replacement after detach");

        let mut shm_state = XShmState::Ready(xshm);
        ensure_xshm_ready(&mut shm_state, &second_display).expect("switch XShm DISPLAY");
        let second_shm = match &mut shm_state {
            XShmState::Ready(session) => {
                assert_eq!(session.display, second_display);
                raw_frame_png(
                    session
                        .capture_raw(u64::from(second_fixture.window))
                        .expect("capture on second XShm DISPLAY"),
                )
            }
            _ => panic!("XShm state not ready after DISPLAY switch"),
        };
        let mut xget_state = Some(xget);
        ensure_xgetimage_ready(&mut xget_state, &second_display).expect("switch XGetImage DISPLAY");
        let second_xget = raw_frame_png(
            xget_state
                .as_mut()
                .expect("second XGetImage session")
                .capture_raw(u64::from(second_fixture.window))
                .expect("capture on second XGetImage DISPLAY"),
        );
        assert_eq!(decode_png_rgba(&second_shm), decode_png_rgba(&second_xget));

        // Prove that a cached connection failure retries once, returns the
        // state to Uninit when the server remains unavailable, then recovers
        // after a server restart at the exact same DISPLAY value.
        // キャッシュした接続の失敗時は1回だけ再試行し、サーバーが
        // 引き続き利用不能なら状態を Uninit に戻す。同じ DISPLAY 値で
        // サーバーが再起動した後に回復することも確かめる。
        let mut restart_server = XvfbServer::start(&restart_display);
        let restart_fixture = create_live_fixture(&restart_display, W1, H1);
        let mut restart_state = XShmState::Uninit;
        capture_raw_via_xshm_state(
            &mut restart_state,
            &restart_display,
            u64::from(restart_fixture.window),
        )
        .expect("initial capture on restart DISPLAY");
        restart_server.stop();
        let disconnected = match capture_raw_via_xshm_state(
            &mut restart_state,
            &restart_display,
            u64::from(restart_fixture.window),
        ) {
            Ok(_) => panic!("capture must fail while restart DISPLAY is down"),
            Err(error) => error,
        };
        assert!(
            format!("{disconnected:#}").contains("capture failed after reconnect"),
            "unexpected disconnect error: {disconnected:#}"
        );
        assert!(matches!(restart_state, XShmState::Uninit));
        drop(restart_fixture);

        restart_server = XvfbServer::start(&restart_display);
        let restarted_fixture = create_live_fixture(&restart_display, W1, H1);
        let restarted_shm = raw_frame_png(
            capture_raw_via_xshm_state(
                &mut restart_state,
                &restart_display,
                u64::from(restarted_fixture.window),
            )
            .expect("capture after same-DISPLAY server restart"),
        );
        let mut restarted_xget = XGetImageSession::connect(restart_display.clone())
            .expect("connect restarted XGetImage");
        let restarted_xget = raw_frame_png(
            restarted_xget
                .capture_raw(u64::from(restarted_fixture.window))
                .expect("XGetImage capture after server restart"),
        );
        assert_eq!(
            decode_png_rgba(&restarted_shm),
            decode_png_rgba(&restarted_xget)
        );
        drop(restart_state);
        drop(restarted_fixture);
        restart_server.stop();

        let shm_p50 = percentile_micros(&mut shm_micros, 50);
        let shm_p95 = percentile_micros(&mut shm_micros, 95);
        let xget_p50 = percentile_micros(&mut xget_micros, 50);
        let xget_p95 = percentile_micros(&mut xget_micros, 95);
        let import_p50 = percentile_micros(&mut import_micros, 50);
        let import_p95 = percentile_micros(&mut import_micros, 95);
        assert!(
            shm_p95.saturating_mul(2) < import_p95,
            "MIT-SHM p95 ({shm_p95}us) must be less than half the ImageMagick p95 ({import_p95}us)"
        );
        println!(
            "CAPTURE_EVIDENCE {{\"display\":\"{}\",\"second_display\":\"{}\",\"restart_display\":\"{}\",\"fast_samples\":{},\"import_samples\":{},\"width\":{},\"height\":{},\"xshm_p50_us\":{},\"xshm_p95_us\":{},\"xgetimage_p50_us\":{},\"xgetimage_p95_us\":{},\"imagemagick_p50_us\":{},\"imagemagick_p95_us\":{},\"performance_bound\":\"xshm_p95_lt_half_imagemagick_p95\",\"pixel_equivalent\":true,\"imagemagick_equivalent\":true,\"resize_equivalent\":true,\"segment_reused\":true,\"detach_verified\":true,\"display_switch_verified\":true,\"server_restart_verified\":true}}",
            display,
            second_display,
            restart_display,
            REPEATS,
            IMPORT_REPEATS,
            W1,
            H1,
            shm_p50,
            shm_p95,
            xget_p50,
            xget_p95,
            import_p50,
            import_p95
        );

        let _ = fixture.conn.destroy_window(fixture.window);
        let _ = fixture.conn.flush();
        let _ = second_fixture.conn.destroy_window(second_fixture.window);
        let _ = second_fixture.conn.flush();
    }
}
