//! Parity check for `set_agent_cursor_enabled` + `set_agent_cursor_motion`.
//!
//! `set_agent_cursor_enabled` と `set_agent_cursor_motion` の
//! 動作が参照実装と一致することを確かめる。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `set_agent_cursor_enabled` と `set_agent_cursor_motion` を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
// 「エージェントカーソル」は、AI がどこを操作しているかを利用者に見せるためのオーバーレイ表示のカーソル。
// 実際のマウスカーソルとは別物で、表示の有効/無効と移動アニメーションの調整がこの 2 ツールの役割。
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

    // 1. set_agent_cursor_enabled missing field error.
    // 1. set_agent_cursor_enabled に必要なフィールドが欠けたときのエラー。
    let r1 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_agent_cursor_enabled","args":{}}"#,
    );
    let e1 = extract_text(&serde_json::from_str(r1.trim()).unwrap());
    assert!(
        e1.to_lowercase().contains("enabled") && e1.to_lowercase().contains("required"),
        "Missing-enabled wording wrong: {e1:?}"
    );
    println!("Missing-enabled err OK");

    // 2. set_agent_cursor_enabled true.
    // 2. set_agent_cursor_enabled に true を指定する。
    let r2 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_agent_cursor_enabled","args":{"enabled":true}}"#,
    );
    let t2 = extract_text(&serde_json::from_str(r2.trim()).unwrap());
    assert_eq!(t2, "✅ Agent cursor enabled.", "Enabled text wrong: {t2:?}");
    println!("Enabled OK");

    // 3. set_agent_cursor_enabled false.
    // 3. set_agent_cursor_enabled に false を指定する。
    let r3 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_agent_cursor_enabled","args":{"enabled":false}}"#,
    );
    let t3 = extract_text(&serde_json::from_str(r3.trim()).unwrap());
    assert_eq!(
        t3, "✅ Agent cursor disabled.",
        "Disabled text wrong: {t3:?}"
    );
    println!("Disabled OK");

    // 【補足】カーソル設定はデーモン内に保持される状態なので、無効のまま終えると
    // 後で実行する別の parity チェック（カーソル表示を前提とするもの）に影響する。そのため有効に戻す。
    // Re-enable for subsequent tests.
    // 後続のテストのために再び有効にする。
    let _ = req(
        &mut pipe,
        r#"{"method":"call","name":"set_agent_cursor_enabled","args":{"enabled":true}}"#,
    );

    // 4. set_agent_cursor_motion — tune knobs.
    // 4. set_agent_cursor_motion で動きのパラメーターを調整する。
    // 【補足】移動アニメーションの調整値。start_handle/end_handle は軌跡の曲線（ベジェ曲線）の制御点の強さ、
    // arc_size は弧の膨らみ、spring はばね風の減衰、glide_duration_ms は移動にかける時間【推測】。
    // 応答文は snake_case ではなく Swift 版と同じ camelCase（startHandle= など）で並ぶ。
    // end_handle は指定していないので値は不定とし、"endHandle=" までの前半だけを starts_with で照合する。
    let r4 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_agent_cursor_motion","args":{"start_handle":0.4,"arc_size":0.3,"spring":0.8,"glide_duration_ms":500}}"#,
    );
    let v4: serde_json::Value = serde_json::from_str(r4.trim()).unwrap();
    let t4 = extract_text(&v4);
    println!("Motion resp: {t4:?}");
    assert!(
        t4.starts_with("✅ cursor motion: startHandle=0.4 endHandle=")
            && t4.contains("arcSize=0.3")
            && t4.contains("spring=0.8")
            && t4.contains("glideDurationMs=500"),
        "Motion text doesn't match Swift format: {t4:?}"
    );

    println!("\n✅ PASS: set_agent_cursor_enabled + set_agent_cursor_motion match Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
