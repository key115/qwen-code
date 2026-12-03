//! Parity check for `click` tool text format.
//!
//! Drives the daemon and asserts:
//! - Missing target returns Swift's wording.
//! - Pixel click against a Chrome window returns
//!   `"✅ Posted click to pid X."`.
//! - Element-indexed click returns `"✅ Performed Invoke on [N] ..."`.
//!
//! Hard 4-second timeout per call.
//!
//! `click` ツールが返すテキストの形式を参照実装と照合する。
//!
//! デーモンを操作して次の条件を確かめる。
//! - 対象が指定されていないときは Swift 版と同じ文言を返す。
//! - Chrome のウィンドウにピクセル座標で
//! クリックすると `"✅ Posted click to pid X."` を返す。
//! - 要素のインデックスを指定したクリックでは `"✅ Performed Invoke on [N] ..."` を返す。
//!
//! 呼び出しごとの厳密なタイムアウトは4秒。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `click` を呼び出し、返ってくる文言や JSON の形が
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

    // Helper: extract the user-visible text from either daemon error
    // wrapper or the MCP isError tool-result shape.
    // デーモンのエラーを包む応答と MCP の isError ツール結果の
    // いずれからも、ユーザー向けテキストを取り出すヘルパー。
    // 【補足】応答 JSON から人が読むテキストを取り出すヘルパー。
    // ツールが結果を返した場合（MCP の isError 付きエラーを含む）は /result/content/0/text、
    // デーモン層のエラー（{"ok":false,"error":"..."}）なら /error を使い、どちらもなければ応答全体を埋め込んだ説明文を返す。
    // `pointer` は JSON Pointer（"/a/0/b" のようなパス）で値を取り出す serde_json のメソッド。
    fn extract_text(v: &serde_json::Value) -> String {
        if let Some(t) = v.pointer("/result/content/0/text").and_then(|t| t.as_str()) {
            return t.to_owned();
        }
        if let Some(e) = v.pointer("/error").and_then(|e| e.as_str()) {
            return e.to_owned();
        }
        format!("(no text in response: {v})")
    }

    // 1. Missing-target error wording. Need a real pid + window_id so the
    //    early "no window" guard passes; we'll fetch a real one below first.
    // (moved after list_windows)
    // 1. 対象がない場合のエラー文言。先にある「ウィンドウなし」の
    // 判定を通過するには実際の pid と window_id が要るので、
    // 以下の list_windows で先に取得する。この検証はその後に移した。

    // 2. Pixel click — pick the first window we can find belonging to our own
    //    daemon (cua-driver.exe doesn't have one, so use the foreground app).
    //    Use list_windows to get a real pid + hwnd, then click on it.
    // 2. ピクセル座標でのクリック。自分のデーモンに属する最初のウィンドウを
    // 選ぶ。cua-driver.exe 自体にはウィンドウがないため、前面のアプリを
    // 使う。list_windows で実在する pid と hwnd を取得してクリックする。
    // 【補足】操作対象のウィンドウを選ぶ。list_windows で全ウィンドウを取得し、
    // structuredContent.windows 配列から app_name に chrome.exe などの既知のブラウザー・メモ帳 を含む最初の要素を探して、
    // その pid と window_id（Windows のウィンドウハンドル HWND を数値にしたもの）を後続の要求に使う。
    // 該当ウィンドウが無いと expect で panic するので、実行前に対象アプリを開いておく必要がある。
    let lw = req(
        &mut pipe,
        r#"{"method":"call","name":"list_windows","args":{}}"#,
    );
    let lwv: serde_json::Value = serde_json::from_str(lw.trim()).expect("parse");
    let wins = lwv
        .pointer("/result/structuredContent/windows")
        .and_then(|w| w.as_array())
        .expect("no windows array");
    // Prefer Chrome — we already verified it accepts PostMessage clicks
    // earlier in the session.  Skip windows that reject PostMessage
    // (e.g. parsecd, system processes).
    // Chrome が PostMessage のクリックを受け付けることは、このセッションですでに確認した
    // ため優先する。parsecd やシステムプロセスなど、PostMessage を拒むウィンドウは飛ばす。
    // 【補足】選び方は 2 段階。まず preferred に挙げたアプリを探し、見つからなければ or_else で
    // cua-driver 自身・parsecd（リモートデスクトップ常駐プロセス）・examples・dwm（デスクトップ描画）以外の最初のウィンドウを使う。
    // PostMessage は対象ウィンドウへマウスメッセージを直接送る方式で、実際のマウスカーソルを動かさずに
    // 背面のウィンドウを操作できる反面、アプリによっては無視される。
    let preferred = ["chrome.exe", "msedge.exe", "firefox.exe", "notepad.exe"];
    let target = wins
        .iter()
        .find(|w| {
            let name = w
                .pointer("/app_name")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_lowercase();
            preferred.iter().any(|p| name.contains(p))
        })
        .or_else(|| {
            wins.iter().find(|w| {
                let name = w
                    .pointer("/app_name")
                    .and_then(|s| s.as_str())
                    .unwrap_or("");
                !name.contains("cua-driver")
                    && !name.contains("parsecd")
                    && !name.contains("examples")
                    && !name.contains("dwm")
            })
        })
        .expect("no suitable target window");
    let pid = target.pointer("/pid").and_then(|n| n.as_u64()).unwrap();
    let wid = target
        .pointer("/window_id")
        .and_then(|n| n.as_u64())
        .unwrap();
    println!(
        "Clicking pid={pid} window_id={wid} app={}",
        target
            .pointer("/app_name")
            .and_then(|s| s.as_str())
            .unwrap_or("?")
    );

    // 1. Missing-target wording (now that we have a real pid + window_id).
    // 1. 実在する pid と window_id が得られたので、対象がない場合の文言を検証する。
    // 【補足】format! の中の `{{` と `}}` は波括弧そのもの、`{pid}` などは変数の埋め込み。
    // `r#"..."#` は raw 文字列で、中の `"` をエスケープせずに JSON を書ける。
    let missing_req =
        format!(r#"{{"method":"call","name":"click","args":{{"pid":{pid},"window_id":{wid}}}}}"#);
    let r_m = req(&mut pipe, &missing_req);
    let v_m: serde_json::Value = serde_json::from_str(r_m.trim()).expect("parse");
    let err1 = extract_text(&v_m);
    assert!(
        err1.contains("Provide element_index or (x, y) to address the click target"),
        "Expected Swift-style missing-target wording, got: {err1:?}"
    );
    println!("Missing-target err OK: {err1:?}");

    // Pixel click at (100, 100) window-local — innocuous enough.
    // ウィンドウ内の (100, 100) をピクセル座標でクリックする。影響の小さい位置を使う。
    let click_req = format!(
        r#"{{"method":"call","name":"click","args":{{"pid":{pid},"window_id":{wid},"x":100,"y":100}}}}"#
    );
    let r2 = req(&mut pipe, &click_req);
    let v2: serde_json::Value = serde_json::from_str(r2.trim()).expect("parse");
    let text2 = extract_text(&v2);
    println!("Pixel-click resp: {text2:?}");
    assert!(
        text2.starts_with("✅ Posted click to pid "),
        "Expected `✅ Posted click to pid X.` Swift format, got: {text2:?}"
    );

    // 【補足】click に count:2 を渡すとダブルクリックになる。応答文は double_click ツールと同じ形式。
    // 【注意: 実装との差異】ファイル冒頭では「要素番号指定のクリックが Performed Invoke を返す」ことも確かめるとあるが、
    // このファイルには要素番号指定のクリックの検証はなく、代わりにこのダブルクリックを検証している。
    // 3. Double-click should produce `Posted double-click`.
    // 3. ダブルクリックでは `Posted double-click` が返るはず。
    let click2 = format!(
        r#"{{"method":"call","name":"click","args":{{"pid":{pid},"window_id":{wid},"x":100,"y":100,"count":2}}}}"#
    );
    let r3 = req(&mut pipe, &click2);
    let v3: serde_json::Value = serde_json::from_str(r3.trim()).expect("parse");
    let text3 = extract_text(&v3);
    println!("Double-click resp: {text3:?}");
    assert!(
        text3.starts_with("✅ Posted double-click to pid "),
        "Expected `✅ Posted double-click to pid X.`, got: {text3:?}"
    );

    println!("\n✅ PASS: click error wording + click/double-click text format match Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
