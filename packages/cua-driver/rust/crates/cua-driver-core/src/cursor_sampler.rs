//! Cross-platform cursor-position sampler. Runs on a dedicated thread
//! during recording, polls the OS for the current mouse position every
//! ~33 ms (≈30 Hz to match the video framerate), and writes one
//! `{t_ms, x, y}` JSON object per line to `<output_dir>/cursor.jsonl`.
//!
//! Reference: `packages/cua-driver/swift/Sources/CuaDriverCore/Recording/CursorSampler.swift`
//!
//! Per-platform polling:
//! - **Windows:** `GetCursorPos` (returns physical screen coords)
//! - **macOS:** `CGEventCreate` + `CGEventGetLocation`
//! - **Linux X11:** `XQueryPointer` against the root window
//! - **Linux Wayland:** no portable API exists; sampler runs but logs
//!   no samples — the resulting cursor.jsonl is empty and the zoom
//!   renderer falls back to the click-point-only path.
//!
//! 複数の OS で使えるカーソル位置のサンプラー。録画中は専用スレッドが
//! 約 33 ms ごとに OS に現在のマウス位置を問い合わせる（映像の
//! フレームレートに合わせて約 30 Hz）。`<output_dir>/cursor.jsonl` に
//! 1 行につき一つ、`{t_ms, x, y}` 形式の JSON オブジェクトを書き込む。
//!
//! 参照実装は `packages/cua-driver/swift/Sources/CuaDriverCore/Recording/CursorSampler.swift`。
//!
//! 各プラットフォームでの位置の取得方法。
//! - **Windows** は `GetCursorPos` を使い、物理画面座標を返す。
//! - **macOS** は `CGEventCreate` と `CGEventGetLocation` を組み合わせる。
//! - **Linux X11** はルートウィンドウに対して `XQueryPointer` を呼ぶ。
//! - **Linux Wayland** には共通の API がないため、サンプラーは
//! 動作するが位置を記録しない。cursor.jsonl は空になり、
//! ズームの描画はクリック位置だけを使う方式に切り替わる。

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

// 【補足】このファイルの役割:
// 画面録画中にマウスカーソルの位置を定期的に記録し、後で録画動画を「カーソルに追従してズーム」
// する描画処理の入力（cursor.jsonl）を作る。
// 呼び出し元は crates/cua-driver-core/src/recording.rs（録画開始時に CursorSampler::start()）。
// 仕組み: 専用 OS スレッド（Java の Thread 相当）がループで位置を取得してファイルへ書き、
// 停止は共有フラグ（AtomicBool）で伝える。スレッドの戻り値（書いた件数）は join で受け取る。
// 出力例（1 行 1 件）: {"t_ms":1234.000,"x":512.50,"y":300.00}

/// Sampling rate in Hz. 30 matches the video framerate, so the
/// per-frame zoom curve can resolve cursor position at frame
/// granularity without interpolation noise.
///
/// サンプリング周波数（Hz）。30 は映像のフレームレートに
/// 一致するため、フレームごとのズーム曲線が
/// 補間ノイズなしにカーソル位置を求められる。
pub const SAMPLE_RATE_HZ: u32 = 30;

/// One running cursor sampler. Drop or `stop()` to terminate.
///
/// 実行中のカーソルサンプラー。破棄するか `stop()` を呼ぶと終了する。
// 【補足】フィールドの役割:
// - handle: サンプリングスレッドのハンドル（JoinHandle、Java の Thread 参照に近い）。
//   stop()/Drop で take() して二重 join を防ぐため Option にしている。
// - stop_flag: スレッドへ停止を伝えるフラグ。Arc で呼び出し側とスレッドが共有する。
// - output_path: 書き込み先 cursor.jsonl のパス（output_path() で参照用に公開）。
pub struct CursorSampler {
    handle: Option<JoinHandle<usize>>,
    stop_flag: Arc<AtomicBool>,
    output_path: PathBuf,
}

impl CursorSampler {
    /// Start sampling. Writes JSON-line records to `output_path` from a
    /// background thread. `session_start` is used as the time anchor —
    /// `t_ms` in each sample is `(now - session_start).as_millis()`.
    ///
    /// バックグラウンドスレッドでサンプリングを開始し、`output_path` に 1
    /// 行 1 件の JSON レコードを書き込む。時間の基準は `session_start` で、
    /// 各サンプルの `t_ms` は `(now - session_start).as_millis()` となる。
    pub fn start(output_path: PathBuf, session_start: Instant) -> std::io::Result<Self> {
        // 【補足】ファイル作成はスレッド起動前に行い、失敗（権限不足など）を呼び出し元へ
        // io::Result のエラーとして即座に返す。`move` クロージャで file/フラグ等の所有権を
        // スレッドへ移す。ループは停止フラグが立つまで約 33ms 間隔で位置取得→1 行書き込みを繰り返す。
        // 位置が取れない（None）回は書かずに次へ進む。書き込みエラーは `let _ =` で無視する。
        let file = File::create(&output_path)?;
        let stop_flag = Arc::new(AtomicBool::new(false));
        let flag_for_thread = stop_flag.clone();
        let path_for_thread = output_path.clone();
        let handle = std::thread::spawn(move || {
            let mut writer = BufWriter::new(file);
            let interval = Duration::from_millis(1000 / SAMPLE_RATE_HZ as u64);
            let mut count = 0usize;
            while !flag_for_thread.load(Ordering::Relaxed) {
                if let Some((x, y)) = sample_cursor() {
                    let t_ms = session_start.elapsed().as_millis() as f64;
                    // Write one JSON object per line. We hand-format
                    // the trivial shape rather than pulling serde_json
                    // into the hot loop — keeps wakeup-cost bounded.
                    // 1 行に一つの JSON オブジェクトを書く。形式が単純なので、
                    // 頻繁に実行するループで serde_json を使わず直接整形し、
                    // スレッドが起きるたびにかかる処理を抑える。
                    let _ = writeln!(
                        writer,
                        "{{\"t_ms\":{:.3},\"x\":{:.2},\"y\":{:.2}}}",
                        t_ms, x, y
                    );
                    count += 1;
                }
                std::thread::sleep(interval);
            }
            let _ = writer.flush();
            let _ = path_for_thread; // keep path moved (warning silencer)
                                     // 警告を避けるため、パスをムーブした状態に保つ。
            count
        });
        Ok(CursorSampler {
            handle: Some(handle),
            stop_flag,
            output_path,
        })
    }

    /// Stop the sampler. Returns the number of samples written.
    ///
    /// サンプラーを停止し、書き込んだサンプルの数を返す。
    // 【補足】`mut self`（値渡し）なので stop() 後は CursorSampler を使えない（所有権が消費される）。
    // フラグを立てた後、スレッド終了を join で待ち、件数を受け取る。スレッドが panic していたら 0。
    // 関数終了時に Drop も走るが、handle は既に take() 済みなので二重 join にはならない。
    pub fn stop(mut self) -> usize {
        self.stop_flag.store(true, Ordering::Relaxed);
        self.handle.take().and_then(|h| h.join().ok()).unwrap_or(0)
    }

    pub fn output_path(&self) -> &std::path::Path {
        &self.output_path
    }
}

// 【補足】stop() を呼ばずに破棄された場合（エラー経路など）でもスレッドを止めて join する。
// これがないとスレッドが録画終了後も動き続けてファイルを書き続けてしまう。
impl Drop for CursorSampler {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

// ── per-platform cursor poll ────────────────────────────────────────────────
// ── 各プラットフォームでのカーソル位置の取得 ──

// 【補足】`#[cfg(target_os = ...)]` はコンパイル時の条件分岐で、ビルド対象 OS の実装だけが
// コンパイルされる（Java には無い仕組み。C の #ifdef に近い）。どの OS でも同じシグネチャ
// sample_cursor() -> Option<(x, y)> を提供する。`unsafe` は OS の C API（FFI）呼び出しのため。

#[cfg(target_os = "windows")]
fn sample_cursor() -> Option<(f64, f64)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    unsafe {
        let mut p = POINT::default();
        if GetCursorPos(&mut p).is_ok() {
            Some((p.x as f64, p.y as f64))
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn sample_cursor() -> Option<(f64, f64)> {
    // ApplicationServices/CGEvent.h: CGEventCreate(nil) → CGEventRef;
    // CGEventGetLocation(event) → CGPoint. The point is in points
    // (top-left origin) so it matches the cursor-space convention the
    // renderer uses.
    // ApplicationServices/CGEvent.h の CGEventCreate(nil) は
    // CGEventRef を返し、CGEventGetLocation(event) は
    // CGPoint を返す。座標は左上原点のポイント単位で、
    // レンダラーのカーソル座標系と一致する。
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
        fn CGEventGetLocation(event: *mut std::ffi::c_void) -> CGPoint;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *mut std::ffi::c_void);
    }
    #[repr(C)]
    #[derive(Copy, Clone)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    // 【補足】CGEventCreate で作ったオブジェクトは呼び出し側に所有権があるため、
    // 位置を読んだ後 CFRelease で解放する（解放しないと 30 回/秒でメモリリークする）。
    unsafe {
        let event = CGEventCreate(std::ptr::null_mut());
        if event.is_null() {
            return None;
        }
        let p = CGEventGetLocation(event);
        CFRelease(event);
        Some((p.x, p.y))
    }
}

#[cfg(target_os = "linux")]
fn sample_cursor() -> Option<(f64, f64)> {
    // Wayland has no equivalent portable poll; on X11 use XQueryPointer.
    // We try the X11 path via the `x11` crate if available; otherwise
    // return None and the sampler writes an empty cursor.jsonl.
    //
    // The X11 dep isn't always present in cua-driver's Linux build
    // (Wayland-only hosts), so this fallback is "no-op when X11 isn't
    // wired up" — the renderer copes by falling back to click-point-
    // only zoom (no cursor-follow between actions).
    // Wayland には同等の移植可能な取得手段がない。X11 では XQueryPointer を
    // 使い、利用可能なら `x11` クレートの X11 経路を試す。
    // それ以外では None を返し、サンプラーは空の cursor.jsonl を書く。
    //
    // cua-driver の Linux ビルド（Wayland 専用ホストなど）には
    // 常に X11 が含まれるわけではない。X11 が組み込まれていないと
    // ここでは何もしない。レンダラーはクリック位置だけを
    // 使うズームに切り替え、操作の間はカーソルに追従しない。

    // 【注意: 実装との差異】コメントやファイル冒頭の説明では「X11 では XQueryPointer を使う」と
    // あるが、現在の実装は X11 経路を持たず、Linux では常に None を返す（cursor.jsonl は常に空）。
    None
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn sample_cursor() -> Option<(f64, f64)> {
    None
}
