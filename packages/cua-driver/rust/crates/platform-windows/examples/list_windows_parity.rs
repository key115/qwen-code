//! Parity check for `list_windows`.
//!
//! `list_windows` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `list_windows` を呼び出し、返ってくる文言や JSON の形が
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
    fn req(p: &mut std::fs::File, json: &str) -> String {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut out = Vec::new();
        let mut buf = [0u8; 65536];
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
        r#"{"method":"call","name":"list_windows","args":{}}"#,
    );
    let v: serde_json::Value = serde_json::from_str(resp.trim()).expect("parse JSON");
    let text = v
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .expect("missing text");
    let header = text.lines().next().unwrap_or("");
    println!("Header: {header:?}");
    assert!(
        header.starts_with("✅ Found ") && header.contains(" window(s) across "),
        "Header does not match Swift format: {header:?}"
    );
    assert!(
        // 【補足】macOS には「Spaces（仮想デスクトップ）」を扱う非公開 API（SkyLight）があるが、Windows には相当するものがない。
        // Swift 版はそれが使えないときに注記を付けるので、Windows 版も常に同じ注記を付けることを確認する。
        header.contains("SkyLight Space SPIs unavailable"),
        "Windows should append the SPI-unavailable note (matches Swift's else branch)"
    );

    let wins = v
        .pointer("/result/structuredContent/windows")
        .and_then(|w| w.as_array())
        .expect("structuredContent.windows is not an array");

    // Window enumeration requires an attached interactive desktop. In
    // Session 0 (services / SSH-launched processes) `EnumWindows` is
    // scoped to the caller's window station which has no on-screen
    // windows, so an empty array here is correct behavior — not a
    // regression. Skip the "non-empty" assertion in that case.
    // ウィンドウを列挙するには、接続された対話デスクトップが必要。サービスや SSH 経由で
    // 起動したプロセスなどのセッション 0 では、`EnumWindows` は呼び出し元の
    // ウィンドウステーション内だけを対象にし、そこには画面上のウィンドウがない。
    // この場合、空配列が返るのが正しいため、「空でない」という検証を飛ばす。
    let in_session_0 = matches!(platform_windows::diagnostics::current_session_id(), Some(0),);
    if in_session_0 {
        println!(
            "(Session 0: skipping non-empty-windows assertion — no interactive desktop attached)"
        );
    } else {
        assert!(!wins.is_empty(), "expected at least one visible window");
    }

    // 【補足】各ウィンドウの記録に必須フィールドがそろっているか、bounds（位置とサイズ）の形が正しいかを見る。
    // `w.pointer(&format!("/{key}"))` はキー名から JSON Pointer を組み立てて存在確認している。
    for w in wins {
        for key in &[
            "window_id",
            "pid",
            "app_name",
            "title",
            "bounds",
            "layer",
            "z_index",
            "is_on_screen",
        ] {
            assert!(
                w.pointer(&format!("/{key}")).is_some(),
                "window record missing field {key}: {w}"
            );
        }
        // bounds shape
        // bounds の構造を確認する。
        for k in &["x", "y", "width", "height"] {
            assert!(
                w.pointer(&format!("/bounds/{k}")).is_some(),
                "bounds missing {k}"
            );
        }
        // Swift omits these on Windows (SPI unavailable); explicitly assert
        // they are NOT present.
        // Windows では SPI が使えず、Swift 版はこれらのフィールドを
        // 省く。実際に存在しないことを明示的に確認する。
        assert!(
            w.get("on_current_space").is_none(),
            "on_current_space should be omitted on Windows"
        );
        assert!(
            w.get("space_ids").is_none(),
            "space_ids should be omitted on Windows"
        );
    }

    // 【補足】current_space_id はキー自体は存在し、値は null であること（省略ではなく null）を確認する。
    let csi = v.pointer("/result/structuredContent/current_space_id");
    assert!(
        csi.is_some() && csi.unwrap().is_null(),
        "current_space_id should be null on Windows; got {:?}",
        csi
    );

    // Pid-filter warning path.
    // PID で絞った場合の警告の経路。
    // 【補足】存在しない pid（u32 の最大値 4294967295）で絞り込み、"⚠️" で始まる警告文が返るかを見る。
    // エラーではなく警告付きの成功応答になる点が Swift 版と同じ仕様。
    let resp2 = req(
        &mut pipe,
        r#"{"method":"call","name":"list_windows","args":{"pid":4294967295}}"#,
    );
    let v2: serde_json::Value = serde_json::from_str(resp2.trim()).expect("parse JSON");
    let t2 = v2
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .unwrap_or("");
    assert!(
        t2.starts_with("⚠️ No windows found for pid"),
        "Expected ⚠️-prefixed warning for bogus pid, got: {t2:?}"
    );

    println!("\n✅ PASS: text header, structuredContent fields + bounds shape, and pid-warning path all match Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
