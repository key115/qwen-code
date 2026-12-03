//! Parity check for `right_click` text format + validation guards.
//!
//! `right_click` のテキスト形式と入力検証を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `right_click` を呼び出し、返ってくる文言や JSON の形が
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
    // デーモン層のエラー（{"ok":false,"error":"..."}）なら /error を使い、どちらもなければ空文字列。
    // `pointer` は JSON Pointer（"/a/0/b" のようなパス）で値を取り出す serde_json のメソッド。
    fn extract_text(v: &serde_json::Value) -> String {
        v.pointer("/result/content/0/text")
            .and_then(|t| t.as_str())
            .or_else(|| v.pointer("/error").and_then(|e| e.as_str()))
            .map(|s| s.to_owned())
            .unwrap_or_default()
    }

    // 【補足】操作対象のウィンドウを選ぶ。list_windows で全ウィンドウを取得し、
    // structuredContent.windows 配列から app_name に "chrome" または "notepad" を含む最初の要素を探して、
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
            n.contains("chrome") || n.contains("notepad")
        })
        .expect("no target");
    let pid = target.pointer("/pid").and_then(|n| n.as_u64()).unwrap();
    let wid = target
        .pointer("/window_id")
        .and_then(|n| n.as_u64())
        .unwrap();

    // 【補足】1〜4 は double_click_parity.rs と同じ入力検証パターン（対象なし・x/y の片方だけ・両方式の同時指定・
    // window_id なしの element_index）を right_click に対して確認する。
    // 【補足】format! の中の `{{` と `}}` は波括弧そのもの、`{pid}` などは変数の埋め込み。
    // `r#"..."#` は raw 文字列で、中の `"` をエスケープせずに JSON を書ける。
    // 1. Missing target.
    // 1. 対象を省略する。
    let r1 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"right_click","args":{{"pid":{pid},"window_id":{wid}}}}}"#
        ),
    );
    let v1: serde_json::Value = serde_json::from_str(r1.trim()).unwrap();
    assert!(extract_text(&v1)
        .contains("Provide element_index or (x, y) to address the right-click target"));
    println!("Missing-target err OK");

    // 2. Partial xy.
    // 2. x、y の片方だけを指定する。
    let r2 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"right_click","args":{{"pid":{pid},"window_id":{wid},"x":50}}}}"#
        ),
    );
    assert!(extract_text(&serde_json::from_str(r2.trim()).unwrap())
        .contains("Provide both x and y together"));
    println!("Partial-xy err OK");

    // 3. Both modes.
    // 3. 二つのモードを両方指定する。
    let r3 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"right_click","args":{{"pid":{pid},"window_id":{wid},"element_index":0,"x":50,"y":50}}}}"#
        ),
    );
    assert!(extract_text(&serde_json::from_str(r3.trim()).unwrap())
        .contains("Provide either element_index or (x, y), not both"));
    println!("Both-modes err OK");

    // 4. element_index without window_id.
    // 4. window_id を伴わない element_index を指定する。
    let r4 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"right_click","args":{{"pid":{pid},"element_index":0}}}}"#
        ),
    );
    assert!(extract_text(&serde_json::from_str(r4.trim()).unwrap())
        .contains("window_id is required when element_index is used"));
    println!("Element-without-window err OK");

    // 【補足】実際に右クリックするので、対象アプリにコンテキストメニューが開く場合がある。
    // 5. Real pixel right-click.
    // 5. ピクセル座標で実際に右クリックする。
    let rc = format!(
        r#"{{"method":"call","name":"right_click","args":{{"pid":{pid},"window_id":{wid},"x":300,"y":300}}}}"#
    );
    let r5 = req(&mut pipe, &rc);
    let v5: serde_json::Value = serde_json::from_str(r5.trim()).unwrap();
    let t5 = extract_text(&v5);
    println!("Right-click resp: {t5:?}");
    assert!(
        t5.starts_with("✅ Posted right-click to pid ")
            && t5.contains(" at window-pixel (")
            && t5.contains(" → screen-point ("),
        "Pixel-path text doesn't match Swift format: {t5:?}"
    );

    println!("\n✅ PASS: right_click validation + pixel-path text match Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
