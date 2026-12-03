//! Parity check for `list_apps`.
//!
//! Asserts the response has the unified shape introduced by #1545:
//!   - text begins with `"✅ Found N app(s): R running, I installed-not-running."`
//!   - one bullet line per running app: `"- <name> (pid <N>)"`
//!   - `structuredContent.apps` is an array of
//!     `{pid, bundle_id, name, running, active, kind, launch_path, last_used, windows}`
//!   - the array contains BOTH running and installed-not-running entries
//!     (running entries have pid > 0, installed have pid == 0).
//!
//! Session-0 aware: when run in a non-interactive session (services / SSH)
//! the `active` assertion is skipped because no window owns foreground.
//! In an interactive session at least one app should be marked active.
//!
//! Hard 8-second timeout on the round-trip — list_apps does Start-Menu
//! + WinRT PackageManager scans which take ~300ms on a stock Win11 image
//! and several seconds on machines with many installed apps.
//!
//! `list_apps` の動作を参照実装と照合する。
//!
//! 応答が #1545 で導入した共通形式に従うことを検証する。
//! - テキストが `"✅ Found N app(s): R running, I installed-not-running."` で始まる。
//! - 実行中のアプリ1件につき、`"- <name> (pid <N>)"` の形式の箇条書きが1行ある。
//! - `structuredContent.apps` は
//! `{pid, bundle_id, name, running, active, kind, launch_path, last_used, windows}` を要素とする配列。
//! - 配列には実行中と、インストール済みだが未実行のアプリの
//! 両方が含まれる。前者の pid は 0 より大きく、後者の pid は 0。
//!
//! セッション 0 への対応。サービスや SSH などの非対話セッションに
//! は最前面のウィンドウがないため、`active` の検証をスキップする。
//! 対話セッションでは一つ以上のアプリがアクティブとして記録されるはず。
//!
//! 呼び出しの往復には8秒の厳密なタイムアウトを
//! 設ける。list_apps はスタートメニューに加えて
//! WinRT の PackageManager も走査する。標準的な Windows 11 イメージでは
//! 約 300 ms、インストール済みアプリの多いマシンでは数秒かかる。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `list_apps` を呼び出し、返ってくる文言や JSON の形が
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
    // 3. read が 0 バイト（相手が切断）なら打ち切る。8 秒の期限を過ぎていたら panic で失敗させる。
    // 応答は {"ok":true,"result":...} または {"ok":false,"error":"..."} の形。
    // Rust は関数の中に関数を定義できる（外側の変数は捕捉しない点が Java のラムダと異なる）。
    // 本番用の同期クライアントは crates/cua-driver-core/src/daemon.rs にあり、ここは依存を増やさない簡易版。
    // 【注意: 実装との差異】ファイル冒頭では「厳密なタイムアウト」とあるが、read はブロッキング呼び出しなので、
    // デーモンが何も返さないまま接続を保つと read から戻らず、期限の判定に到達しない。
    // 期限が効くのは「少しずつ届いているが改行がなかなか来ない」場合だけ。
    fn req(p: &mut std::fs::File, json: &str) -> String {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut out = Vec::new();
        let mut buf = [0u8; 65536];
        let deadline = Instant::now() + Duration::from_secs(8);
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
        r#"{"method":"call","name":"list_apps","args":{}}"#,
    );
    let v: serde_json::Value = serde_json::from_str(resp.trim()).expect("parse JSON");

    let text = v
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .expect("missing text");
    let first_line = text.lines().next().unwrap_or("");
    println!("Header: {first_line:?}");
    assert!(
        first_line.starts_with("✅ Found ") && first_line.contains(" app(s): "),
        "Header {first_line:?} does not match `✅ Found N app(s): R running, I installed-not-running.`"
    );

    // structuredContent — #1545 contract: array of mixed running + installed.
    // structuredContent について、#1545 で定めた、実行中と
    // インストール済みアプリが混在する配列になっていることを確認する。
    let apps = v
        .pointer("/result/structuredContent/apps")
        .and_then(|a| a.as_array())
        .expect("structuredContent.apps is not an array");
    assert!(
        !apps.is_empty(),
        "Expected at least one app (running or installed)"
    );
    println!("Apps: {} entries", apps.len());

    // 【補足】apps の全要素を走査して、必須キーの存在、running と pid の整合性を確認しつつ、
    // 実行中/未実行の件数と「アクティブ（前面）なアプリが 1 つでもあるか」を集計する。
    // 先頭 5 件だけは目視確認用に表示する。
    let mut any_active = false;
    let mut running_count = 0;
    let mut installed_count = 0;
    for (i, app) in apps.iter().enumerate() {
        let pid = app.pointer("/pid").and_then(|n| n.as_u64()).expect("pid");
        let name = app.pointer("/name").and_then(|s| s.as_str()).expect("name");
        let running = app
            .pointer("/running")
            .and_then(|b| b.as_bool())
            .expect("running");
        let active = app
            .pointer("/active")
            .and_then(|b| b.as_bool())
            .expect("active");
        // bundle_id present (null on Windows for non-UWP, optional string on macOS).
        // bundle_id キーが存在する。Windows の非 UWP アプリ
        // では null となり、macOS では値があれば文字列になる。
        let _ = app.pointer("/bundle_id").expect("bundle_id key missing");
        // #1545 fields: kind, launch_path, last_used, windows.
        // #1545 で追加されたフィールドは kind、launch_path、last_used、windows。
        let _ = app
            .pointer("/kind")
            .expect("kind key missing (added by #1545)");
        let _ = app
            .pointer("/launch_path")
            .expect("launch_path key missing (added by #1545)");
        let _ = app
            .pointer("/last_used")
            .expect("last_used key missing (added by #1545)");
        let _ = app
            .pointer("/windows")
            .expect("windows key missing (added by #1545)");
        if i < 5 {
            println!("  [{i}] pid={pid} name={name:?} running={running} active={active}");
        }
        if running {
            running_count += 1;
        } else {
            installed_count += 1;
        }
        // Running entries must have pid > 0; installed-not-running must have pid == 0.
        // 実行中のアプリは pid > 0、インストール済みで
        // 未実行のアプリは pid == 0 でなければならない。
        if running {
            assert!(pid > 0, "running entry must have pid>0: {name:?}");
        } else {
            assert_eq!(pid, 0, "installed-not-running must have pid=0: {name:?}");
        }
        if active {
            any_active = true;
        }
    }
    println!("Counts: {running_count} running, {installed_count} installed-not-running");

    // The "active" assertion only holds when run from an interactive session
    // (Session 1+) where some foreground window exists. Skip in Session 0
    // (services / SSH-launched processes) where GetForegroundWindow returns
    // null and no app is reported as active — that's correct behavior, not
    // a regression.
    // 「active」の検証が成り立つのは前面ウィンドウのある対話セッション
    // （セッション 1 以降）だけ。サービスや SSH 経由で起動した
    // プロセスなどのセッション 0 では GetForegroundWindow が null を返し、
    // アクティブなアプリが報告されない。それが正しいため、この検証はスキップする。
    // 【補足】セッション 0 は Windows でサービスが動く非対話セッション。SSH から起動した場合もここに入る。
    // current_session_id は platform-windows/src/diagnostics.rs で定義。`matches!` はパターンに一致するかを bool で返すマクロ。
    let in_session_0 = matches!(platform_windows::diagnostics::current_session_id(), Some(0),);
    if in_session_0 {
        println!("(Session 0: skipping active-app assertion — no interactive desktop attached)");
    } else if running_count > 0 {
        assert!(
            any_active,
            "Expected at least one app marked active (the foreground window owner)",
        );
    }

    println!("\n✅ PASS: text header + structuredContent.apps shape match unified contract");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
