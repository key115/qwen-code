//! Parity check for `screenshot`.
//!
//! `screenshot` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `screenshot` を呼び出し、返ってくる文言や JSON の形が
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
        // Heap-allocate the 64 KiB read buffer — a stack array of this size
        // overflows the default thread stack on Windows debug builds.
        // 64 KiB の読み取りバッファーはヒープに確保する。Windows のデバッグビルドでは、
        // このサイズの配列をスタックに置くと既定のスレッドスタックを使い切ってしまう。
        let mut buf: Vec<u8> = vec![0u8; 64 * 1024];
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

    // Window screenshot: find Chrome.
    // ウィンドウのスクリーンショットを撮るため、Chrome を探す。
    // 【補足】操作対象のウィンドウを選ぶ。list_windows で全ウィンドウを取得し、
    // structuredContent.windows 配列から app_name に "chrome" を含む最初の要素を探して、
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
    let target = wins
        .iter()
        .find(|w| {
            let n = w
                .pointer("/app_name")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_lowercase();
            n.contains("chrome")
        })
        .expect("no chrome");
    let wid = target
        .pointer("/window_id")
        .and_then(|n| n.as_u64())
        .unwrap();

    // 1. Window screenshot.
    // 1. ウィンドウのスクリーンショット。
    let ss = format!(r#"{{"method":"call","name":"screenshot","args":{{"window_id":{wid}}}}}"#);
    let r1 = req(&mut pipe, &ss);
    let v1: serde_json::Value = serde_json::from_str(r1.trim()).unwrap();
    // Last content entry is text; first should be image.
    // コンテンツの最後の項目はテキストであり、最初の項目は画像であるはず。
    // 【補足】MCP のツール結果では content が配列で、画像ブロック（type:"image"、Base64 データと mimeType）と
    // テキストブロック（type:"text"）が並ぶ。ここでは順序には依存せず、画像が 1 つ以上あること、
    // 最初に見つかったテキストが Swift 版の形式であることを確認している。
    let content = v1
        .pointer("/result/content")
        .and_then(|c| c.as_array())
        .unwrap();
    assert!(
        content
            .iter()
            .any(|c| c.get("type").and_then(|t| t.as_str()) == Some("image")),
        "Response should contain an image content block"
    );
    let text = content
        .iter()
        .find_map(|c| {
            if c.get("type").and_then(|t| t.as_str()) == Some("text") {
                c.get("text").and_then(|t| t.as_str())
            } else {
                None
            }
        })
        .unwrap_or("");
    println!("Window resp: {text:?}");
    assert!(
        text.starts_with("✅ Window screenshot — ")
            && text.contains(&format!("[window_id: {wid}]")),
        "Window text doesn't match Swift format: {text:?}"
    );
    let sc = v1.pointer("/result/structuredContent").unwrap();
    assert!(
        sc.get("width").is_some() && sc.get("height").is_some() && sc.get("format").is_some(),
        "structuredContent missing width/height/format"
    );

    // 2. JPEG format.
    // 2. JPEG 形式で撮る。
    let ss2 = format!(
        r#"{{"method":"call","name":"screenshot","args":{{"window_id":{wid},"format":"jpeg","quality":50}}}}"#
    );
    let r2 = req(&mut pipe, &ss2);
    let v2: serde_json::Value = serde_json::from_str(r2.trim()).unwrap();
    let c2 = v2
        .pointer("/result/content")
        .and_then(|c| c.as_array())
        .unwrap();
    let img = c2
        .iter()
        .find(|c| c.get("type").and_then(|t| t.as_str()) == Some("image"))
        .unwrap();
    let mime = img.get("mimeType").and_then(|m| m.as_str()).unwrap_or("");
    assert_eq!(
        mime, "image/jpeg",
        "jpeg format should set mimeType image/jpeg, got: {mime:?}"
    );
    let fmt = v2
        .pointer("/result/structuredContent/format")
        .and_then(|f| f.as_str())
        .unwrap_or("");
    assert_eq!(fmt, "jpeg", "structuredContent.format should be jpeg");

    println!("\n✅ PASS: screenshot text format + image + structuredContent + jpeg path verified");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
