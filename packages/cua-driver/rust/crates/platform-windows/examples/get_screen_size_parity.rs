//! Parity check for `get_screen_size`.
//!
//! Asserts text matches the Windows wording:
//!   `"✅ Main display: WxH pixels @ Sx"`
//! and `structuredContent` has `width`, `height`, and `scale_factor`
//! (snake_case) that agree with the platform's `GetSystemMetrics` and
//! `GetDpiForSystem`.
//!
//! Hard 4-second per-call timeout.
//!
//! `get_screen_size` の動作を参照実装と照合する。
//!
//! テキストが Windows 版の `"✅ Main display: WxH pixels @ Sx"` と一致し、
//! `structuredContent` にスネークケースの `width`、`height`、`scale_factor` が含まれ、
//! 値が OS の `GetSystemMetrics` と `GetDpiForSystem` の結果に一致することを確かめる。
//!
//! 呼び出しごとの厳密なタイムアウトは4秒。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `get_screen_size` を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
use std::io::{Read, Write};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
fn main() {
    // 【補足】デーモンが待ち受ける Windows の名前付きパイプ（named pipe）を、通常のファイルとして
    // 読み書き両用で開く。`r"..."` は raw 文字列（バックスラッシュをエスケープしない）。
    // デーモンが起動していなければ open が失敗し、expect により即座に panic する。
    // 1 本の接続で複数の要求を順に送れる（サーバーは改行ごとに 1 要求として読み続ける）。
    let mut pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(r"\\.\pipe\qwen-cua-driver")
        .expect("open pipe — start daemon first");

    // 【補足】req は「JSON を 1 行送り、応答を 1 行受け取る」最小限のクライアント。
    // 1. 要求 JSON の末尾に改行を付けて書き込む（プロトコルは改行区切りの JSON）。
    // 2. 読み取ったバイトを out に追記し、改行が含まれた時点で 1 応答の受信完了とみなす。
    // 3. read が 0 バイト（相手が切断）なら打ち切る。4 秒の期限を過ぎていたら panic で失敗させる。
    // 応答は {"ok":true,"result":...} または {"ok":false,"error":"..."} の形。
    // Rust は関数の中に関数を定義できる（外側の変数は捕捉しない点が Java のラムダと異なる）。
    // 本番用の同期クライアントは crates/cua-driver-core/src/daemon.rs にあり、ここは依存を増やさない簡易版。
    // 【注意: 実装との差異】ファイル冒頭では「厳密なタイムアウト」とあるが、read はブロッキング呼び出しなので、
    // デーモンが何も返さないまま接続を保つと read から戻らず、期限の判定に到達しない。
    // 期限が効くのは「少しずつ届いているが改行がなかなか来ない」場合だけ。
    fn req(p: &mut std::fs::File, json: &str) -> String {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if Instant::now() > deadline {
                panic!("response timeout");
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
        String::from_utf8_lossy(&out).into_owned()
    }

    let resp = req(
        &mut pipe,
        r#"{"method":"call","name":"get_screen_size","args":{}}"#,
    );
    let v: serde_json::Value = serde_json::from_str(resp.trim()).expect("parse JSON");
    let text = v
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .expect("missing text");
    println!("Response text: {text:?}");

    // Parse "✅ Main display: WxH pixels @ Sx" by hand.
    // 「✅ Main display: WxH pixels @ Sx」の各値を直接解析する。
    let rest = text
        .strip_prefix("✅ Main display: ")
        .unwrap_or_else(|| panic!("Text {text:?} missing prefix `✅ Main display: `"));
    let (wh, scale_part) = rest
        .split_once(" pixels @ ")
        .unwrap_or_else(|| panic!("Text {text:?} missing ` pixels @ `"));
    let (w_str, h_str) = wh
        .split_once('x')
        .unwrap_or_else(|| panic!("Text {text:?} missing `x` separator"));
    let scale_str = scale_part
        .strip_suffix('x')
        .unwrap_or_else(|| panic!("Text {text:?} missing trailing `x`"));
    let tw: i64 = w_str.parse().unwrap();
    let th: i64 = h_str.parse().unwrap();
    let ts: f64 = scale_str.parse().unwrap();
    println!("Parsed text: width={tw} height={th} scale={ts}");

    // Verify structuredContent.
    // structuredContent を確認する。
    let sw = v
        .pointer("/result/structuredContent/width")
        .and_then(|n| n.as_i64())
        .expect("width");
    let sh = v
        .pointer("/result/structuredContent/height")
        .and_then(|n| n.as_i64())
        .expect("height");
    let ss = v
        .pointer("/result/structuredContent/scale_factor")
        .and_then(|n| n.as_f64())
        .expect("scale_factor");
    println!("Structured: width={sw} height={sh} scale_factor={ss}");

    assert_eq!((tw, th), (sw, sh));
    assert!((ts - ss).abs() < 0.001);

    // Sanity-check against native APIs.
    // ネイティブ API の結果と照合して妥当性を確かめる。
    use windows::Win32::UI::HiDpi::GetDpiForSystem;
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    let (nw, nh) = unsafe {
        (
            GetSystemMetrics(SM_CXSCREEN) as i64,
            GetSystemMetrics(SM_CYSCREEN) as i64,
        )
    };
    let dpi = unsafe { GetDpiForSystem() };
    // 【補足】Windows の標準 DPI は 96 なので、DPI ÷ 96 が拡大率（scale factor）になる（例: 144 DPI → 1.5）。
    // 取得に失敗して 0 が返った場合は 1.0 とみなす。
    let ns = if dpi == 0 { 1.0 } else { dpi as f64 / 96.0 };
    println!("Native: width={nw} height={nh} scale={ns}");
    assert_eq!((tw, th), (nw, nh));
    assert!((ts - ns).abs() < 0.001);

    println!("\n✅ PASS: text format matches, structuredContent has scale_factor, native agrees");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
