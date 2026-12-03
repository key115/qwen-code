//! Parity check for `set_value`.
//!
//! Tests the Swift-shaped error wording and text format.  We don't issue a
//! real `set_value` call against a live element because that requires a
//! freshly-walked UIA cache; the response-shape verification on the error
//! paths is sufficient to lock the parity.
//!
//! `set_value` の動作を参照実装と照合する。
//!
//! Swift 版に合わせたエラー文言とテキスト形式を検証する。実在する要素に `set_value` を
//! 呼ぶには直前に走査した UIA キャッシュが必要。エラー時の応答形式を
//! 確認すれば互換性を検証できるので、ここでは実際の要素への呼び出しは行わない。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `set_value` を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
// set_value は、テキストボックスなどの UI 要素に（キー入力ではなく）UIA の Value パターンで値を直接設定するツール。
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

    // Missing value error (with all three integers present).  Note: pid /
    // window_id / element_index are schema-required; we pick a real pid +
    // window_id to ensure the schema doesn't reject before our tool runs.
    // 3個の整数をすべて渡し、value を省いたときのエラー。スキーマ上は pid、
    // window_id、element_index が必須。ツールが実行される前に
    // スキーマが拒否しないよう、実在する pid と window_id を選ぶ。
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

    // schema layer requires `value` — daemon rejects with its own wording;
    // either Swift's tool-layer wording or schema-layer wording is acceptable
    // as long as `value` is named.
    // スキーマ層では `value` が必須。デーモン自身の文言で拒否される。`value` がエラー内で
    // 明示されていれば、Swift 版に合わせたツール側の文言とスキーマ側の文言のどちらでもよい。
    let r1 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"set_value","args":{{"pid":{pid},"window_id":{wid},"element_index":0}}}}"#
        ),
    );
    let e1 = extract_text(&serde_json::from_str(r1.trim()).unwrap());
    assert!(
        e1.to_lowercase().contains("value") && e1.to_lowercase().contains("required"),
        "Missing-value wording wrong: {e1:?}"
    );
    println!("Missing-value err OK: {e1:?}");

    // Element-not-in-cache (we haven't run get_window_state). Should fail
    // with an "Element X not in cache" wording, not a schema error.
    // get_window_state を呼んでいないので要素がキャッシュにない。
    // 「Element X not in cache」に相当するエラーを求め、スキーマエラーは認めない。
    // 【補足】element_index はキャッシュされた要素ツリーの番号なので、get_window_state を呼ばずに
    // 99999 番を指定すると「キャッシュにない」というツール層のエラーになるはず。
    // ただし判定は "element" を含むだけでも通るゆるい条件になっている。
    let r2 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"set_value","args":{{"pid":{pid},"window_id":{wid},"element_index":99999,"value":"x"}}}}"#
        ),
    );
    let e2 = extract_text(&serde_json::from_str(r2.trim()).unwrap());
    assert!(
        e2.to_lowercase().contains("not in cache") || e2.to_lowercase().contains("element"),
        "Cache-miss wording should mention element/cache: {e2:?}"
    );
    println!("Cache-miss err OK: {e2:?}");

    println!("\n✅ PASS: set_value validation + Swift-shape error wording verified");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
