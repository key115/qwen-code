//! Parity check for `launch_app`.
//!
//! Launches Notepad (safe target) in background, asserts:
//! - Text starts with `"✅ Launched ... (pid <N>) in background."`
//! - structuredContent has `{pid, bundle_id, name, running, active, windows}`
//! - `active: false` (Swift's background-launch invariant)
//! - At least one entry in `windows` array OR `windows: []` if the window
//!   didn't materialize within the 5×200ms retry budget.
//!
//! On Win11 we additionally try the packaged-app path: an explicit AUMID
//! via `bundle_id` should return a non-stub pid (i.e. the real Notepad
//! UWP process). The legacy `notepad.exe` smoke-test above stays for
//! Win10 / non-packaged-Notepad coverage; both should pass on Win11
//! because the plain `name` path now goes through the AppsFolder
//! lookup first.
//!
//! Cleans up: terminates the launched pid before exit.
//!
//! `launch_app` の動作を参照実装と照合する。
//!
//! 安全な対象としてメモ帳をバックグラウンドで起動し、次の点を確かめる。
//! - テキストの先頭が `"✅ Launched ... (pid <N>) in background."` と一致する。
//! - structuredContent に `{pid, bundle_id, name, running, active, windows}` がある。
//! - `active: false` は Swift 版のバックグラウンド起動で維持する条件。
//! - `windows` 配列に少なくとも1件あるか、200 ms ごとに
//! 5回再試行してもウィンドウが現れなければ `windows: []` になる。
//!
//! Windows 11 ではパッケージアプリの経路も試す。`bundle_id` で明示的に AUMID を渡せば、
//! スタブではなく実際の UWP 版メモ帳の PID が返るはず。Windows 10 やパッケージ化さ
//! れていないメモ帳用には、上の `notepad.exe` を使う従来のスモークテストを残す。現在は
//! 単なる `name` の指定も先に AppsFolder を検索するため、Windows 11 では両方とも成功するはず。
//!
//! 後片付けとして、テストが終わる前に起動した PID を終了する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `launch_app` を呼び出し、返ってくる文言や JSON の形が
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
    // 【注意: 実装との差異】ファイル冒頭では「厳密なタイムアウト」とあるが、read はブロッキング呼び出しなので、
    // デーモンが何も返さないまま接続を保つと read から戻らず、期限の判定に到達しない。
    // 期限が効くのは「少しずつ届いているが改行がなかなか来ない」場合だけ。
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

    // 1. Missing target error
    // 1. 対象がない場合のエラー。
    let r0 = req(
        &mut pipe,
        r#"{"method":"call","name":"launch_app","args":{}}"#,
    );
    let v0: serde_json::Value = serde_json::from_str(r0.trim()).expect("parse");
    // 【補足】エラーはツール層なら /result/content/0/text、デーモン層なら /error に入るので、両方を順に探す。
    let err0 = v0
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .or_else(|| v0.pointer("/error").and_then(|e| e.as_str()))
        .unwrap_or("");
    assert!(
        err0.contains("Provide either bundle_id or name to identify the app to launch"),
        "Missing-target error doesn't match Swift wording: {err0:?}"
    );
    println!("Missing-target err OK: {err0:?}");

    // 2. Launch Notepad
    // 2. メモ帳を起動する。
    let resp = req(
        &mut pipe,
        r#"{"method":"call","name":"launch_app","args":{"name":"notepad.exe"}}"#,
    );
    let v: serde_json::Value = serde_json::from_str(resp.trim()).expect("parse");
    let text = v
        .pointer("/result/content/0/text")
        .and_then(|t| t.as_str())
        .expect("missing text");
    println!("Launch resp text:\n{text}");

    // 【補足】応答テキストは複数行（起動結果とウィンドウ一覧など）なので、1 行目だけを形式チェックする。
    let header = text.lines().next().unwrap_or("");
    assert!(
        header.starts_with("✅ Launched ")
            && header.contains(" (pid ")
            && header.ends_with("in background."),
        "Header {header:?} doesn't match Swift format `✅ Launched <name> (pid X) in background.`"
    );

    let pid = v
        .pointer("/result/structuredContent/pid")
        .and_then(|n| n.as_u64())
        .expect("pid");
    let name = v
        .pointer("/result/structuredContent/name")
        .and_then(|s| s.as_str())
        .expect("name");
    let running = v
        .pointer("/result/structuredContent/running")
        .and_then(|b| b.as_bool())
        .expect("running");
    let active = v
        .pointer("/result/structuredContent/active")
        .and_then(|b| b.as_bool())
        .expect("active");
    let windows = v
        .pointer("/result/structuredContent/windows")
        .and_then(|w| w.as_array())
        .expect("windows");
    let bundle_id = v
        .pointer("/result/structuredContent/bundle_id")
        .expect("bundle_id key");

    println!("Structured: pid={pid} name={name:?} running={running} active={active} windows={} bundle_id={bundle_id}", windows.len());

    assert!(
        pid > 0,
        "pid must be captured (ShellExecuteEx pid or packaged-app pid)"
    );
    assert!(running, "running must be true");
    assert!(
        !active,
        "active must be false (background launch — Swift's invariant)"
    );
    // bundle_id is either null (plain Win32 launch — Win10 / unpackaged
    // Notepad) or an AUMID string (Win11 — `notepad` resolved through
    // shell:AppsFolder to the packaged Notepad). Both are correct.
    // bundle_id は、通常の Win32 起動（Windows 10 またはパッケージ化し
    // ていないメモ帳）なら null。Windows 11 で `notepad` が shell:AppsFolder を
    // 介してパッケージ版のメモ帳に解決された場合は AUMID 文字列。どちらも正しい。
    assert!(
        bundle_id.is_null() || bundle_id.as_str().map(|s| s.contains('!')).unwrap_or(false),
        "bundle_id must be null OR an AUMID (`pkg!app`); got {bundle_id}"
    );

    // Cleanup: kill notepad.
    // 後片付けとしてメモ帳を終了する。
    std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/F"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok();

    // 【補足】AUMID（Application User Model ID）は、ストアアプリ（UWP/パッケージアプリ）を識別する
    // 「パッケージファミリー名!アプリID」形式の文字列。macOS のバンドル ID に相当するため bundle_id 引数で渡す。
    // 3. AUMID path (Win11 only — skipped silently on Win10 since the
    //    AUMID won't be installed there).
    // 3. AUMID の経路を確認する。Windows 11 専用で、AUMID が
    // インストールされていない Windows 10 では何も表示せずスキップする。
    let aumid = "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App";
    let resp_aumid = req(
        &mut pipe,
        &format!(r#"{{"method":"call","name":"launch_app","args":{{"bundle_id":"{aumid}"}}}}"#),
    );
    let v_aumid: serde_json::Value = serde_json::from_str(resp_aumid.trim()).expect("parse");
    let pid_aumid = v_aumid
        .pointer("/result/structuredContent/pid")
        .and_then(|n| n.as_u64());
    let bundle_id_aumid = v_aumid.pointer("/result/structuredContent/bundle_id");

    // Always reap the pid first — even if the bundle_id round-trip
    // check below fails, leaving Notepad running across runs would
    // pollute later parity invocations.
    // PID は必ず先に回収する。以下の bundle_id の往復確認で失敗しても、
    // メモ帳を起動したまま残すと、その後の互換性検証に影響するため。
    if let Some(p) = pid_aumid.filter(|p| *p > 0) {
        std::process::Command::new("taskkill")
            .args(["/PID", &p.to_string(), "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .ok();
    }

    // 【補足】結果は 2 通り。
    // - Some: 起動に成功した。pid が正の値で、bundle_id が渡した AUMID と同じであることを確認する。
    // - None: エラーだった。そのエラーが「未インストール」か「セッション 0」によるものなら許容してスキップ、
    //   それ以外の原因なら本当の不具合（回帰）として assert! で失敗させる。
    match bundle_id_aumid {
        Some(b) => {
            let p = pid_aumid.expect("pid must be present when bundle_id is");
            assert!(p > 0, "AUMID launch returned bundle_id but pid={p}");
            println!("AUMID launch returned pid={p}, bundle_id={b}");
            assert_eq!(
                b.as_str(),
                Some(aumid),
                "bundle_id must round-trip the AUMID passed in"
            );
        }
        None => {
            // No bundle_id in structuredContent — the AUMID launch
            // returned an error (the daemon serialises tool errors as
            // {ok:false, error:"…"}, no `result` field). Inspect the
            // error text: the *only* acceptable cause for skipping is
            // "this AUMID is not installed on this host" (Win10, or a
            // stripped Win11 image without packaged Notepad). Anything
            // else — COM init failure, IApplicationActivationManager
            // broken, packaging metadata corrupt — is a real regression
            // that must surface, not be swallowed.
            // structuredContent に bundle_id がなければ AUMID での起動がエラーを返した
            // ことになる。デーモンはツールのエラーを {ok:false, error:"…"} に変換し、
            // `result` フィールドを含めない。エラー文を調べ、Windows 10 やパッケージ版のメモ帳を
            // 除いた Windows 11 などで「このホストには AUMID がインストールされていない」場合
            // だけスキップする。COM の初期化失敗、IApplicationActivationManager の障害、
            // パッケージメタデータの破損などは実際の回帰として報告する必要がある。
            let err_text = v_aumid
                .pointer("/error")
                .and_then(|e| e.as_str())
                .or_else(|| {
                    v_aumid
                        .pointer("/result/content/0/text")
                        .and_then(|t| t.as_str())
                })
                .unwrap_or("");
            let err_lower = err_text.to_lowercase();
            // Windows surfaces "AUMID not registered for current user"
            // as E_INVALIDARG (HRESULT 0x80070057, "The parameter is
            // incorrect."). That HRESULT *is* the canonical sentinel for
            // "not installed" from ActivateApplication. Also accept the
            // human-readable substrings in case a wrapper rephrases.
            // 現在のユーザーに AUMID が登録されていない場合、Windows は E_INVALIDARG
            // （HRESULT 0x80070057、「The parameter is incorrect.」）を返す。
            // ActivateApplication において未インストールを表す標準の判定値はこの HRESULT。
            // ラッパーが言い換えた場合に備え、人が読める部分文字列の一致も認める。
            let looks_like_not_installed = err_lower.contains("not installed")
                || err_lower.contains("not found")
                || err_lower.contains("not registered")
                || err_text.contains("0x80070057")
                || err_text.contains("E_INVALIDARG")
                || err_lower.contains("the parameter is incorrect");
            // Session-0 short-circuit: UWP activation in non-interactive
            // sessions (services / SSH) fails fast with a descriptive
            // error rather than hanging. This is correct behavior, not a
            // regression — accept it the same way we accept "not installed".
            // セッション 0 での早期終了。サービスや SSH などの非対話セッションで UWP を
            // アクティブ化する場合、待ち続けず理由を示して失敗するのが
            // 正しい。回帰ではないため、未インストールの場合と同様に扱う。
            let looks_like_session_0 =
                err_lower.contains("interactive session") || err_lower.contains("session 0");
            assert!(
                looks_like_not_installed || looks_like_session_0,
                "AUMID launch of {aumid:?} failed with an unexpected error \
                 (not 'not installed' or 'Session 0' signal): {err_text:?}"
            );
            if looks_like_session_0 {
                println!("AUMID path: skipped — running in Session 0 (UWP needs interactive desktop) ({err_text:?})");
            } else {
                println!("AUMID path: packaged Notepad not installed on this host; skipped ({err_text:?})");
            }
        }
    }

    println!("\n✅ PASS: launch_app text format, pid capture, and Swift invariants verified");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
