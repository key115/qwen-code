//! Capture the daemon's overlay window content directly via PrintWindow.
//!
//! PrintWindow でデーモンのオーバーレイウィンドウを直接キャプチャーする。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の診断用ツール（parity チェックではない）。
// エージェントカーソルのオーバーレイ（画面最前面に重ねる透明ウィンドウ）が実際に描画されているかを調べる。
// assert! はなく、検出したピクセル数や重心座標を表示するだけ。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example overlay_dump
// 手順: 1. デーモンにカーソル表示と移動を依頼 → 2. 1.5 秒待つ → 3. クラス名でオーバーレイの HWND を探す
//       → 4. PrintWindow でその内容をメモリ上のビットマップに描かせる → 5. 画素を走査して描画の有無を判定する。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）。
use std::io::{Read, Write};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
fn main() {
    // 【補足】`use` を関数の中に書くと、その関数内だけで有効な import になる（Windows 専用の型をここに閉じ込めている）。
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::UI::WindowsAndMessaging::*;

    // Send the daemon a move command first.
    // 先にデーモンに移動コマンドを送る。
    // 【補足】デーモンが待ち受ける Windows の名前付きパイプ（named pipe）を、通常のファイルとして
    // 読み書き両用で開く。`r"..."` は raw 文字列（バックスラッシュをエスケープしない）。
    // デーモンが起動していなければ open が失敗し、expect により即座に panic する。
    // 1 本の接続で複数の要求を順に送れる（サーバーは改行ごとに 1 要求として読み続ける）。
    let mut pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(r"\\.\pipe\qwen-cua-driver")
        .expect("open pipe");
    // 【補足】他の parity チェックの req と同じく 1 行送って 1 行読むが、応答は捨てる（戻り値なし）。
    // 2 秒の期限を過ぎても panic せずに抜けるだけなので、デーモンが応答しなくても先へ進む。
    fn req(p: &mut std::fs::File, json: &str) {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut buf = [0u8; 8192];
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut out = Vec::new();
        loop {
            if Instant::now() > deadline {
                break;
            }
            let n = p.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
            if out.contains(&b'\n') {
                break;
            }
        }
    }
    // 【注意: 実装との差異】ここでは MCP の JSON-RPC 形式（"initialize"、"tools/call"）で送っているが、
    // 現在のパイプサーバー（crates/cua-driver/src/serve.rs）が受け付けるのは {"method":"call","name":...,"args":...} 形式で、
    // それ以外の method には "Unknown method" エラーを返す。応答を捨てているので失敗に気付かず、
    // カーソルは有効化・移動されない可能性が高い【推測】（古いプロトコル向けに書かれたまま残っていると思われる）。
    req(
        &mut pipe,
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
    );
    req(
        &mut pipe,
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"set_agent_cursor_enabled","arguments":{"enabled":true}}}"#,
    );
    req(
        &mut pipe,
        r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"move_cursor","arguments":{"x":700.0,"y":500.0}}}"#,
    );

    // 【補足】オーバーレイのカーソルは移動をアニメーションで描くため、描き終わるまで待つ。
    std::thread::sleep(Duration::from_millis(1500));

    // Find overlay HWND (class name matches what overlay.rs registers).
    // overlay.rs が登録したクラス名でオーバーレイの HWND を探す。
    // 【補足】Win32 の W 系 API は UTF-16 の NUL 終端文字列を受け取るので、encode_wide で u16 配列に変換する。
    // 末尾の "\0" が NUL 終端。オーバーレイを作る側は crates/platform-windows/src/ 配下の overlay.rs。
    let class_name: Vec<u16> = OsStr::new("Cua.AgentCursorOverlay\0")
        .encode_wide()
        .collect();
    let hwnd = unsafe {
        FindWindowW(
            windows::core::PCWSTR(class_name.as_ptr()),
            windows::core::PCWSTR::null(),
        )
    };
    let hwnd = match hwnd {
        Ok(h) => h,
        Err(_) => {
            eprintln!("no overlay window");
            std::process::exit(1);
        }
    };
    println!("overlay HWND: 0x{:X}", hwnd.0 as isize);

    let mut rect = windows::Win32::Foundation::RECT::default();
    unsafe {
        let _ = GetWindowRect(hwnd, &mut rect);
    }
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    println!("rect: {},{} {}x{}", rect.left, rect.top, w, h);

    // PrintWindow capture.
    // PrintWindow でキャプチャーする。
    unsafe {
        // 【補足】GDI でのキャプチャー手順:
        // 1. 画面のデバイスコンテキスト（DC、描画先を表すハンドル）を取得し、互換のメモリ DC とビットマップを作る。
        // 2. PrintWindow でオーバーレイ自身にメモリ DC へ描画させる（画面に見えているかどうかに関係なく内容を得られる）。
        // 3. GetDIBits でビットマップの画素を BGRA 各 1 バイトの配列として取り出す。
        // 4. 最後に SelectObject で元に戻し、作ったオブジェクトを解放する（C の malloc/free のように手動で後始末が必要）。
        let screen_dc = GetDC(HWND::default());
        let mem_dc = CreateCompatibleDC(screen_dc);
        let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
        let old = SelectObject(mem_dc, bitmap);
        // PW_RENDERFULLCONTENT = 0x2 — needed for layered windows
        // レイヤードウィンドウには PW_RENDERFULLCONTENT = 0x2 を指定する必要がある。
        let ok = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(0x2));
        println!("PrintWindow returned: {}", ok.as_bool());

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                // 【補足】高さを負にすると「上から下へ」の並び（top-down）で画素を受け取れる。正だと下の行から並ぶ。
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
        let got = GetDIBits(
            mem_dc,
            bitmap,
            0,
            h as u32,
            Some(pixels.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        println!("GetDIBits scanlines: {}", got);

        // Find non-zero pixels.
        // 値がゼロでないピクセルを探す。
        // 【補足】R+G+B が 30 を超える画素を「描かれている」とみなして数え、その座標の平均（重心）を求める。
        // 透明な背景だけなら 0 件になるので、カーソルが描画されているかの判定に使える。max_alpha は不透明度の最大値。
        let mut nonzero = 0u64;
        let mut sum_x = 0i64;
        let mut sum_y = 0i64;
        let mut max_a = 0u8;
        for y in 0..h as usize {
            for x in 0..w as usize {
                let i = (y * w as usize + x) * 4;
                let b = pixels[i];
                let g = pixels[i + 1];
                let r = pixels[i + 2];
                let a = pixels[i + 3];
                max_a = max_a.max(a);
                if r as u32 + g as u32 + b as u32 > 30 {
                    nonzero += 1;
                    sum_x += x as i64;
                    sum_y += y as i64;
                }
            }
        }
        println!(
            "non-zero RGB pixels in overlay surface: {} max_alpha={}",
            nonzero, max_a
        );
        if nonzero > 0 {
            println!(
                "centroid: ({}, {})",
                sum_x / nonzero as i64,
                sum_y / nonzero as i64
            );
        }

        SelectObject(mem_dc, old);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND::default(), screen_dc);
    }
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
