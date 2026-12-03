//! Parity check for `press_key`.
//!
//! `press_key` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `press_key` を呼び出し、返ってくる文言や JSON の形が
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
        .expect("open pipe");

    // 【補足】req は「JSON を 1 行送り、応答を 1 行受け取る」最小限のクライアント。
    // 1. 要求 JSON の末尾に改行を付けて書き込む（プロトコルは改行区切りの JSON）。
    // 2. 読み取ったバイトを out に追記し、改行が含まれた時点で 1 応答の受信完了とみなす。
    // 3. read が 0 バイト（相手が切断）なら打ち切る。4 秒の期限を過ぎていたら panic で失敗させる。
    // 応答は {"ok":true,"result":...} または {"ok":false,"error":"..."} の形。
    // Rust は関数の中に関数を定義できる（外側の変数は捕捉しない点が Java のラムダと異なる）。
    // 本番用の同期クライアントは crates/cua-driver-core/src/daemon.rs にあり、ここは依存を増やさない簡易版。
    fn req(p: &mut std::fs::File, json: &str) -> String {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut out = Vec::new();
        let mut buf = [0u8; 65536];
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if Instant::now() > deadline {
                panic!("timeout");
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
    // 【補足】応答 JSON から人が読むテキストを取り出すヘルパー。
    // ツールが結果を返した場合（MCP の isError 付きエラーを含む）は /result/content/0/text、
    // デーモン層のエラー（{"ok":false,"error":"..."}）なら /error を使い、どちらもなければ応答全体を埋め込んだ説明文を返す。
    // `pointer` は JSON Pointer（"/a/0/b" のようなパス）で値を取り出す serde_json のメソッド。
    fn extract_text(v: &serde_json::Value) -> String {
        v.pointer("/result/content/0/text")
            .and_then(|t| t.as_str())
            .or_else(|| v.pointer("/error").and_then(|e| e.as_str()))
            .map(|s| s.to_owned())
            .unwrap_or_else(|| format!("(no text: {v})"))
    }

    // 1. Missing key error.
    // 1. key がない場合のエラー。
    // 【補足】pid には実在しなくてもよい 1 を使う。入力検証は対象プロセスを探す前に行われるので、エラー文言だけを確認できる。
    let r1 = req(
        &mut pipe,
        r#"{"method":"call","name":"press_key","args":{"pid":1}}"#,
    );
    let v1: serde_json::Value = serde_json::from_str(r1.trim()).unwrap();
    let err1 = extract_text(&v1);
    assert!(
        err1.contains("Missing required string field key"),
        "Expected Swift-style key error, got: {err1:?}"
    );
    println!("Missing-key err OK: {err1:?}");

    // 2. element_index without window_id should error per Swift.
    // 2. Swift 版と同様、window_id を伴わない element_index はエラーになるはず。
    let r2 = req(
        &mut pipe,
        r#"{"method":"call","name":"press_key","args":{"pid":1,"key":"a","element_index":0}}"#,
    );
    let v2: serde_json::Value = serde_json::from_str(r2.trim()).unwrap();
    let err2 = extract_text(&v2);
    assert!(
        err2.contains("window_id is required when element_index is used"),
        "Expected Swift-style element-without-window error, got: {err2:?}"
    );
    println!("Element-without-window err OK");

    // 3. Press a key against a real window.
    // 3. 実際のウィンドウにキーを送る。
    // 【補足】操作対象のウィンドウを選ぶ。list_windows で全ウィンドウを取得し、
    // structuredContent.windows 配列から app_name に chrome.exe または notepad.exe を含む最初の要素を探して、
    // その pid と window_id（Windows のウィンドウハンドル HWND を数値にしたもの）を後続の要求に使う。
    // 該当ウィンドウが無いと expect で panic するので、実行前に対象アプリを開いておく必要がある。
    let lw = req(
        &mut pipe,
        r#"{"method":"call","name":"list_windows","args":{}}"#,
    );
    let lwv: serde_json::Value = serde_json::from_str(lw.trim()).unwrap();
    let wins = lwv
        .pointer("/result/structuredContent/windows")
        .and_then(|w| w.as_array())
        .unwrap();
    let preferred = ["chrome.exe", "notepad.exe"];
    let target = wins
        .iter()
        .find(|w| {
            let name = w
                .pointer("/app_name")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_lowercase();
            preferred.iter().any(|p| name.contains(p))
        })
        .expect("no chrome/notepad");
    let pid = target.pointer("/pid").and_then(|n| n.as_u64()).unwrap();
    let wid = target
        .pointer("/window_id")
        .and_then(|n| n.as_u64())
        .unwrap();
    // Press End key (safe — scrolls to bottom of page; doesn't modify content).
    // End キーを押す。ページ末尾までスクロールするだけで内容を変えないので安全。
    let press_req = format!(
        r#"{{"method":"call","name":"press_key","args":{{"pid":{pid},"window_id":{wid},"key":"end"}}}}"#
    );
    let r3 = req(&mut pipe, &press_req);
    let v3: serde_json::Value = serde_json::from_str(r3.trim()).unwrap();
    let text3 = extract_text(&v3);
    println!("Press resp: {text3:?}");
    assert!(
        text3.starts_with("✅ Pressed end on pid "),
        "Expected Swift format `✅ Pressed KEY on pid X.`, got: {text3:?}"
    );

    println!("\n✅ PASS: press_key error wording + text format match Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
