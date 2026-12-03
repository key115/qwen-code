//! Parity check for the `type_text_chars` → `type_text` deprecated alias.
//!
//! Swift's ToolRegistry.swift resolves `type_text_chars` to `type_text` at
//! invoke time AND emits a stderr deprecation warning. The aliased name
//! is NOT in `tools/list`. Rust now does the same.
//!
//! `type_text_chars` を `type_text` に解決する
//! 非推奨の別名について、参照実装と動作を照合する。
//!
//! Swift の ToolRegistry.swift は、実行時に `type_text_chars` を
//! `type_text` に解決するとともに、非推奨の警告を標準エラーに出す。
//! 別名は `tools/list` には含めない。現在 Rust も同じ動作をする。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `type_text_chars`（`type_text` の非推奨の別名） を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
// 別名（alias）を残す理由は、旧名で呼ぶ既存のクライアントを壊さないため。一覧には出さず、呼べば新名に転送する。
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

    // 1. `tools/list` (or equivalent) should NOT include `type_text_chars`.
    //    The daemon's pipe has a `list` method that returns all registered
    //    tools — we look for the alias and assert it's absent.
    // 1. `tools/list` または同等の一覧には `type_text_chars` を含めない。
    // デーモンのパイプには登録済みの全ツールを返す `list` メソッドが
    // あるので、この別名がリストにないことを確認する。
    // 【補足】ここでは応答を JSON として解析せず、文字列としてツール名（引用符込み）を含むかだけを見ている。
    let r1 = req(&mut pipe, r#"{"method":"list"}"#);
    println!(
        "list resp (first 1000 chars): {:?}",
        r1.chars().take(1000).collect::<String>()
    );
    assert!(
        !r1.contains("\"type_text_chars\""),
        "type_text_chars should NOT appear in tools/list (Swift alias convention)"
    );
    assert!(
        r1.contains("\"type_text\""),
        "type_text should appear in tools/list"
    );
    println!("tools/list excludes type_text_chars ✓");

    // 2. Invoking `type_text_chars` should still work — resolves to `type_text`.
    // 2. `type_text_chars` を呼び出すことはでき、`type_text` に解決される。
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
    let r2 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"type_text_chars","args":{{"pid":{pid},"window_id":{wid},"text":"x"}}}}"#
        ),
    );
    let t2 = extract_text(&serde_json::from_str(r2.trim()).unwrap());
    println!("type_text_chars resp: {t2:?}");
    // Should produce the same response as `type_text` (which uses
    // "✅ Typed N char(s) on pid X via PostMessage (Yms delay).").
    // `type_text` と同じ応答（「✅ Typed N char(s) on
    // pid X via PostMessage (Yms delay).」）になるはず。
    assert!(
        t2.starts_with("✅ Typed 1 char(s) on pid "),
        "type_text_chars should resolve to type_text response: {t2:?}"
    );

    println!("\n✅ PASS: type_text_chars excluded from list AND aliased to type_text on invoke");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
