//! Parity check for the `get_cursor_position` MCP tool.
//!
//! Drives the live daemon via the named pipe.  Asserts the text response
//! matches Swift's format exactly: `"✅ Cursor at (X, Y)"` with integer
//! coordinates, and that `structuredContent` contains `x`/`y` as integers
//! that agree with the platform's native `GetCursorPos`.
//!
//! Hard 4-second timeout on every round-trip.
//!
//! MCP ツール `get_cursor_position` の動作を参照実装と照合する。
//!
//! 名前付きパイプを介して稼働中のデーモンを操作する。テキストが整数座標を含む Swift 版の
//! `"✅ Cursor at (X, Y)"` 形式と完全に一致すること、`structuredContent` 内の `x` と `y` が
//! ともに整数で、ネイティブの `GetCursorPos` の結果と一致することを確かめる。
//!
//! 往復する呼び出しごとの厳密なタイムアウトは4秒。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `get_cursor_position` を呼び出し、返ってくる文言や JSON の形が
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
        r#"{"method":"call","name":"get_cursor_position","args":{}}"#,
    );
    let v: serde_json::Value = serde_json::from_str(resp.trim()).expect("parse JSON");

    let text = v
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .expect("missing /result/content/0/text");
    println!("Response text: {text:?}");

    // Parse "✅ Cursor at (X, Y)" by hand — no regex crate dependency.
    // 正規表現クレートに依存せず、「✅ Cursor at (X, Y)」を直接解析する。
    // 【補足】手順: 接頭辞 "✅ Cursor at (" と末尾の ")" を取り除き、", " で x と y に分けて整数に変換する。
    // strip_prefix / strip_suffix は一致しなければ None を返すので、unwrap_or_else で失敗内容を示して panic する。
    let stripped = text
        .strip_prefix("✅ Cursor at (")
        .and_then(|s| s.strip_suffix(')'))
        .unwrap_or_else(|| {
            panic!("Text {text:?} does not match Swift format `✅ Cursor at (X, Y)`")
        });
    let (xs, ys) = stripped
        .split_once(", ")
        .unwrap_or_else(|| panic!("missing `, ` between coords in {text:?}"));
    let tx: i64 = xs.parse().unwrap_or_else(|_| panic!("x not int: {xs}"));
    let ty: i64 = ys.parse().unwrap_or_else(|_| panic!("y not int: {ys}"));
    println!("Parsed text coords: ({tx}, {ty})");

    let sx = v
        .pointer("/result/structuredContent/x")
        .and_then(|n| n.as_i64())
        .expect("structuredContent.x not present or not integer");
    let sy = v
        .pointer("/result/structuredContent/y")
        .and_then(|n| n.as_i64())
        .expect("structuredContent.y not present or not integer");
    println!("Structured coords: ({sx}, {sy})");

    assert_eq!((tx, ty), (sx, sy), "text and structuredContent disagree");

    // Compare against the native GetCursorPos at this moment for a sanity check
    // (allow ±5 px slop since the cursor can drift between the daemon call
    // and our local call).
    // 念のため、その時点のネイティブ GetCursorPos の結果とも比較する。デーモンを呼んで
    // からローカルで取得するまでにカーソルが動く場合を考慮し、±5 px のずれを認める。
    // 【補足】Win32 API はメモリ安全性をコンパイラが保証できないため、呼び出しを `unsafe` ブロックで囲む必要がある。
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut pt = POINT { x: 0, y: 0 };
    unsafe {
        let _ = GetCursorPos(&mut pt);
    }
    let dx = (pt.x as i64 - sx).abs();
    let dy = (pt.y as i64 - sy).abs();
    println!(
        "Native GetCursorPos: ({}, {}) — delta ({dx}, {dy})",
        pt.x, pt.y
    );
    assert!(
        dx <= 5 && dy <= 5,
        "get_cursor_position reports ({sx},{sy}) but native GetCursorPos says ({}, {})",
        pt.x,
        pt.y
    );

    println!(
        "\n✅ PASS: text format matches Swift exactly, structuredContent agrees, native ≈ same"
    );
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
