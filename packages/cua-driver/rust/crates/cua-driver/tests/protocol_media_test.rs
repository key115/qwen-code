//! Image / capture / recording tool tests.
//!
//! screenshot (full-display + JPEG), zoom + the zoom→from_zoom click round
//! trip, the recording session lifecycle (start/stop + action.json), recording
//! screenshot capture, the `record_video` flag, trajectory replay, click
//! `debug_image_out`, and the `set_config` screenshot-resize pipeline. Split
//! out of the old monolithic `mcp_protocol_test.rs`; mac/windows pairs merge
//! and branch only where assertions differ.
//!
//! 画像、キャプチャー、記録関連のツールを検証するテスト。
//!
//! ディスプレイ全体と JPEG のスクリーンショット、zoom と from_zoom 付きクリックの対応、
//! 記録セッションの開始・停止と action.json、記録時のスクリーンショット、`record_video` フラグ、
//! 操作履歴の再生、クリックの `debug_image_out`、`set_config` によるスクリーンショットの
//! リサイズ処理を扱う。以前の一体化した `mcp_protocol_test.rs` から独立させ、
//! macOS と Windows の対になったテストをまとめた。検証内容が異なる場合だけ分岐する。

#![cfg(any(target_os = "macos", target_os = "windows"))]

use cua_driver_testkit::RawDriver;

// 【補足】このファイルの役割: 画像を返すツール（screenshot / zoom）と、操作記録（recording、trajectory）系ツールの
// MCP 応答の形を、実際のドライバーを起動して確認する。
// - MCP のツール応答は result.content（テキストや画像の配列。画像は base64 文字列の data と mimeType を持つ）と、
//   result.structuredContent（機械向けの構造化 JSON。width/height/format など）の 2 本立てになっている。
// - 画面キャプチャーは CI 環境（ヘッドレス、Windows のセッション 0、macOS の画面収録権限なし）では失敗しうるため、
//   多くのテストは「キャプチャーできない場合は eprintln! で理由を出して return（実質スキップ）」する作りになっている。
// - 「trajectory（軌跡）」は記録した操作の列。turn-00001/action.json のように 1 操作ごとにフォルダーが作られ、
//   replay_trajectory で再生できる。エージェントの動作の再現・デバッグ・デモに使う。

// 【補足】権限モード unrestricted（承認なしで全ツール実行可）でドライバーを起動する。
// 記録の開始や設定変更など、standard モードでは承認が必要な操作を試すテストで使う。
fn spawn_unrestricted() -> Option<RawDriver> {
    RawDriver::spawn_with_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
    ])
}

// 【補足】Windows 版のスクリーンショット検証。1) 引数なしでディスプレイ全体を取得して content が空でないこと、
// 2) format=jpeg / quality=70 で image/jpeg の画像と width/height/format の structuredContent が返ること。
// JPEG のほうは isError（キャプチャー不可環境）なら検証を飛ばす。macOS では下の 2 テストに分かれている。
#[test]
#[cfg(target_os = "windows")]
fn screenshot() {
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Full-display screenshot (no window_id).
    // window_id を指定せずディスプレイ全体のスクリーンショットを取得する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"screenshot","arguments":{}}
    }));
    let resp = d.recv();
    assert!(resp["error"].is_null(), "Protocol error: {resp:?}");
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "screenshot returned empty content");

    // JPEG format.
    // JPEG 形式で取得する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"screenshot","arguments":{"format":"jpeg","quality":70}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from screenshot jpeg: {resp:?}"
    );
    if !resp["result"]["isError"].as_bool().unwrap_or(false) {
        let content = resp["result"]["content"].as_array().expect("content array");
        let has_jpeg = content.iter().any(|c| {
            c["type"] == "image"
                && c["mimeType"].as_str().unwrap_or("") == "image/jpeg"
                && c["data"].as_str().map(|s| s.len() > 10).unwrap_or(false)
        });
        assert!(
            has_jpeg,
            "Expected image/jpeg in screenshot response: {content:?}"
        );
        let sc = &resp["result"]["structuredContent"];
        assert!(sc["width"].as_f64().unwrap_or(0.0) > 0.0);
        assert!(sc["height"].as_f64().unwrap_or(0.0) > 0.0);
        assert_eq!(sc["format"].as_str().unwrap_or(""), "jpeg");
    }
}

#[test]
#[cfg(target_os = "macos")]
fn screenshot_no_window_id() {
    //! Call screenshot without window_id — should capture the full display and return image content.
    //!
    //! window_id を省いて screenshot を呼ぶ。ディスプレイ全体を
    //! 取得し、画像コンテンツを返すことを期待する。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"screenshot","arguments":{}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from screenshot: {resp:?}"
    );
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(
        !content.is_empty(),
        "screenshot should return at least one content item"
    );
}

#[test]
#[cfg(target_os = "macos")]
fn screenshot_jpeg_format() {
    //! Call screenshot with format=jpeg — should return a JPEG image.
    //!
    //! format=jpeg を指定して screenshot を呼び、JPEG 画像が返ることを確かめる。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"screenshot","arguments":{"format":"jpeg","quality":70}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from screenshot: {resp:?}"
    );
    let content = resp["result"]["content"].as_array().expect("content array");
    let is_error = resp["result"]["isError"].as_bool().unwrap_or(false);
    if !is_error {
        let has_jpeg = content.iter().any(|c| {
            c["type"] == "image"
                && c["mimeType"].as_str().unwrap_or("") == "image/jpeg"
                && c["data"].as_str().map(|s| s.len() > 10).unwrap_or(false)
        });
        assert!(
            has_jpeg,
            "Expected image/jpeg in screenshot response, got: {content:?}"
        );
        // Verify structured content has width and height.
        // 構造化コンテンツに width と height が含まれることを確認する。
        let sc = &resp["result"]["structuredContent"];
        assert!(
            sc["width"].as_f64().unwrap_or(0.0) > 0.0,
            "Expected positive width in structuredContent"
        );
        assert!(
            sc["height"].as_f64().unwrap_or(0.0) > 0.0,
            "Expected positive height in structuredContent"
        );
        assert_eq!(
            sc["format"].as_str().unwrap_or(""),
            "jpeg",
            "Expected format=jpeg"
        );
    }
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn zoom_tool_returns_jpeg() {
    //! Call zoom on a visible window and verify the result contains a JPEG image.
    //! Skips gracefully if no windows are visible (headless environment).
    //!
    //! 表示中のウィンドウに対して zoom を呼び、結果に JPEG 画像が含まれることを
    //! 確認する。ヘッドレス環境などでウィンドウが表示されていなければスキップする。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // List on-screen windows only — off-screen/minimized windows may not be capturable.
    // 画面上のウィンドウだけを列挙する。画面外や最小化した
    // ウィンドウはキャプチャーできない場合がある。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"on_screen_only": true}}
    }));
    let resp = d.recv();
    let windows = resp["result"]["structuredContent"]["windows"]
        .as_array()
        .cloned()
        .unwrap_or_default();

    // Try windows until one captures successfully.
    // キャプチャーに成功するウィンドウが見つかるまで順に試す。
    // 【補足】最大 5 個まで試す。失敗理由は zoom_errors に貯め、最後にスキップか失敗かの判断材料にする。
    // successful_without_jpeg は「エラーではないのに JPEG が無かった」ケースを示し、これはドライバーの不具合なので
    // スキップ扱いにしない（下の if 条件で除外している）。
    let mut found_jpeg = false;
    let mut tried = 0usize;
    let mut zoom_errors: Vec<String> = Vec::new();
    let mut successful_without_jpeg = false;
    for win in windows.iter().take(5) {
        let Some(wid) = win["window_id"].as_u64() else {
            continue;
        };
        tried += 1;

        d.send(&serde_json::json!({
            "jsonrpc":"2.0","id": 2 + tried as u64,"method":"tools/call",
            "params":{"name":"zoom","arguments":{
                "window_id": wid,
                "x1": 0, "y1": 0, "x2": 100, "y2": 100
            }}
        }));
        let r = d.recv();
        if r["result"]["isError"].as_bool().unwrap_or(false) {
            // This window might be off-screen or not capturable — try the next.
            // このウィンドウが画面外にあったりキャプチャーできなかったりする場合は、次を試す。
            let text = r["result"]["content"]
                .as_array()
                .and_then(|items| items.iter().find_map(|c| c["text"].as_str()))
                .unwrap_or("<no error text>")
                .to_owned();
            zoom_errors.push(format!("window_id={wid}: {text}"));
            continue;
        }
        let content = r["result"]["content"].as_array().expect("content array");
        found_jpeg = content.iter().any(|c| {
            c["type"] == "image"
                && c["mimeType"].as_str().unwrap_or("") == "image/jpeg"
                && c["data"].as_str().map(|s| s.len() > 10).unwrap_or(false)
        });
        if !found_jpeg {
            successful_without_jpeg = true;
        }
        if found_jpeg {
            // Also verify structuredContent.
            // structuredContent も検証する。
            let sc = &r["result"]["structuredContent"];
            assert!(
                sc["width"].as_f64().unwrap_or(0.0) > 0.0,
                "Expected positive width: {sc:?}"
            );
            assert!(
                sc["height"].as_f64().unwrap_or(0.0) > 0.0,
                "Expected positive height: {sc:?}"
            );
            assert_eq!(
                sc["format"].as_str().unwrap_or(""),
                "jpeg",
                "Expected format=jpeg: {sc:?}"
            );
            break;
        }
    }

    if tried == 0 {
        eprintln!("No on-screen windows found — skipping zoom test");
        return;
    }
    // 【補足】macOS で全ウィンドウが「screencapture failed」だった場合だけスキップする。
    // テストプロセスがアプリとしてバンドルされておらず、画面収録（TCC）の許可を持たないとこうなるため、
    // 環境要因であってドライバーの不具合ではない、という判断。
    if !found_jpeg
        && !successful_without_jpeg
        && cfg!(target_os = "macos")
        && !zoom_errors.is_empty()
        && zoom_errors
            .iter()
            .all(|e| e.contains("screencapture failed"))
    {
        eprintln!(
            "No visible windows were capturable by the raw unbundled test process — skipping zoom test. \
             Errors: {}",
            zoom_errors.join(" | ")
        );
        return;
    }
    assert!(
        found_jpeg,
        "Expected at least one window to return a valid JPEG from zoom. Errors: {}",
        zoom_errors.join(" | ")
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn zoom_from_zoom_click_round_trip() {
    //! Verify the zoom → from_zoom click pipeline:
    //! 1. click(from_zoom=true) with no zoom context returns the expected error.
    //! 2. zoom() stores context; subsequent click(from_zoom=true) does NOT return
    //!    that error (translation succeeded, even if the click itself may fail).
    //!
    //! zoom から from_zoom 付きクリックまでの処理を確認する。
    //! 1. zoom のコンテキストがない状態で
    //! click(from_zoom=true) を呼ぶと、所定のエラーが返る。
    //! 2. zoom() がコンテキストを保存する。その後の click(from_zoom=true) では座標変換に
    //! 成功するので、クリック自体が失敗したとしても、そのコンテキスト不足のエラーは返らない。
    // 【補足】from_zoom の仕組み: zoom はウィンドウの一部（x1,y1〜x2,y2）を切り出して拡大した画像を返す。
    // LLM はその拡大画像上の座標でクリック位置を指定したいので、click に from_zoom=true を付けると、
    // ドライバーが直前の zoom の範囲と倍率（＝zoom コンテキスト。ドライバー側に保存される）を使って
    // 元のウィンドウ座標に変換してからクリックする。zoom する前に from_zoom を使うと変換元が無いのでエラーになる。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // List on-screen windows to find a target window and pid.
    // 画面上のウィンドウを列挙して対象ウィンドウと PID を特定する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"on_screen_only":true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let Some(win) = wins.iter().find(|w| w["pid"].as_i64().is_some()) else {
        eprintln!("No on-screen windows — skipping from_zoom test");
        return;
    };
    let window_id = win["window_id"].as_u64().unwrap();
    let pid = win["pid"].as_i64().unwrap();

    // Step 1: click with from_zoom=true and NO prior zoom context — expect error.
    // 手順1。事前の zoom コンテキストなし
    // で from_zoom=true のクリックを呼び、エラーを確認する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"click","arguments":{"pid": pid, "window_id": window_id, "x":10.0,"y":10.0,"from_zoom":true}}
    }));
    let resp = d.recv();
    let is_err = resp["result"]["isError"].as_bool().unwrap_or(false);
    let err_text = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
    assert!(
        is_err,
        "Expected error when from_zoom=true with no context, got: {resp:?}"
    );
    assert!(
        err_text.contains("no zoom context"),
        "Expected 'no zoom context' error, got: {err_text}"
    );

    // Step 2: call zoom on that window to store context.
    // 手順2。そのウィンドウに対して zoom を呼んでコンテキストを保存する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"zoom","arguments":{"window_id": window_id, "pid": pid, "x1":0,"y1":0,"x2":50,"y2":50}}
    }));
    let resp = d.recv();
    if resp["result"]["isError"].as_bool().unwrap_or(false) {
        // Window may not be capturable (e.g. system UI) — skip.
        // システム UI など、ウィンドウをキャプチャーできない場合はスキップする。
        eprintln!("zoom failed — skipping from_zoom click test");
        return;
    }
    if !cfg!(target_os = "windows") {
        // Verify zoom returned structured content with width/height.
        // zoom が width と height を含む構造化コンテンツを返したことを確認する。
        let sc = &resp["result"]["structuredContent"];
        assert!(
            sc["width"].as_u64().unwrap_or(0) > 0,
            "zoom should return positive width: {sc:?}"
        );
    }

    // Step 3: click with from_zoom=true — should NOT return the "no zoom context" error.
    // 手順3。from_zoom=true でクリックする。「no zoom context」のエラーは出ないはず。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"click","arguments":{"pid": pid, "window_id": window_id, "x":10.0,"y":10.0,"from_zoom":true}}
    }));
    let resp = d.recv();
    let err_text = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
    // Translation should succeed — if click fails it's for another reason (target app state), not missing context.
    // 座標変換は成功するはず。クリックが失敗しても、コンテキスト
    // 不足以外の理由（対象アプリの状態など）による失敗となる。
    assert!(
        !err_text.contains("no zoom context"),
        "After zoom(), from_zoom click should not say 'no zoom context', got: {err_text}"
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn recording_session() {
    //! Enable recording, invoke a non-read-only tool (recorded), disable, verify action.json written.
    //!
    //! 記録を有効にし、記録対象となる読み取り専用以外のツールを
    //! 実行した後、記録を止め、action.json が書かれたことを確認する。
    // 【補足】読み取り専用ツール（list_windows など）は記録しない仕様なので、状態を変えるツールを 1 回呼ぶ。
    // OS で使うツールが違うのは、各 OS のテスト環境で副作用が小さく確実に成功するものを選んでいるため【推測】。
    // 記録は turn-00001, turn-00002 … と連番フォルダーになり、next_turn は「次に使う番号」なので 1 件記録後は 2 以上になる。
    // 一時ディレクトリ名に PID を含めて、並行実行されるテスト同士の衝突を避けている。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    let tmp_dir =
        std::env::temp_dir().join(format!("cua-driver-rs-rec-test-{}", std::process::id()));
    let tmp_str = tmp_dir.to_string_lossy().to_string();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Enable recording.
    // 記録を有効にする。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"start_recording","arguments":{"output_dir":tmp_str,"record_video":false}}
    }));
    let resp = d.recv();
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "start_recording failed: {resp:?}"
    );
    assert!(resp["result"]["structuredContent"]["enabled"]
        .as_bool()
        .unwrap_or(false));

    // Invoke a non-read-only tool — should be recorded.
    // 読み取り専用ではないツールを呼ぶ。この操作は記録されるはず。
    if cfg!(target_os = "windows") {
        d.send(&serde_json::json!({
            "jsonrpc":"2.0","id":3,"method":"tools/call",
            "params":{"name":"move_cursor","arguments":{"x":100.0,"y":200.0}}
        }));
    } else {
        d.send(&serde_json::json!({
            "jsonrpc":"2.0","id":3,"method":"tools/call",
            "params":{"name":"set_agent_cursor_enabled","arguments":{"enabled":false}}
        }));
    }
    d.recv();

    // get_recording_state — next_turn should advance after one recorded action.
    // get_recording_state を確認する。アクションを1回記録したら next_turn が先に進む。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"get_recording_state","arguments":{}}
    }));
    let resp = d.recv();
    let next_turn = resp["result"]["structuredContent"]["next_turn"]
        .as_u64()
        .unwrap_or(0);
    assert!(next_turn >= 2, "expected next_turn >= 2, got {next_turn}");

    // Disable recording.
    // 記録を無効にする。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"stop_recording","arguments":{}}
    }));
    let resp = d.recv();
    assert!(!resp["result"]["structuredContent"]["enabled"]
        .as_bool()
        .unwrap_or(true));
    // 【補足】drop(d) でドライバープロセスを終了させ、記録ファイルの書き込みを確実に完了させる。
    drop(d);

    // Small sync wait for the write to flush.
    // 書き込みが反映されるまで短時間待つ。
    std::thread::sleep(std::time::Duration::from_millis(50));

    // Verify turn-00001/action.json was written.
    // turn-00001/action.json が作成されたことを確認する。
    let action_path = tmp_dir.join("turn-00001").join("action.json");
    assert!(action_path.exists(), "Expected {action_path:?} to exist");
    let content: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&action_path).unwrap()).unwrap();
    if cfg!(target_os = "windows") {
        assert_eq!(content["tool"].as_str().unwrap_or(""), "move_cursor");
        assert_eq!(content["arguments"]["x"].as_f64().unwrap_or(0.0), 100.0);
    } else {
        assert_eq!(
            content["tool"].as_str().unwrap_or(""),
            "set_agent_cursor_enabled"
        );
        assert_eq!(content["arguments"]["enabled"].as_bool(), Some(false));
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
#[cfg(target_os = "macos")]
fn recording_screenshot_capture() {
    //! When recording is active and a tool call includes a window_id, a screenshot.png
    //! should appear alongside action.json in the turn folder.
    //!
    //! 記録が有効で、ツール呼び出しに window_id があるときは、ターンの
    //! フォルダー内に action.json とともに screenshot.png が生成されるはず。
    // 【補足】録画時のスクリーンショットは「その操作の時点で画面がどう見えていたか」を後から確認するための証跡。
    // PNG の妥当性は、ファイル先頭 4 バイトが PNG のマジックナンバー（\x89PNG）であることで確認している。
    // キャプチャーできないウィンドウもありうるので、PNG が無い場合は検証を飛ばす（action.json は必須）。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    let tmp_dir = std::env::temp_dir().join(format!("cua-driver-rs-rec-ss-{}", std::process::id()));
    let tmp_str = tmp_dir.to_string_lossy().to_string();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Find a capturable on-screen window.
    // キャプチャーできる画面上のウィンドウを探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"on_screen_only":true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    // Prefer windows with non-empty titles (more likely capturable).
    // キャプチャーできる可能性の高い、空でないタイトル付きのウィンドウを優先する。
    let win = wins
        .iter()
        .find(|w| w["pid"].as_i64().is_some() && !w["title"].as_str().unwrap_or("").is_empty())
        .or_else(|| wins.iter().find(|w| w["pid"].as_i64().is_some()));
    let Some(win) = win else {
        eprintln!("No on-screen windows — skipping recording screenshot test");
        return;
    };
    let window_id = win["window_id"].as_u64().unwrap();
    let pid = win["pid"].as_i64().unwrap();

    // Enable recording.
    // 記録を有効にする。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"start_recording","arguments":{"output_dir":tmp_str,"record_video":false}}
    }));
    let resp = d.recv();
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "start_recording failed: {resp:?}"
    );

    // Invoke click (non-read-only) with window_id + pid — recording should capture screenshot.
    // window_id と pid を指定して、読み取り専用ではない click を
    // 実行する。スクリーンショットが記録されるはず。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"click","arguments":{"pid": pid, "window_id": window_id, "x":0.0,"y":0.0}}
    }));
    d.recv(); // result may be error if coords are off-window — that's ok
              // 座標がウィンドウ外なら結果がエラーでもよい。

    // Disable recording.
    // 記録を無効にする。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"stop_recording","arguments":{}}
    }));
    d.recv();
    drop(d);

    std::thread::sleep(std::time::Duration::from_millis(100));

    // action.json must exist.
    // action.json が存在しなければならない。
    let turn_dir = tmp_dir.join("turn-00001");
    let action_path = turn_dir.join("action.json");
    assert!(
        action_path.exists(),
        "Expected action.json at {action_path:?}"
    );
    let content: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&action_path).unwrap()).unwrap();
    assert_eq!(content["tool"].as_str().unwrap_or(""), "click");

    // screenshot.png should exist if screencapture succeeded for this window.
    // そのウィンドウの画面取得に成功していれば screenshot.png が存在するはず。
    let ss_path = turn_dir.join("screenshot.png");
    if !ss_path.exists() {
        eprintln!("screenshot.png not written for window {window_id} (may be uncapturable) — skipping PNG check");
    } else {
        let ss_bytes = std::fs::read(&ss_path).unwrap();
        assert!(!ss_bytes.is_empty(), "screenshot.png should not be empty");
        assert_eq!(
            &ss_bytes[..4],
            b"\x89PNG",
            "screenshot.png should be a valid PNG"
        );

        // click.png should also exist (click at 0,0 with crosshair marker).
        // (0,0) のクリック位置に十字を付けた click.png も存在するはず。
        let click_path = turn_dir.join("click.png");
        if !click_path.exists() {
            eprintln!("click.png not written — skipping click PNG check");
        } else {
            let click_bytes = std::fs::read(&click_path).unwrap();
            assert!(!click_bytes.is_empty(), "click.png should not be empty");
            assert_eq!(
                &click_bytes[..4],
                b"\x89PNG",
                "click.png should be a valid PNG"
            );
        }
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn start_recording_record_video_flag_accepted() {
    //! `record_video` is the new on/off flag (replaces the old
    //! `video_experimental`). Default is true. This test passes
    //! `record_video: false` to bypass the ffmpeg dependency in CI;
    //! we only verify that the schema accepts the call and the
    //! session enters the enabled state. Full video lifecycle is
    //! covered by the manual demo + the per-platform smoke when
    //! ffmpeg is installed.
    //!
    //! `record_video` は、従来の `video_experimental` に代わる新しいオン・オフ指定。既定は true。
    //! CI の ffmpeg 依存を避けるため、このテストは `record_video: false` を渡す。スキーマが
    //! 呼び出しを受け付け、セッションが有効になることまでを確認する。ffmpeg をインストールした
    //! 環境での動画のライフサイクル全体は、手動デモと各 OS のスモークテストで確認する。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    let tmp_dir = std::env::temp_dir().join(format!("cua-driver-rs-recvid-{}", std::process::id()));
    let tmp_str = tmp_dir.to_string_lossy().to_string();
    std::fs::create_dir_all(&tmp_dir).unwrap();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"start_recording","arguments":{
            "output_dir": tmp_str, "record_video": false
        }}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Expected no JSON-RPC error, got: {resp:?}"
    );
    let is_err = resp["result"]["isError"].as_bool().unwrap_or(false);
    assert!(
        !is_err,
        "start_recording with record_video:false should succeed: {resp:?}"
    );

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"stop_recording","arguments":{}}
    }));
    d.recv();
    drop(d);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn replay_trajectory() {
    //! Write a minimal no-GUI trajectory, replay it, verify succeeded=1.
    //! The test daemon deliberately starts with `--no-overlay`, so an
    //! agent-cursor move would correctly refuse before exercising replay.
    //!
    //! GUI を使わない最小限の操作履歴を書いて再生し、succeeded=1 を
    //! 確認する。テストデーモンは意図的に `--no-overlay` で起動するので、
    //! エージェントカーソルを移動させると正しく拒否され、再生を試せないため。
    // 【補足】記録フォーマット（turn-00001/action.json に {"tool", "arguments"}）を手で作り、replay_trajectory に
    // そのディレクトリを渡す。GUI を必要としない start_session を 1 件だけ入れることで、CI でも確実に成功させ、
    // attempted=1 / succeeded=1 / failed=0 の集計が正しいことを確認する。delay_ms=0 は操作間の待ち時間なし。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    let traj_dir =
        std::env::temp_dir().join(format!("cua-driver-rs-replay-{}", std::process::id()));
    let turn_dir = traj_dir.join("turn-00001");
    std::fs::create_dir_all(&turn_dir).unwrap();
    std::fs::write(
        turn_dir.join("action.json"),
        r#"{"tool":"start_session","arguments":{"session":"replay-protocol","capture_scope":"auto"}}"#,
    )
    .unwrap();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"replay_trajectory","arguments":{
            "dir": traj_dir.to_string_lossy(),
            "delay_ms": 0
        }}
    }));
    let resp = d.recv();
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "replay error: {resp:?}"
    );
    let sc = &resp["result"]["structuredContent"];
    assert_eq!(
        sc["attempted"].as_u64().unwrap_or(0),
        1,
        "expected attempted=1"
    );
    assert_eq!(
        sc["succeeded"].as_u64().unwrap_or(0),
        1,
        "expected succeeded=1"
    );
    assert_eq!(sc["failed"].as_u64().unwrap_or(99), 0, "expected failed=0");

    drop(d);
    let _ = std::fs::remove_dir_all(&traj_dir);
}

#[test]
#[cfg(target_os = "macos")]
fn click_debug_image_out() {
    //! click with debug_image_out writes a PNG crosshair file and then proceeds.
    //! Verifies the debug capture path works end-to-end.
    //!
    //! debug_image_out を指定したクリックは、十字印を付けた PNG を書き込んで
    //! から後続の処理を行う。デバッグキャプチャーの一連の動作を確認する。
    // 【補足】debug_image_out は「どこをクリックしようとしたか」を画像で確認するためのデバッグ用引数。
    // クリック位置の座標変換の誤り（Retina のスケール違いなど）を目で見て調べられる。
    // ファイルサイズ 100 バイト超を「中身のある PNG」の目安にしている。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"on_screen_only": true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    // Prefer a window with a non-empty title to avoid uncapturable overlay/system windows.
    // キャプチャーできないシステムウィンドウやオーバーレイを
    // 避けるため、空でないタイトルを持つウィンドウを優先する。
    let Some(win) = wins.and_then(|a| {
        a.iter()
            .find(|w| w["pid"].as_i64().is_some() && !w["title"].as_str().unwrap_or("").is_empty())
            .or_else(|| a.iter().find(|w| w["pid"].as_i64().is_some()))
    }) else {
        eprintln!("No on-screen windows — skipping debug_image_out test");
        return;
    };
    let pid = win["pid"].as_i64().unwrap();
    let wid = win["window_id"].as_u64().unwrap();

    let dbg_path =
        std::env::temp_dir().join(format!("cua-driver-rs-dbg-{}.png", std::process::id()));
    let dbg_path_str = dbg_path.to_string_lossy().to_string();

    // Click with debug_image_out — should write the PNG and then proceed.
    // debug_image_out を指定してクリックする。PNG を書いてから後続の処理に進むはず。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"click","arguments":{
            "pid": pid, "window_id": wid,
            "x": 10.0, "y": 10.0,
            "debug_image_out": dbg_path_str
        }}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from click+debug_image_out: {resp:?}"
    );

    // The tool may return isError if screencapture can't capture this particular window
    // (e.g., overlay windows, system windows). If that happens, skip the PNG check.
    // オーバーレイやシステムのウィンドウなど、そのウィンドウを画面取得できない場合
    // はツールが isError を返すことがある。その場合は PNG の検証を飛ばす。
    let is_error = resp["result"]["isError"].as_bool().unwrap_or(false);
    if is_error {
        let msg = resp["result"]["content"][0]["text"].as_str().unwrap_or("?");
        eprintln!("debug_image_out screenshot failed for this window ({msg}) — skipping PNG check");
        return;
    }

    // Verify the PNG was actually written.
    // PNG が実際に作成されたことを確認する。
    assert!(
        dbg_path.exists(),
        "debug_image_out PNG was not written to {dbg_path:?}"
    );
    let meta = std::fs::metadata(&dbg_path).expect("metadata");
    assert!(
        meta.len() > 100,
        "debug_image_out PNG is suspiciously small"
    );

    let _ = std::fs::remove_file(&dbg_path);
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn set_config_screenshot_resize() {
    //! set_config(max_image_dimension=200) then screenshot — returned image must
    //! have both dimensions ≤ 200. Verifies the ResizeRegistry pipeline end-to-end.
    //!
    //! set_config(max_image_dimension=200) の後にスクリーンショットを撮り、画像の幅・高さが
    //! 両方とも 200 以下であることを求める。ResizeRegistry の処理を通して確認する。
    // 【補足】max_image_dimension は、LLM に送る画像の長辺の上限。大きな画像はトークン消費（＝コストとコンテキスト
    // ウィンドウの圧迫）が大きいため、ドライバー側で縮小してから返す。手順:
    // 1. set_config で上限を 200 に設定 → 2. screenshot の width/height が両方 200 以下 →
    // 3. get_config に 200 が反映されている、の順に確認する。
    // `let (Some(w), Some(h)) = (...) else {...}` はタプルに対する let-else で、両方取れたときだけ先へ進む。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Set a tiny max_image_dimension so the full display screenshot will be resized.
    // ディスプレイ全体のスクリーンショットがリサイズされる
    // よう、小さな max_image_dimension を設定する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"set_config","arguments":{"max_image_dimension":200}}
    }));
    let resp = d.recv();
    assert!(resp["error"].is_null(), "set_config failed: {resp:?}");
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "set_config returned error: {resp:?}"
    );

    // Capture full display; must be ≤ 200 px in both dimensions.
    // ディスプレイ全体をキャプチャーし、縦横とも 200 px 以下になることを確認する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"screenshot","arguments":{}}
    }));
    let resp = d.recv();
    assert!(resp["error"].is_null(), "screenshot failed: {resp:?}");
    // A screenshot can be unavailable in a non-interactive session (Session 0 on
    // Windows, no display) — there's nothing to resize, so skip rather than fail.
    // (The old Windows mirror lacked this skip and asserted unconditionally; it
    // had never been run in such an environment.)
    // Windows のセッション 0 やディスプレイのない環境など、対話操作の
    // できないセッションではスクリーンショットを取得できない場合がある。その場合は
    // リサイズする画像がなく、失敗とせずスキップする。旧 Windows 版のテストはこの
    // 分岐がなく常に検証していたが、そのような環境では一度も実行されていなかった。
    if resp["result"]["isError"].as_bool().unwrap_or(false) {
        eprintln!("screenshot unavailable — skipping resize assertion: {resp:?}");
        return;
    }
    let (Some(w), Some(h)) = (
        resp["result"]["structuredContent"]["width"].as_u64(),
        resp["result"]["structuredContent"]["height"].as_u64(),
    ) else {
        eprintln!("screenshot returned no dimensions — skipping resize assertion: {resp:?}");
        return;
    };
    assert!(
        w <= 200,
        "screenshot width {w} should be ≤ 200 after max_image_dimension=200"
    );
    assert!(
        h <= 200,
        "screenshot height {h} should be ≤ 200 after max_image_dimension=200"
    );

    // get_config should reflect the updated value.
    // get_config が更新後の値を返すはず。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"get_config","arguments":{}}
    }));
    let resp = d.recv();
    let dim = resp["result"]["structuredContent"]["max_image_dimension"].as_u64();
    assert_eq!(
        dim,
        Some(200),
        "get_config should reflect max_image_dimension=200"
    );
}
