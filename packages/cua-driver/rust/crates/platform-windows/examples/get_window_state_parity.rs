//! Parity check for `get_window_state` error wording + validation guards.
//!
//! `get_window_state` のエラー文言と入力検証を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `get_window_state` を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
// get_window_state はウィンドウの UI 要素ツリー（UIA）とスクリーンショットを返す主要ツール。ここでは入力検証のエラー文言だけを見る。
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
    // 3. read が 0 バイト（相手が切断）なら打ち切る。6 秒の期限を過ぎていたら panic で失敗させる。
    // 応答は {"ok":true,"result":...} または {"ok":false,"error":"..."} の形。
    // Rust は関数の中に関数を定義できる（外側の変数は捕捉しない点が Java のラムダと異なる）。
    // 本番用の同期クライアントは crates/cua-driver-core/src/daemon.rs にあり、ここは依存を増やさない簡易版。
    fn req(p: &mut std::fs::File, json: &str) -> String {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut out = Vec::new();
        let mut buf: Vec<u8> = vec![0u8; 64 * 1024];
        let deadline = Instant::now() + Duration::from_secs(6);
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
    // デーモン層のエラー（{"ok":false,"error":"..."}）なら /error を使い、どちらもなければ空文字列。
    // `pointer` は JSON Pointer（"/a/0/b" のようなパス）で値を取り出す serde_json のメソッド。
    fn extract_text(v: &serde_json::Value) -> String {
        v.pointer("/result/content/0/text")
            .and_then(|t| t.as_str())
            .or_else(|| v.pointer("/error").and_then(|e| e.as_str()))
            .map(|s| s.to_owned())
            .unwrap_or_default()
    }

    // 1. Missing pid.
    // 1. pid を省略する。
    let r1 = req(
        &mut pipe,
        r#"{"method":"call","name":"get_window_state","args":{}}"#,
    );
    let e1 = extract_text(&serde_json::from_str(r1.trim()).unwrap());
    assert!(
        e1.to_lowercase().contains("pid") && e1.to_lowercase().contains("required"),
        "Missing-pid wording wrong: {e1:?}"
    );
    println!("Missing-pid err OK");

    // 2. Missing window_id (with valid pid).
    // 2. 有効な pid を渡し、window_id を省略する。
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
    let pid = target.pointer("/pid").and_then(|n| n.as_u64()).unwrap();
    let wid = target
        .pointer("/window_id")
        .and_then(|n| n.as_u64())
        .unwrap();

    let r2 = req(
        &mut pipe,
        &format!(r#"{{"method":"call","name":"get_window_state","args":{{"pid":{pid}}}}}"#),
    );
    let e2 = extract_text(&serde_json::from_str(r2.trim()).unwrap());
    assert!(
        e2.to_lowercase().contains("window_id") && e2.to_lowercase().contains("required"),
        "Missing-window_id wording wrong: {e2:?}"
    );
    println!("Missing-window_id err OK");

    // 3. Mismatched pid + window_id (pick another window's pid).
    // 3. 別のウィンドウの pid を選び、pid と window_id が対応しない組を指定する。
    // 【補足】別プロセスの pid とこのウィンドウの window_id を組み合わせ、「そのウィンドウは別の pid のもの」という
    // 不一致エラーになるかを見る。他の pid のウィンドウが見つからなければ（if let Some が外れれば）この検証は飛ばす。
    let other = wins.iter().find(|w| {
        let p = w.pointer("/pid").and_then(|n| n.as_u64()).unwrap_or(0);
        p != pid
    });
    if let Some(other) = other {
        let other_pid = other.pointer("/pid").and_then(|n| n.as_u64()).unwrap();
        let r3 = req(
            &mut pipe,
            &format!(
                r#"{{"method":"call","name":"get_window_state","args":{{"pid":{other_pid},"window_id":{wid}}}}}"#
            ),
        );
        let e3 = extract_text(&serde_json::from_str(r3.trim()).unwrap());
        assert!(
            e3.contains("belongs to pid") || e3.contains("No window with window_id"),
            "Mismatched-pid wording wrong: {e3:?}"
        );
        println!("Mismatched-pid err OK");
    }

    // 4. Bogus window_id.
    // 4. 不正な window_id を指定する。
    let r4 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"get_window_state","args":{{"pid":{pid},"window_id":99999999}}}}"#
        ),
    );
    let e4 = extract_text(&serde_json::from_str(r4.trim()).unwrap());
    assert!(
        e4.contains("No window with window_id"),
        "Bogus-window_id wording wrong: {e4:?}"
    );
    println!("Bogus-window_id err OK");

    println!("\n✅ PASS: get_window_state error wording + validation guards verified");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
