//! Parity check for `get_config` + `set_config`.
//!
//! `get_config` と `set_config` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `get_config` と `set_config` を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
// 設定はデーモンが保持し、以後のツール呼び出し（スクリーンショットの縮小サイズ等）に影響する。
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

    // 1. get_config — text starts with "✅ " followed by pretty JSON.
    // 1. get_config のテキストが「✅ 」で始まり、整形した JSON が続く。
    let r1 = req(
        &mut pipe,
        r#"{"method":"call","name":"get_config","args":{}}"#,
    );
    let v1: serde_json::Value = serde_json::from_str(r1.trim()).unwrap();
    let t1 = extract_text(&v1);
    assert!(
        t1.starts_with("✅ "),
        "get_config text should start with '✅ ': {t1:?}"
    );
    // Pretty JSON should contain schema_version and capture_mode keys.
    // 整形した JSON に schema_version と capture_mode が含まれるはず。
    assert!(
        t1.contains("\"schema_version\"") && t1.contains("\"capture_mode\""),
        "get_config JSON missing keys: {t1:?}"
    );
    // structuredContent should have the same fields.
    // structuredContent にも同じフィールドがあることを確かめる。
    let sc1 = v1.pointer("/result/structuredContent").unwrap();
    assert!(sc1.get("schema_version").is_some());
    assert!(sc1.get("capture_mode").is_some());
    assert!(sc1.get("max_image_dimension").is_some());
    println!("get_config OK");

    // 【補足】set_config は 2 通りの引数形式を受け付ける。
    // - Swift 版と同じ {"key":"capture_mode","value":"vision"}（1 回に 1 項目）
    // - 旧来の形式 {"capture_mode":"som","max_image_dimension":1024}（項目名をそのままキーにする）
    // どちらも応答の structuredContent に更新後の設定全体が返るので、そこを見て反映を確認する。
    // capture_mode の現在の値は "ax" / "vision" で、"som" は互換のために受け付ける旧名
    // （platform-windows/src/tools/impl_.rs のスキーマ説明より）。
    // 2. set_config Swift-style {key, value}.
    // 2. Swift 形式の {key, value} で set_config を呼ぶ。
    let r2 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_config","args":{"key":"capture_mode","value":"vision"}}"#,
    );
    let v2: serde_json::Value = serde_json::from_str(r2.trim()).unwrap();
    let cm = v2
        .pointer("/result/structuredContent/capture_mode")
        .and_then(|s| s.as_str());
    assert_eq!(
        cm,
        Some("vision"),
        "set_config didn't update capture_mode via {{key, value}}"
    );
    println!("set_config Swift-style OK (capture_mode=vision)");

    // 3. set_config legacy per-field shape.
    // 3. フィールドごとに指定する従来の形式で set_config を呼ぶ。
    let r3 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_config","args":{"capture_mode":"som","max_image_dimension":1024}}"#,
    );
    let v3: serde_json::Value = serde_json::from_str(r3.trim()).unwrap();
    let cm3 = v3
        .pointer("/result/structuredContent/capture_mode")
        .and_then(|s| s.as_str());
    let md3 = v3
        .pointer("/result/structuredContent/max_image_dimension")
        .and_then(|n| n.as_u64());
    assert_eq!(cm3, Some("som"));
    assert_eq!(md3, Some(1024));
    println!("set_config legacy OK (capture_mode=som, max=1024)");

    // 4. set_config unknown key error.
    // 4. 未知のキーを set_config に渡したときのエラー。
    let r4 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_config","args":{"key":"bogus","value":42}}"#,
    );
    let e4 = extract_text(&serde_json::from_str(r4.trim()).unwrap());
    assert!(
        e4.contains("Unknown config key"),
        "Unknown-key wording wrong: {e4:?}"
    );
    println!("set_config unknown-key err OK");

    // 5. set_config missing inputs error.
    // 5. set_config に必要な入力が欠けたときのエラー。
    let r5 = req(
        &mut pipe,
        r#"{"method":"call","name":"set_config","args":{}}"#,
    );
    let e5 = extract_text(&serde_json::from_str(r5.trim()).unwrap());
    assert!(
        e5.to_lowercase().contains("required") || e5.to_lowercase().contains("missing"),
        "Missing-input wording should mention required/missing: {e5:?}"
    );
    println!("set_config missing-input err OK");

    // 【注意: 実装との差異】コメントは「既定値に戻す」だが、送っている値（capture_mode=som、max_image_dimension=0）は
    // platform-windows/src/tools/impl_.rs の既定値（capture_mode="ax"、max_image_dimension=1568）と一致しない。
    // 戻り値も確認していないので、実行後の設定は元の状態と異なる可能性がある。
    // Restore defaults.
    // 既定値に戻す。
    let _ = req(
        &mut pipe,
        r#"{"method":"call","name":"set_config","args":{"capture_mode":"som","max_image_dimension":0}}"#,
    );

    println!("\n✅ PASS: get_config + set_config (Swift-style and legacy) verified");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
