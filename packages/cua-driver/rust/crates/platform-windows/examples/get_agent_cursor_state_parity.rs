//! Parity check for `get_agent_cursor_state`.
//!
//! `get_agent_cursor_state` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `get_agent_cursor_state` を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
// テキスト応答と structuredContent（機械向けの構造化された結果）の両方に、必要な項目がそろっているかを見る。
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

    let r = req(
        &mut pipe,
        r#"{"method":"call","name":"get_agent_cursor_state","args":{}}"#,
    );
    let v: serde_json::Value = serde_json::from_str(r.trim()).unwrap();
    let text = v
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .unwrap_or("");
    println!("State text: {text:?}");

    // Verify Swift's exact key=value vocabulary.
    // key=value 形式に使われる語が Swift 版と正確に一致することを確かめる。
    // 【補足】テキスト側は Swift 版と同じ camelCase（startHandle= など）、
    // structuredContent 側は snake_case（start_handle など）と、表記が異なる点に注意。
    let needed = [
        "✅ cursor: enabled=",
        "startHandle=",
        "endHandle=",
        "arcSize=",
        "arcFlow=",
        "spring=",
        "glideDurationMs=",
        "dwellAfterClickMs=",
        "idleHideMs=",
    ];
    for k in needed {
        assert!(text.contains(k), "Missing key {k:?} in text: {text:?}");
    }

    // Verify structuredContent.
    // structuredContent を確認する。
    let sc = v.pointer("/result/structuredContent").unwrap();
    for k in &[
        "enabled",
        "start_handle",
        "end_handle",
        "arc_size",
        "arc_flow",
        "spring",
        "glide_duration_ms",
        "dwell_after_click_ms",
        "idle_hide_ms",
        "cursors",
    ] {
        assert!(sc.get(k).is_some(), "structuredContent missing {k}");
    }

    println!("\n✅ PASS: get_agent_cursor_state matches Swift vocabulary + structuredContent");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
