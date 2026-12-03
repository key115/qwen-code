//! Window screenshot via PrintWindow + GDI BitBlt on Windows.
//!
//! `PW_RENDERFULLCONTENT` (0x2) renders the window contents even if it is
//! occluded or off-screen for GDI-backed surfaces. The result is encoded as
//! base64 PNG in memory.
//!
//! ## UWP / DirectComposition fallback (CUA-542)
//!
//! `PrintWindow` doesn't capture DirectComposition-backed surfaces —
//! modern UWP / WinUI3 apps (Calculator, Photos, Settings, Win 11
//! Notepad) render directly to the GPU compositor and have no GDI back
//! buffer for `PrintWindow` to copy from. Result is an all-black image.
//!
//! When the PrintWindow result comes back mostly-black (sentinel for
//! that case), we fall back to a **screen-region BitBlt**: read the
//! window's on-screen bounds via `GetWindowRect`, BitBlt the matching
//! pixels off the desktop DC. This is the same approach the Windows
//! Snipping Tool's "Window" mode uses. Trade-off: only works when the
//! window is actually on-screen and not occluded by another window.
//! For our daemon-driven agent flow that's the common case anyway —
//! the daemon lives in the user's interactive session and the target
//! is typically a visible window the agent just launched.
//!
//! The full proper fix (Windows.Graphics.Capture, which works for
//! occluded / off-screen UWP windows too) is tracked separately on
//! CUA-542; the screen-region fallback covers the same common
//! ground at a fraction of the implementation cost.
//!
//! Windows で PrintWindow と GDI BitBlt を使ってウィンドウの画像を取得する。
//!
//! GDI を使う描画面では、`PW_RENDERFULLCONTENT`（0x2）により、
//! ウィンドウが隠れていても画面外にあっても内容を描画できる。
//! その結果をメモリ内で base64 PNG にエンコードする。
//!
//! ## UWP／DirectComposition の代替経路（CUA-542）
//!
//! `PrintWindow` は DirectComposition の描画面をキャプチャーできない。
//! 電卓、フォト、設定、Windows 11 のメモ帳など、最近の UWP
//! ／WinUI3 アプリは GPU コンポジターに直接描画し、`PrintWindow` が
//! コピーできる GDI のバックバッファーを持たないため、画像は真っ黒になる。
//!
//! PrintWindow の画像がほぼ黒一色（この状態の目印）なら、
//! 代わりに**画面の指定領域に対する BitBlt** を使う。
//! `GetWindowRect` でウィンドウの画面上の範囲を調べ、
//! デスクトップ DC の該当ピクセルを転送する。
//! Windows の Snipping Tool の「ウィンドウ」モードと
//! 同じ方式で、ウィンドウが実際に画面内にあり、ほかの
//! ウィンドウに隠れていないときだけ有効。デーモンはユーザーの
//! 対話セッションにあり、対象は通常エージェントが起動したばかりの
//! 表示中のウィンドウなので、多くの場合はこの条件を満たす。
//!
//! 隠れているか画面外にある UWP ウィンドウにも対応する
//! 本来の解決策 Windows.Graphics.Capture は CUA-542 で
//! 別途追跡している。画面領域を取得する代替経路なら、
//! 一般的な場合には大幅に少ない実装で対応できる。

// 【補足】このファイルの役割: Windows でウィンドウ／全画面のスクリーンショットを PNG で取得する。
// エージェント（LLM）が画面を「見る」ための入力を作る基盤で、主な呼び出し元は
// tools/impl_.rs（get_window_state / スクリーンショット系ツール）、recording_hooks.rs（操作記録）。
// ウィンドウのキャプチャーは、アプリの描画方式によって使える API が違うため、複数経路を順に試す:
//   - 通常の Win32 アプリ: PrintWindow（隠れていても取れる）
//   - XAML/UWP/WinUI3 アプリ、または PrintWindow が真っ黒: WGC（wgc.rs）→ 画面領域 BitBlt
//   - BitBlt で手前に別ウィンドウがあった場合は occluded=true を返し、呼び出し側で警告できるようにする
// 用語: DC（デバイスコンテキスト）= GDI の描画先ハンドル、BitBlt = DC 間のピクセル転送、
// DWM = Windows の画面合成エンジン、WGC = Windows.Graphics.Capture（合成後の画像を取得する新 API）。

use anyhow::{bail, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, RGBQUAD, SRCCOPY,
};
use windows::Win32::Graphics::Gdi::{GetWindowDC, ReleaseDC};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2u32);

/// After GetDIBits we have BGRA bytes from PrintWindow. If essentially every
/// pixel is fully-transparent black or fully-opaque black, treat the capture
/// as "PrintWindow didn't render this surface" and let the caller fall back
/// to the screen-region BitBlt path.
///
/// We sample sparsely (every 64th pixel) so the heuristic is cheap even on
/// 4K windows. The threshold is intentionally aggressive — UWP apps return
/// all-zeros bitmaps, not just dark frames — so legitimate dark UI doesn't
/// trip the fallback.
///
/// GetDIBits の後、PrintWindow の BGRA バイト列が得られる。
/// ほぼすべてのピクセルが完全に透明な黒か完全に不透明な黒なら、
/// PrintWindow がこの描画面を描けなかったとみなす。
/// 呼び出し元は画面領域の BitBlt に切り替えられる。
///
/// 4K のウィンドウでも低コストで判定できるよう、64 ピクセルおきに
/// サンプリングする。UWP アプリが返すのは単に暗いフレームでは
/// なく全ビットが 0 のビットマップなので、正しく描けた暗い UI を
/// 代替経路に回さないよう、しきい値を黒一色に近い側に設定している。
fn is_mostly_black_bgra(bgra: &[u8]) -> bool {
    if bgra.len() < 16 {
        return true;
    }
    let pixel_count = bgra.len() / 4;
    if pixel_count == 0 {
        return true;
    }
    // 【補足】画像サイズに関係なく約 1024 点だけ調べるよう間隔（stride）を決める。
    let stride = (pixel_count / 1024).max(1);
    let mut sampled = 0usize;
    let mut black = 0usize;
    for i in (0..pixel_count).step_by(stride) {
        let off = i * 4;
        // BGRA layout. We consider a pixel "black" when B+G+R == 0,
        // regardless of alpha — that's the all-zero pattern UWP /
        // DirectComposition leaves behind.
        // 並びは BGRA。アルファ値にかかわらず B+G+R == 0 の
        // ピクセルを黒とみなす。これは UWP／DirectComposition が
        // 残す全成分 0 のパターンに対応する。
        if bgra[off] == 0 && bgra[off + 1] == 0 && bgra[off + 2] == 0 {
            black += 1;
        }
        sampled += 1;
    }
    // > 99.5% of sampled pixels are black → treat as failed render.
    // サンプルの 99.5% を超えるピクセルが黒なら、描画失敗として扱う。
    sampled > 0 && (black * 200) >= (sampled * 199)
}

/// Probe whether `target` is currently obscured by some other window.
/// Samples `WindowFromPoint` at the target's center + four corners (insetting
/// 2 px from each corner so we don't catch invisible 1-px frame slop). If any
/// sample returns a window whose root ancestor isn't `target` itself, we
/// consider the target occluded. Used by the screen-region BitBlt path to
/// warn callers that the bitmap they're about to receive does NOT actually
/// show the target's pixels — it shows whatever's covering it. Without this
/// signal, the BitBlt result is silently misleading (see the regression
/// captured during the autonomous-test journal: a backgrounded Notepad
/// screenshot returned LibreOffice's pixels).
///
/// `target` がほかのウィンドウに隠れているかを調べる。
/// 対象の中心と四隅（不可視の1ピクセルの枠を
/// 拾わないよう2 px 内側）で `WindowFromPoint` を呼び、
/// いずれかの点でルートの祖先が `target` 以外なら
/// 隠れているとみなす。画面領域の BitBlt で
/// 渡すビットマップに、対象の代わりに手前の
/// ウィンドウが映る場合を知らせるために使う。
/// この通知がなければ結果を誤認する。
/// 自律テストの記録では、背面にあるメモ帳を
/// 撮った結果に LibreOffice が映る回帰があった。
unsafe fn target_is_obscured(target: HWND) -> bool {
    use windows::Win32::Foundation::{POINT, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetWindowRect, WindowFromPoint, GA_ROOT,
    };

    if target.0.is_null() {
        return false;
    }
    let mut rect = RECT::default();
    if GetWindowRect(target, &mut rect).is_err() {
        return false;
    }
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    if w <= 4 || h <= 4 {
        return false;
    }
    // 5 sample points: 4 corners (inset 2 px) + center.
    // サンプルは5点。2 px 内側の四隅と中心を使う。
    let pts: [(i32, i32); 5] = [
        (rect.left + 2, rect.top + 2),
        (rect.right - 3, rect.top + 2),
        (rect.left + 2, rect.bottom - 3),
        (rect.right - 3, rect.bottom - 3),
        ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2),
    ];
    let target_root = GetAncestor(target, GA_ROOT);
    let mut covered_samples = 0;
    for (x, y) in &pts {
        let p = POINT { x: *x, y: *y };
        let owner = WindowFromPoint(p);
        if owner.0.is_null() {
            continue;
        }
        let owner_root = GetAncestor(owner, GA_ROOT);
        if owner_root != target_root {
            covered_samples += 1;
        }
    }
    // Threshold of 2 of 5: a single corner being "covered" can be a layered
    // overlay (e.g. the cua-driver agent cursor) that's not actually opaque
    // over the content; we don't want to false-positive on that. Two or more
    // sample points missing means real content is being covered.
    // 5点中2点をしきい値にする。1点だけ隠れている場合は、
    // cua-driver のエージェントカーソルのように内容を
    // 隠さない重ね描きの可能性があり、誤検出を避けたい。
    // 2点以上で対象が見えなければ内容が実際に覆われているとみなす。
    covered_samples >= 2
}

/// Fallback capture path: BitBlt the desktop DC over the rectangle covered
/// by `hwnd`'s on-screen bounds. Works for UWP / WinUI3 / DirectComposition
/// surfaces that PrintWindow can't reach, as long as the window is on-screen
/// (the daemon's typical case — see module docs).
///
/// 代替のキャプチャー経路。`hwnd` の画面上の範囲を囲む矩形の
/// デスクトップ DC を BitBlt で転送する。ウィンドウが画面内に
/// あれば（デーモンでの一般的な場合。モジュールの説明を参照）、
/// PrintWindow が扱えない UWP／WinUI3／DirectComposition の面にも使える。
// 【補足】GDI の典型的な手順: 画面 DC 取得 → 互換メモリ DC とビットマップ作成 → SelectObject で
// ビットマップを DC に関連付け → BitBlt でコピー → GetDIBits で BGRA のバイト列に取り出す
// → 確保した GDI オブジェクトを逆順に解放。途中で失敗しても、そこまでに確保した分を解放してから
// bail!（エラーを返すマクロ）する。GDI ハンドルはプロセスごとの上限があるため、リークは致命的。
// 戻り値は (BGRA ピクセル列, 幅, 高さ)。
unsafe fn screenshot_via_screen_region(hwnd: HWND) -> Result<(Vec<u8>, i32, i32)> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

    let mut rect = RECT::default();
    GetWindowRect(hwnd, &mut rect)?;

    // Under Per-Monitor V2 DPI awareness, GetWindowRect already returns
    // PHYSICAL pixels (coordinate virtualization only applies to
    // DPI-unaware/system-aware processes), and BitBlt operates in physical
    // pixels too — use the rect as-is. Scaling by DPI/96 here would shift
    // and oversize the captured screen region (issue #1879).
    // Per-Monitor V2 の DPI 対応下では GetWindowRect はすでに
    // 物理ピクセルを返す。座標の仮想化は DPI 非対応または
    // システム DPI 対応のプロセスまでで、BitBlt も物理ピクセルで
    // 動くため矩形をそのまま使う。ここで DPI/96 を掛けると
    // 取得領域がずれ、余分に大きくなる（issue #1879）。
    let physical_left = rect.left;
    let physical_top = rect.top;

    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    if w <= 0 || h <= 0 {
        bail!("screen-region fallback: window has zero/negative bounds: {w}x{h}");
    }

    let screen_dc = GetDC(HWND(std::ptr::null_mut()));
    if screen_dc.is_invalid() {
        bail!("screen-region fallback: GetDC(NULL) returned an invalid desktop DC");
    }
    let mem_dc = CreateCompatibleDC(screen_dc);
    if mem_dc.is_invalid() {
        ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
        bail!("screen-region fallback: CreateCompatibleDC returned an invalid memory DC");
    }
    let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
    if bitmap.is_invalid() {
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
        bail!("screen-region fallback: CreateCompatibleBitmap returned an invalid bitmap");
    }
    let old_bitmap = SelectObject(mem_dc, bitmap);
    if old_bitmap.is_invalid() {
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
        bail!("screen-region fallback: SelectObject failed to select the capture bitmap");
    }

    // Copy from physical screen coords into our memory DC at (0, 0).
    // 物理画面の座標からメモリ DC の (0, 0) にコピーする。
    let blt_ok = BitBlt(
        mem_dc,
        0,
        0,
        w,
        h,
        screen_dc,
        physical_left,
        physical_top,
        SRCCOPY,
    );

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // top-down
            // 上から下への順に格納する。
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            biSizeImage: (w * h * 4) as u32,
            ..Default::default()
        },
        bmiColors: [RGBQUAD::default(); 1],
    };
    let pixel_count = (w * h) as usize;
    let mut pixels = vec![0u8; pixel_count * 4];
    let ok = GetDIBits(
        mem_dc,
        bitmap,
        0,
        h as u32,
        Some(pixels.as_mut_ptr() as *mut _),
        &mut bmi,
        DIB_RGB_COLORS,
    );

    SelectObject(mem_dc, old_bitmap);
    let _ = DeleteObject(bitmap);
    let _ = DeleteDC(mem_dc);
    ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);

    if blt_ok.is_err() {
        bail!("screen-region fallback: BitBlt failed: {:?}", blt_ok);
    }
    if ok == 0 {
        bail!("screen-region fallback: GetDIBits returned 0");
    }
    Ok((pixels, w, h))
}

/// Capture a window by HWND, returning raw PNG bytes.
///
/// HWND を指定してウィンドウをキャプチャーし、PNG の生バイト列を返す。
pub fn screenshot_window_bytes(hwnd: u64) -> Result<Vec<u8>> {
    screenshot_window_bytes_with_occlusion(hwnd).map(|(b, _)| b)
}

/// Capture a window by HWND. Returns `(png_bytes, occluded_flag)` — the
/// boolean is `true` when the capture had to fall through to the
/// screen-region BitBlt path AND another window was visibly covering the
/// target at sample time. In that case the bitmap reflects the COVERING
/// window's pixels, not the target's. Callers that surface the image to a
/// user / LLM should attach an explicit warning. See `target_is_obscured`
/// for the sampling heuristic.
///
/// HWND でウィンドウをキャプチャーし、`(png_bytes, occluded_flag)` を
/// 返す。画面領域の BitBlt にフォールバックし、
/// かつサンプリング時に別のウィンドウが対象に重なっていた場合
/// は `true` になる。このビットマップには手前の
/// ウィンドウのピクセルが入るので、ユーザーや LLM に
/// 画像を見せる呼び出し元は明示的に注意を添えること。
/// サンプリングの判定方法は `target_is_obscured` を参照。
// 【補足】外側のフォールバック。内部の unsafe 版（PrintWindow 中心の経路）が失敗したら:
// 1. 最小化ウィンドウのエラーはそのまま返す（他の経路でも撮れないため）
// 2. WGC を試す（成功時は occluded=false。WGC は隠れていても対象自身の画素を取れる）
// 3. 画面領域 BitBlt を試し、手前に別ウィンドウがあるかも判定して返す
// 全経路が失敗したら、最初のエラーに各経路の失敗理由を context として付けて返す。
pub fn screenshot_window_bytes_with_occlusion(hwnd: u64) -> Result<(Vec<u8>, bool)> {
    match unsafe { screenshot_window_bytes_with_occlusion_unsafe(hwnd) } {
        Ok(capture) => Ok(capture),
        Err(primary_error) => {
            if primary_error.to_string().contains("minimized window") {
                return Err(primary_error);
            }
            // A freshly restored DirectComposition window can temporarily have
            // no usable GDI surface even though DWM is already rendering it.
            // WGC reads the compositor-owned frame and is therefore the right
            // first fallback for this class of capture failure.
            // 復元直後の DirectComposition ウィンドウでは、DWM が
            // すでに描画していても、一時的に使用可能な GDI 面が
            // ないことがある。この種類の失敗では、コンポジターの
            // フレームを読む WGC が最初の代替経路に適している。
            match crate::wgc::screenshot_window_via_wgc(hwnd) {
                Ok((pixels, width, height)) => Ok((
                    cua_driver_core::image_utils::encode_bgra_to_png(&pixels, width, height)?,
                    false,
                )),
                Err(wgc_error) => {
                    // Headless/virtualized Windows sessions can expose DWM but
                    // no WGC-compatible hardware device. Once a window is
                    // visible, a desktop-region crop remains a truthful final
                    // fallback; report whether another window covered it.
                    // ヘッドレスまたは仮想の Windows セッションでは、DWM は
                    // 使用できても WGC に対応するハードウェアデバイスがない場合がある。
                    // ウィンドウが表示されていれば、デスクトップの該当領域を切り取るの
                    // が最後の代替経路になる。別のウィンドウが重なっているかも報告する。
                    let target = HWND(hwnd as *mut _);
                    let occluded = unsafe { target_is_obscured(target) };
                    match unsafe { screenshot_via_screen_region(target) } {
                        Ok((pixels, width, height)) => Ok((
                            cua_driver_core::image_utils::encode_bgra_to_png(
                                &pixels,
                                width as u32,
                                height as u32,
                            )?,
                            occluded,
                        )),
                        Err(screen_error) => Err(primary_error.context(format!(
                            "Windows.Graphics.Capture fallback failed: {wgc_error}; \
                             desktop-region fallback failed: {screen_error}"
                        ))),
                    }
                }
            }
        }
    }
}

/// Capture a window by HWND, returning (base64_png, width, height).
///
/// HWND でウィンドウをキャプチャーし、(base64_png, width, height) を返す。
pub fn screenshot_window(hwnd: u64) -> Result<(String, u32, u32)> {
    let png_bytes = screenshot_window_bytes(hwnd)?;
    // 【補足】PNG はシグネチャー 8 バイト + IHDR チャンクのヘッダー 8 バイトの後に、
    // 幅（16〜19 バイト目）と高さ（20〜23 バイト目）がビッグエンディアンで並ぶ。それを直接読む。
    let (w, h) = {
        if png_bytes.len() < 24 {
            bail!("PNG too small");
        }
        let w = u32::from_be_bytes([png_bytes[16], png_bytes[17], png_bytes[18], png_bytes[19]]);
        let h = u32::from_be_bytes([png_bytes[20], png_bytes[21], png_bytes[22], png_bytes[23]]);
        (w, h)
    };
    Ok((BASE64.encode(&png_bytes), w, h))
}

// 【補足】ウィンドウキャプチャーの主経路。処理順:
// 1. 最小化ウィンドウなら即エラー（真っ黒な画像を返して LLM を混乱させないため）
// 2. XAML/UWP ホストなら WGC → 画面領域 BitBlt を先に試す
// 3. PrintWindow（PW_RENDERFULLCONTENT）でウィンドウ全体を描画させる（失敗時は BitBlt）
// 4. DWM の可視フレーム（影や不可視のリサイズ枠を除いた範囲）に合わせて切り抜く
// 5. 結果がほぼ真っ黒なら WGC → 画面領域 BitBlt に切り替える
// 6. 最後は PrintWindow の結果をそのまま PNG にして返す（occluded=false）
unsafe fn screenshot_window_bytes_with_occlusion_unsafe(hwnd: u64) -> Result<(Vec<u8>, bool)> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic};

    let hwnd_raw = hwnd;
    let hwnd = HWND(hwnd as *mut _);

    // Bail loudly on minimized (iconic) windows BEFORE attempting any
    // capture path. On Windows, `GetWindowRect` on an iconic HWND returns
    // the off-screen "iconic position" (typically `(-32000, -32000,
    // -31840, -31972)` i.e. w=160, h=28, both positive) and `PrintWindow`
    // paints nothing into the bitmap. The result is a heavily-compressed
    // all-black ~28x160 PNG (~300 bytes) that an upstream agent can't tell
    // apart from a real "blank screen" capture — wasting model turns
    // retrying against a window that's literally minimized to the taskbar.
    //
    // The WGC sibling path at `wgc.rs:58` already short-circuits this case;
    // the GDI/PrintWindow fallback below + the screen-region BitBlt fallback
    // both happily produced the degenerate PNG. Guarding here covers both
    // and matches the WGC error shape so callers can `list_windows` and
    // restore the window before retrying.
    // 最小化状態のウィンドウは、どのキャプチャーも試す**前に**明示的なエラーに
    // する。Windows では最小化済み HWND に対する `GetWindowRect` は
    // 画面外のアイコン位置（通常は `(-32000, -32000, -31840, -31972)`、
    // 幅 160、高さ 28 でいずれも正）を返し、`PrintWindow` は
    // 何も描画しない。その結果、強く圧縮された約 28×160 の
    // 真っ黒な PNG（約300バイト）になり、上位エージェントは
    // 実際に何も映らない画面と区別できない。タスクバーに最小化し
    // ているだけのウィンドウに何ターンも再試行してしまう。
    //
    // 別の WGC 経路では `wgc.rs:58` ですでにこの場合を除外して
    // いるが、下の GDI／PrintWindow と画面領域の BitBlt はどちらも
    // この不適切な PNG を返していた。ここで両方をまとめて防ぎ、
    // WGC と同じ形式のエラーにすると、呼び出し元は `list_windows` で
    // 確認してウィンドウを復元してから再試行できる。
    if IsIconic(hwnd).as_bool() {
        bail!(
            "cannot capture minimized window 0x{hwnd_raw:x}: it has no \
             rendered content. Call bring_to_front with this window_id to \
             restore it first. The PrintWindow GDI path and the screen-region \
             BitBlt fallback both return an all-black bitmap for iconic \
             windows."
        );
    }

    // CUA-542 routing: for known XAML / WinUI3 / UWP targets, the
    // PrintWindow GDI path returns black (DirectComposition isn't in
    // the GDI back-buffer). We try Windows.Graphics.Capture (WGC)
    // first — that's the only API that returns the target's actual
    // composited pixels even when it's occluded by another window
    // (the Calculator-behind-terminal regression captured in the
    // autonomous-test journal). On older Windows / GPU stalls / cloaked
    // windows WGC may fail; fall back to the screen-region BitBlt
    // path, then to PrintWindow as a last resort.
    // CUA-542 の経路選択。既知の XAML／WinUI3／UWP アプリは、
    // DirectComposition の画像が GDI バックバッファーに
    // ないため PrintWindow では黒くなる。
    // まず Windows.Graphics.Capture（WGC）を試す。対象がほかの
    // ウィンドウに隠れていても合成済みの実ピクセルを返せるの
    // は WGC だけである（自律テストに記録した、ターミナルの
    // 背後にある電卓の回帰）。古い Windows、GPU の停止、
    // 不可視化されたウィンドウでは WGC が失敗することがある。
    // その場合は画面領域の BitBlt、最後に PrintWindow を試す。
    if crate::input::is_xaml_host_hwnd(hwnd_raw) {
        match crate::wgc::screenshot_window_via_wgc(hwnd_raw) {
            Ok((pixels, w, h)) => {
                return Ok((
                    cua_driver_core::image_utils::encode_bgra_to_png(&pixels, w, h)?,
                    false, // WGC reads target's own pixels — never occluded by definition
                           // WGC は対象自身のピクセルを読むので、手前のウィンドウは映り込まない。
                ));
            }
            Err(e) => {
                tracing::warn!(
                    target: "cua-driver",
                    "screenshot: WGC failed for XAML target hwnd 0x{hwnd_raw:x}: {e}; \
                     falling back to screen-region BitBlt (may be occluded)."
                );
            }
        }
        let occluded = target_is_obscured(hwnd);
        match screenshot_via_screen_region(hwnd) {
            Ok((pixels, w, h)) => {
                return Ok((
                    cua_driver_core::image_utils::encode_bgra_to_png(&pixels, w as u32, h as u32)?,
                    occluded,
                ));
            }
            Err(e) => {
                // Screen-region failed — fall through and try PrintWindow as a
                // last resort so the caller at least gets *something*.
                // 画面領域の取得も失敗したので、少なくとも何らかの
                // 画像を返せるよう最後に PrintWindow を試す。
                tracing::warn!(
                    target: "cua-driver",
                    "screenshot: XAML target screen-region path failed: {e}; \
                     falling back to PrintWindow (likely all-black)."
                );
            }
        }
    }

    // Size the capture buffer to the WHOLE window (GetWindowRect), not
    // just the client area (GetClientRect). PrintWindow draws the entire
    // window at 1:1 starting at (0,0) — if the buffer is sized to the
    // client area only, anything in the non-client region clips. The
    // surprising case is VCL/SAL dialogs (LibreOffice's "Document
    // Recovery", any of its Confirmation modals): VCL puts the bottom
    // button strip OUTSIDE the standard Win32 client area, so a
    // client-sized buffer loses the Save/Cancel/OK row at the bottom.
    // Window-sized buffer captures title bar + body + non-client trim
    // correctly.
    //
    // Under Per-Monitor V2 DPI awareness, GetWindowRect returns PHYSICAL
    // pixels — the same unit GetWindowDC and PrintWindow/BitBlt work in.
    // Use the dimensions as-is; scaling by DPI/96 would allocate an
    // oversized bitmap with the content in its top-left corner and a
    // black margin around it (issue #1879). It also kept the
    // DWMWA_EXTENDED_FRAME_BOUNDS crop below (physical pixels) from
    // matching the bitmap.
    // バッファーはクライアント領域（GetClientRect）だけ
    // でなくウィンドウ全体（GetWindowRect）の寸法で
    // 確保する。PrintWindow は (0,0) からウィンドウ全体を
    // 等倍で描くので、クライアント領域分だけ
    // では外側が切れる。たとえば LibreOffice の
    // 「Document Recovery」や確認用の VCL／SAL ダイアログは、
    // 下のボタン列を Win32 のクライアント領域外に置く。
    // クライアント領域だけを撮ると Save／Cancel／OK の
    // 行が欠ける。全体を確保すればタイトルバー、
    // 本文、非クライアント領域の外枠まで正しく収まる。
    //
    // Per-Monitor V2 の DPI 対応下では GetWindowRect は
    // 物理ピクセルを返し、GetWindowDC と PrintWindow
    // ／BitBlt も同じ単位を使うので寸法はそのまま使う。
    // DPI/96 倍するとビットマップが過大になり、左上の
    // 内容の周囲に黒い余白が生じる（issue #1879）。
    // 後段の DWMWA_EXTENDED_FRAME_BOUNDS による
    // 物理ピクセルの切り抜き位置ともずれていた。
    let mut win_rect = RECT::default();
    GetWindowRect(hwnd, &mut win_rect)?;
    let w = win_rect.right - win_rect.left;
    let h = win_rect.bottom - win_rect.top;
    if w <= 0 || h <= 0 {
        bail!("Window has zero/negative size: {}x{}", w, h);
    }

    let screen_dc = GetWindowDC(hwnd);
    let mem_dc = CreateCompatibleDC(screen_dc);
    let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
    let old_bitmap = SelectObject(mem_dc, bitmap);

    let pw_ok = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT);
    if !pw_ok.as_bool() {
        BitBlt(mem_dc, 0, 0, w, h, screen_dc, 0, 0, SRCCOPY)?;
    }

    // Compute the DWM-extended-frame bounds. On Win10+ the OS draws an
    // invisible drop-shadow margin around every top-level window that
    // GetWindowRect counts in its dimensions but PrintWindow does NOT
    // actually paint into — leaving a black trim around the body in the
    // captured bitmap (except the title bar, which spans the full width
    // and so doesn't pick up the artifact). DWMWA_EXTENDED_FRAME_BOUNDS
    // returns the rectangle WITHOUT the shadow margin. We compute the
    // offsets relative to GetWindowRect and crop the bitmap below.
    //
    // Best-effort: if the DWM call fails (e.g. very old Windows, hooked
    // by some shell extension), we keep the full-window bitmap as-is —
    // user sees a small dark border but no clipping.
    // DWM の拡張フレームの境界を求める。
    // Windows 10 以降ではトップレベルウィンドウの影用の
    // 見えない余白を GetWindowRect の寸法に含めるが、
    // PrintWindow はそこに描画しない。このため、
    // 全幅を占めるタイトルバーを除き、画像の本文の周囲に
    // 黒い縁が残る。DWMWA_EXTENDED_FRAME_BOUNDS は影の
    // 余白を含まない矩形を返すので、GetWindowRect から
    // の差を求め、後でビットマップを切り抜く。
    //
    // 古い Windows やシェル拡張によるフックなどで DWM の呼び出し
    // に失敗した場合は、最善策としてウィンドウ全体のビットマップを
    // そのまま使う。小さな暗い縁は見えるが、内容は欠けない。
    let dwm_rect: Option<RECT> = {
        use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
        let mut r = RECT::default();
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut _ as *mut _,
            std::mem::size_of::<RECT>() as u32,
        );
        hr.ok().map(|_| r)
    };

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            biSizeImage: (w * h * 4) as u32,
            ..Default::default()
        },
        bmiColors: [RGBQUAD::default(); 1],
    };

    let pixel_count = (w * h) as usize;
    let mut pixels = vec![0u8; pixel_count * 4];
    let ok = GetDIBits(
        mem_dc,
        bitmap,
        0,
        h as u32,
        Some(pixels.as_mut_ptr() as *mut _),
        &mut bmi,
        DIB_RGB_COLORS,
    );

    SelectObject(mem_dc, old_bitmap);
    let _ = DeleteObject(bitmap);
    let _ = DeleteDC(mem_dc);
    ReleaseDC(hwnd, screen_dc);

    if ok == 0 {
        bail!("GetDIBits returned 0");
    }

    // Crop the bitmap to the DWM extended-frame bounds (computed above)
    // to remove the invisible-shadow margin PrintWindow doesn't paint.
    // Skipped on the DWM-failed branch — caller sees a thin dark trim
    // around the body but the body itself is intact.
    //
    // INSET: DWMWA_EXTENDED_FRAME_BOUNDS reports the rect WITHOUT the
    // invisible shadow margin, but Win11 dialogs paint a 1-2 px dark
    // stroke at the rounded-corner edge that ends up at the very edge
    // of the DWM-extended-frame rect. The visual artifact is a thin
    // black hairline along (typically) the bottom or right edge of the
    // captured bitmap. A 1-px inset on each side removes the hairline
    // without losing actual UI content — anything that close to the
    // edge is window-frame chrome, not content.
    // 先に求めた DWM の拡張フレーム境界でビットマップを
    // 切り抜き、PrintWindow が描画しない不可視の影の
    // 余白を除く。DWM に失敗した経路では切り抜かず、
    // 本文の周囲に細い暗い縁が出るが、本文自体はすべて残る。
    //
    // 内側への調整。DWMWA_EXTENDED_FRAME_BOUNDS の
    // 矩形は不可視の影の余白を含まないが、Windows 11 の
    // ダイアログでは丸い角に沿って 1～2 px の
    // 暗い線を描くため、その線が矩形の端に重なる。
    // その結果、キャプチャーの主に下端や右端に
    // 細い黒線が出る。各辺を 1 px 内側に寄せれば、
    // 実際の UI の内容を失わずに線を消せる。そこまで
    // 端にあるのは内容ではなくウィンドウ枠である。
    const DWM_CROP_INSET_PX: i32 = 1;
    let (pixels, w, h) = if let Some(dwm) = dwm_rect {
        let off_x = (dwm.left - win_rect.left) as i32 + DWM_CROP_INSET_PX;
        let off_y = (dwm.top - win_rect.top) as i32 + DWM_CROP_INSET_PX;
        let crop_w = (dwm.right - dwm.left) as i32 - 2 * DWM_CROP_INSET_PX;
        let crop_h = (dwm.bottom - dwm.top) as i32 - 2 * DWM_CROP_INSET_PX;
        if off_x >= 0
            && off_y >= 0
            && crop_w > 0
            && crop_h > 0
            && off_x + crop_w <= w
            && off_y + crop_h <= h
        {
            let stride_full = (w * 4) as usize;
            let stride_crop = (crop_w * 4) as usize;
            let mut cropped = vec![0u8; (crop_w * crop_h * 4) as usize];
            for row in 0..crop_h as usize {
                let src_row = (off_y as usize + row) * stride_full + (off_x as usize) * 4;
                let dst_row = row * stride_crop;
                cropped[dst_row..dst_row + stride_crop]
                    .copy_from_slice(&pixels[src_row..src_row + stride_crop]);
            }
            (cropped, crop_w, crop_h)
        } else {
            (pixels, w, h)
        }
    } else {
        (pixels, w, h)
    };

    // CUA-542: detect the all-black bitmap PrintWindow returns for
    // DirectComposition-backed UWP / WinUI3 surfaces. Recovery order:
    //   1. WGC (occlusion-immune; works for UWP).
    //   2. Screen-region BitBlt (works when target is on-screen and
    //      not covered).
    // The WGC-first ordering covers backgrounded UWP targets the
    // screen-region path mishandles (returns covering window's pixels).
    // CUA-542。DirectComposition ベースの UWP／WinUI3 で PrintWindow が
    // 返す真っ黒なビットマップを検出する。次の順で回復を試す。
    //   1. WGC（手前のウィンドウの影響を受けず、UWP にも対応）。
    //   2. 画面領域の BitBlt（対象が画面内で
    // 隠れていなければ機能する）。WGC を先に
    // 使うと、画面領域の取得では手前のウィンドウが
    // 映ってしまう背面の UWP ウィンドウも扱える。
    if is_mostly_black_bgra(&pixels) {
        match crate::wgc::screenshot_window_via_wgc(hwnd_raw) {
            Ok((alt_pixels, w, h)) => {
                return Ok((
                    cua_driver_core::image_utils::encode_bgra_to_png(&alt_pixels, w, h)?,
                    false,
                ));
            }
            Err(e) => {
                tracing::warn!(
                    target: "cua-driver",
                    "screenshot: PrintWindow returned black AND WGC failed for hwnd 0x{hwnd_raw:x}: {e}; \
                     trying screen-region BitBlt next."
                );
            }
        }
        let occluded = target_is_obscured(hwnd);
        match screenshot_via_screen_region(hwnd) {
            Ok((alt_pixels, alt_w, alt_h)) => {
                return Ok((
                    cua_driver_core::image_utils::encode_bgra_to_png(
                        &alt_pixels,
                        alt_w as u32,
                        alt_h as u32,
                    )?,
                    occluded,
                ));
            }
            Err(e) => {
                // Screen-region path failed too — return the (black) PrintWindow
                // result with an explanatory log rather than erroring outright.
                // Caller still gets an image; the fact that it's black is now
                // visible in the bytes themselves.
                // 画面領域の経路も失敗した場合は、エラーで終えず、
                // 理由をログに残して PrintWindow の黒い結果を
                // 返す。呼び出し元は画像を受け取り、その
                // バイト列自体から黒一色であることを確認できる。
                tracing::warn!(
                    target: "cua-driver",
                    "screenshot: PrintWindow returned a mostly-black bitmap (UWP / \
                     DirectComposition target?); screen-region fallback failed: {e}"
                );
            }
        }
    }

    // BGRA → PNG via the shared `image_utils::encode_bgra_to_png`
    // helper (extracted from this file 2026-05; was a hand-rolled
    // uncompressed-PNG path that produced ~5x larger output. The
    // `image` crate's encoder is already a workspace dep so the
    // smaller output is free).
    // PrintWindow itself reads from the target's own DC, so the bitmap
    // we return here is the target's pixels even when occluded — no
    // occluded warning needed on this path.
    // BGRA から PNG への変換は共通の `image_utils::encode_bgra_to_png` を
    // 使う。2026年5月にこのファイルから切り出すまでは
    // 自前の無圧縮 PNG を使い、出力は約5倍に膨らんでいた。
    // `image` クレートのエンコーダーはすでにワークスペースに
    // あるため、依存関係を増やさず小さくできる。
    // PrintWindow 自体は対象自身の DC から読むので、
    // 遮蔽されてもこの経路で得るのは対象の
    // ピクセルであり、遮蔽の注意を付ける必要はない。
    Ok((
        cua_driver_core::image_utils::encode_bgra_to_png(&pixels, w as u32, h as u32)?,
        false,
    ))
}

// NOTE: previously this module carried a hand-rolled
// `write_uncompressed_png` + `write_png_chunk` + `zlib_store` +
// `adler32` + `crc32_ieee` (~110 lines) plus a local
// `encode_bgra_to_png` that used them. All of that is replaced by
// `cua_driver_core::image_utils::encode_bgra_to_png` which goes through
// the `image` crate's PNG encoder — already a workspace dep,
// produces ~5x smaller files than the uncompressed-store path.
//
// Same extraction applies to the four pub helpers below
// (`png_bytes_to_jpeg`, `resize_png_if_needed`, `crosshair_png_bytes`,
// `png_dimensions_pub`). They're now thin re-exports of the shared
// `cua_driver_core::image_utils::*` so all three platform crates call the
// same code. See `CUA_DRIVER_RS_DEDUP_AUDIT.md` for the full audit.
// 従来このモジュールには、自作の `write_uncompressed_png`、
// `write_png_chunk`、`zlib_store`、`adler32`、
// `crc32_ieee`（計約110行）と、それらを
// 使うローカルの `encode_bgra_to_png` があった。
// 現在は `cua_driver_core::image_utils::encode_bgra_to_png` に
// 置き換え、すでにワークスペースにある `image` クレートで PNG を
// エンコードする。無圧縮の経路よりファイルサイズは約5分の1になる。
//
// 下の4つの公開補助関数（`png_bytes_to_jpeg`、`resize_png_if_needed`、
// `crosshair_png_bytes`、`png_dimensions_pub`）も同様に切り出し
// た。共通の `cua_driver_core::image_utils::*` を再公開する
// だけにし、3つのプラットフォームのクレートが同じコードを
// 使う。調査全体は `CUA_DRIVER_RS_DEDUP_AUDIT.md` を参照。

/// Capture the primary display (full screen), returning raw PNG bytes.
///
/// プライマリーディスプレイの全画面をキャプチャーし、PNG の生バイト列を返す。
pub fn screenshot_display_bytes() -> Result<Vec<u8>> {
    screenshot_display_bytes_with(|memory, screen, width, height| unsafe {
        BitBlt(memory, 0, 0, width, height, screen, 0, 0, SRCCOPY)
    })
}

// 【補足】全画面キャプチャーの本体。コピー処理（BitBlt）をクロージャ引数 `copy` で受け取るのは、
// テストで「コピーだけ失敗させる」処理を差し込み、失敗時にも GDI リソースが解放されることを
// 検証するため（依存性注入の一種。本番は screenshot_display_bytes() が本物の BitBlt を渡す）。
// `impl FnOnce(...)` は「一度だけ呼べる関数オブジェクト」を受け取るジェネリック引数（Java の関数型インターフェースに近い）。
fn screenshot_display_bytes_with(
    copy: impl FnOnce(
        windows::Win32::Graphics::Gdi::HDC,
        windows::Win32::Graphics::Gdi::HDC,
        i32,
        i32,
    ) -> windows::core::Result<()>,
) -> Result<Vec<u8>> {
    unsafe {
        use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
        // Under Per-Monitor V2 DPI awareness, GetSystemMetrics returns
        // PHYSICAL pixels — the same unit BitBlt captures in. Scaling by
        // DPI/96 would allocate an oversized bitmap with black margins
        // (issue #1879).
        // Per-Monitor V2 の DPI 対応下では GetSystemMetrics は
        // 物理ピクセルを返し、BitBlt も同じ単位で
        // キャプチャーする。DPI/96 倍すると黒い余白の
        // ある過大なビットマップを確保してしまう（issue #1879）。
        let w = GetSystemMetrics(SM_CXSCREEN);
        let h = GetSystemMetrics(SM_CYSCREEN);
        if w <= 0 || h <= 0 {
            bail!("Could not get screen metrics");
        }
        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            bail!("GetDC(NULL) returned an invalid desktop DC");
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            ReleaseDC(HWND::default(), screen_dc);
            bail!("CreateCompatibleDC returned an invalid memory DC");
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
        if bitmap.is_invalid() {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND::default(), screen_dc);
            bail!("CreateCompatibleBitmap returned an invalid bitmap");
        }
        let old_bitmap = SelectObject(mem_dc, bitmap);
        if old_bitmap.is_invalid() {
            let _ = DeleteObject(bitmap);
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND::default(), screen_dc);
            bail!("SelectObject failed to select the capture bitmap");
        }
        let blt_result = copy(mem_dc, screen_dc, w, h);
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: (w * h * 4) as u32,
                ..Default::default()
            },
            bmiColors: [RGBQUAD::default(); 1],
        };
        let mut pixels = vec![0u8; (w * h * 4) as usize];
        let ok = GetDIBits(
            mem_dc,
            bitmap,
            0,
            h as u32,
            Some(pixels.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        SelectObject(mem_dc, old_bitmap);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND::default(), screen_dc);
        if let Err(error) = blt_result {
            bail!("desktop capture: BitBlt failed: {error}");
        }
        if ok == 0 {
            bail!("GetDIBits returned 0");
        }
        cua_driver_core::image_utils::encode_bgra_to_png(&pixels, w as u32, h as u32)
    }
}

/// Capture primary display, returning (base64_png, width, height).
///
/// プライマリーディスプレイをキャプチャーし、(base64_png, width, height) を返す。
pub fn screenshot_display() -> Result<(String, u32, u32)> {
    let png_bytes = screenshot_display_bytes()?;
    let (w, h) = cua_driver_core::image_utils::png_dimensions(&png_bytes)?;
    Ok((BASE64.encode(&png_bytes), w, h))
}

// PNG/JPEG/resize/crosshair helpers — re-exports of the shared
// `cua_driver_core::image_utils` module. The previous file-local copies were
// near-identical to the macOS and Linux versions; the dedup-audit
// (2026-05) moved them all to one place.
// PNG、JPEG、縮小、十字マーカーの補助関数。
// 共通モジュール `cua_driver_core::image_utils` から再公開する。
// 従来のファイル内の実装が macOS 版および Linux 版と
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

/// Parse width and height from a PNG IHDR chunk.
///
/// Suffixed `_pub` because an older private `png_dimensions` predated
/// the `_pub` export; the public alias is what callers use today.
///
/// PNG の IHDR チャンクから幅と高さを読み取る。
///
/// 従来の非公開 `png_dimensions` が先にあり、後から公開する
/// とき `_pub` を付けた。現在、呼び出し元はこの `_pub` の公開名を使う。
pub fn png_dimensions_pub(data: &[u8]) -> Result<(u32, u32)> {
    cua_driver_core::image_utils::png_dimensions(data)
}

#[cfg(test)]
mod capture_resource_tests {
    use super::*;

    // 【補足】全画面キャプチャーのコピー段階が失敗しても GDI オブジェクトがリークしないことを検証する。
    // 仕組み:
    // 1. 環境変数 QWEN_CUA_CAPTURE_RESOURCE_TEST が無ければ、自分自身のテストバイナリを
    //    このテストだけ実行する子プロセスとして起動し、その成否を確認して終わる
    //    （GDI オブジェクト数はプロセス単位で数えるため、他の並列テストの影響を受けない別プロセスで測る）
    // 2. 子プロセス側では、失敗する copy を注入して 1 回ウォームアップ（初回だけの確保を除外）し、
    //    GetGuiResources で GDI オブジェクト数を測ってから 3 回失敗させ、数が増えていないことを確認する
    #[test]
    fn failed_desktop_copy_releases_gdi_resources() {
        const CHILD: &str = "QWEN_CUA_CAPTURE_RESOURCE_TEST";
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "capture::capture_resource_tests::failed_desktop_copy_releases_gdi_resources",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
            return;
        }
        use windows::Win32::System::Threading::{
            GetCurrentProcess, GetGuiResources, GR_GDIOBJECTS,
        };
        let fail_copy = || {
            let called = std::cell::Cell::new(false);
            let error = screenshot_display_bytes_with(|_, _, _, _| {
                called.set(true);
                Err(windows::core::Error::from_hresult(
                    windows::Win32::Foundation::E_FAIL,
                ))
            })
            .unwrap_err();
            assert!(called.get(), "GDI allocation did not reach copy: {error}");
            assert!(error.to_string().contains("BitBlt failed"));
        };
        fail_copy();
        let before = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        for _ in 0..3 {
            fail_copy();
        }
        let after = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        assert_eq!(after, before, "failed capture leaked GDI handles");
    }
}
