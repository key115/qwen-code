//! Optional integration tests against a live LibreOffice Writer instance.
//!
//! This file is intentionally not part of the canonical Windows run-all path:
//! it requires LibreOffice to be installed on the machine. Run it explicitly on
//! images that include LibreOffice.
//!
//! Regression-guards the VCL/SAL gaps the vision-only LO Writer flow
//! surfaced (manually validated during the PR #1708 follow-up
//! exploration). Each test asserts the *current* gap — it will fail
//! loudly if cua-driver later closes the underlying gap, prompting
//! a flip of the assertion.
//!
//! ## Tests in this file
//!
//! 1. **`harness_lo_vcl_font_color_split_button_exposes_expand`** —
//!    Font Color SplitButton reports `actions=[invoke,expand]`.
//!
//! 2. **`harness_lo_vcl_font_color_expand_opens_picker`** — click
//!    with `action:"expand"` opens a SALTMPSUBFRAME picker.
//!
//! 3. **`harness_lo_vcl_modal_input_roundtrip_works`** — SAL/VCL
//!    modal (Find & Replace) accepts SendInput, snapshot has actionable
//!    elements (no more skip stub).
//!
//! 4. **`harness_lo_vcl_all_toolbar_split_buttons_expose_expand`** —
//!    *every* toolbar SplitButton in Writer has `expand` (not just
//!    Font Color). Guards `msaa::actions_for` BUTTONDROPDOWN family.
//!
//! 5. **`harness_lo_vcl_color_pick_green_end_to_end`** — full
//!    workflow: type text → select → open Font Color → click Green →
//!    picker closes (proves color landed).
//!
//! 6. **`harness_lo_vcl_recovery_dialog_walks_via_msaa`** — Document
//!    Recovery dialog (SALFRAME class) still walks via MSAA, exposes
//!    "Discard All" + "Recover Selected" buttons. Guards the
//!    routing change for the pre-existing Recovery-dialog flow.
//!
//! 7. **`harness_lo_vcl_calc_msaa_smoke`** — LO Calc (different app
//!    surface on the same VCL base) also walks via MSAA with ≥15
//!    SplitButtons exposing `expand`. Confirms the path generalizes
//!    beyond Writer.
//!
//! ## How to run
//!
//! Local (requires LibreOffice installed):
//!   cargo test -p cua-driver --test harness_libreoffice_test -- --ignored --nocapture
//!
//! Tests skip cleanly if `swriter.exe` isn't on disk at one of the
//! standard install locations (override via `LO_SWRITER_EXE`).
//!
//! 実際に起動した LibreOffice Writer を対象とする任意の統合テスト。
//!
//! LibreOffice がインストールされている必要があるため、Windows の標準の
//! 一括実行には含めていない。LibreOffice を含むイメージで個別に実行する。
//!
//! 画面画像だけを使った LibreOffice Writer の操作で分かった VCL/SAL の制約を検証する
//! （PR #1708 に続く調査で手動確認済み）。各テストは現時点の制約があることを検証するので、
//! 後に cua-driver 側で解消されたときは明確に失敗し、期待値を逆にすべきことが分かる。
//!
//! ## このファイルのテスト
//!
//! 1. **`harness_lo_vcl_font_color_split_button_exposes_expand`**。
//! Font Color の SplitButton が `actions=[invoke,expand]` を報告する。
//!
//! 2. **`harness_lo_vcl_font_color_expand_opens_picker`**。`action:"expand"` を
//! 指定してクリックすると、SALTMPSUBFRAME の色選択ウィンドウが開く。
//!
//! 3. **`harness_lo_vcl_modal_input_roundtrip_works`**。SAL/VCL の
//! モーダルダイアログ（検索と置換）が SendInput を受け付け、スナップショットで
//! 操作可能な要素を取得できる。以前のように探索を省略するスタブを返すことはない。
//!
//! 4. **`harness_lo_vcl_all_toolbar_split_buttons_expose_expand`**。
//! Font Color を含む Writer のツールバーの全 SplitButton が `expand` を
//! 備える。`msaa::actions_for` の BUTTONDROPDOWN 系の処理を検証する。
//!
//! 5. **`harness_lo_vcl_color_pick_green_end_to_end`**。テキストを
//! 入力して選択し、Font Color を開いて Green をクリックする。
//! 色選択ウィンドウが閉じたことで、選んだ色が適用されたと判断する。
//!
//! 6. **`harness_lo_vcl_recovery_dialog_walks_via_msaa`**。ドキュメントの
//! 回復ダイアログ（SALFRAME クラス）を引き続き MSAA でたどれ、「Discard All」と
//! 「Recover Selected」ボタンを取得できる。経路を変更しても従来の回復操作が動くことを確認する。
//!
//! 7. **`harness_lo_vcl_calc_msaa_smoke`**。同じ VCL を使う別のアプリである
//! LibreOffice Calc でも MSAA でツリーをたどれ、少なくとも 15 個の SplitButton が
//! `expand` を公開する。この経路が Writer 以外にも使えることを確認する。
//!
//! ## 実行方法
//!
//! ローカルでは LibreOffice をインストールしたうえで、上記の Cargo コマンドを実行する。
//!
//! 標準のインストール先に `swriter.exe` が見つからなければ、テストを
//! 正常にスキップする。`LO_SWRITER_EXE` で別の場所を指定できる。

#![cfg(target_os = "windows")]

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

use cua_driver_testkit::{Driver, McpDriver};

// ── LO paths ─────────────────────────────────────────────────────────────────
// LibreOffice のパス

/// LO Writer executable. Honour `LO_SWRITER_EXE` env override (for CI
/// images with non-default install paths), otherwise probe the two
/// standard locations.
///
/// LibreOffice Writer の実行ファイル。既定と異なるパスを使う CI イメージでは
/// 環境変数 `LO_SWRITER_EXE` の指定を優先し、それ以外は標準の 2 か所を調べる。
fn swriter_exe() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("LO_SWRITER_EXE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    for candidate in [
        r"C:\Program Files\LibreOffice\program\swriter.exe",
        r"C:\Program Files (x86)\LibreOffice\program\swriter.exe",
    ] {
        let pb = PathBuf::from(candidate);
        if pb.exists() {
            return Some(pb);
        }
    }
    None
}

/// LO Calc executable, same probe shape as `swriter_exe()`.
///
/// LibreOffice Calc の実行ファイル。`swriter_exe()` と同じ方法でパスを探す。
fn scalc_exe() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("LO_SCALC_EXE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    for candidate in [
        r"C:\Program Files\LibreOffice\program\scalc.exe",
        r"C:\Program Files (x86)\LibreOffice\program\scalc.exe",
    ] {
        let pb = PathBuf::from(candidate);
        if pb.exists() {
            return Some(pb);
        }
    }
    None
}

// ── fixture ──────────────────────────────────────────────────────────────────
// フィクスチャー

/// Live LO Writer session: the long-lived MCP driver plus the located
/// Writer window. The driver's reaper kills the driver and the spawned
/// writer on drop; the extra soffice.bin sweep below clears the SAL/VCL
/// background daemon that outlives the launcher so the next test starts
/// clean.
///
/// 稼働中の LibreOffice Writer を操作するテストセッション。存続期間の
/// 長い MCP ドライバーと、特定した Writer ウィンドウを保持する。破棄時には終了処理で
/// ドライバーと起動した Writer を停止する。ランチャーの終了後も残る SAL/VCL の
/// バックグラウンドデーモン soffice.bin は下の処理で別途終了させ、次のテストを初期状態から始める。
struct LoSession {
    driver: McpDriver,
    writer_pid: u32,
    writer_wid: u64,
}

impl Drop for LoSession {
    fn drop(&mut self) {
        // SAL/VCL soffice.bin daemon hangs around after the parent exits;
        // best-effort sweep via taskkill so the next test starts clean.
        // SAL/VCL の soffice.bin デーモンは親プロセスが終了しても残るため、
        // 次のテストを初期状態から始められるよう、taskkill による終了を試みる。
        let _ = Command::new("taskkill")
            .args(["/F", "/IM", "soffice.bin"])
            .output();
        std::thread::sleep(Duration::from_millis(800));
    }
}

fn setup() -> Option<LoSession> {
    let writer = match swriter_exe() {
        Some(p) => p,
        None => {
            eprintln!("LibreOffice swriter.exe not found — set LO_SWRITER_EXE or install LO");
            return None;
        }
    };

    // Sweep any leftover soffice.bin from a prior run so this test gets
    // a fresh writer pid + clean recovery state.
    // 前回の実行から残っている soffice.bin を終了し、新しい Writer
    // の PID と、前回の回復状態を引き継がない環境でテストを始める。
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "soffice.bin"])
        .output();
    std::thread::sleep(Duration::from_millis(800));

    let mut driver = McpDriver::spawn()?;

    // `-norestore` skips the Document Recovery dialog (which would
    // block the Writer top-level window from ever appearing if the
    // previous LO session crashed). `-nologo` skips the splash screen.
    // `-norestore` でドキュメントの回復ダイアログを省略する。前回の LibreOffice セッションが
    // クラッシュしていると、このダイアログのために Writer の最上位ウィンドウが
    // 表示されない可能性がある。`-nologo` はスプラッシュ画面を省略する。
    driver
        .reaper()
        .spawn(
            Command::new(&writer)
                .args(["-norestore", "-nologo"])
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
        )
        .ok()?;
    // LO launches via soffice.bin background daemon, then forks the
    // actual writer process. The pid we just spawned is the launcher;
    // the real writer is a child. Poll list_apps via cua-driver to
    // find it.
    // LibreOffice はバックグラウンドデーモン soffice.bin を経由して起動し、
    // 実際の Writer プロセスを子として生成する。直前に起動した PID はランチャーの
    // ものなので、cua-driver の list_apps を繰り返し呼んで子プロセスを探す。
    std::thread::sleep(Duration::from_secs(3));

    // Find the LO Writer window by title — its owning pid is the
    // soffice.bin daemon (NOT the launcher pid above). Poll up to
    // 30 s for the recovery dialog (if any) + main window to appear.
    // Writer ウィンドウをタイトルで探す。所有者の PID は上のランチャーでは
    // なく soffice.bin デーモンのもの。回復ダイアログ（表示される
    // 場合）とメインウィンドウが現れるまで最大 30 秒間ポーリングする。
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        let resp = driver.call("list_windows", serde_json::json!({}));
        if let Some(wins) = resp.structured()["windows"].as_array() {
            for w in wins {
                let title = w["title"].as_str().unwrap_or("");
                let app = w["app_name"].as_str().unwrap_or("");
                if app.contains("soffice") && title.contains("LibreOffice Writer") {
                    let pid = w["pid"].as_u64().unwrap_or(0) as u32;
                    let wid = w["window_id"].as_u64().unwrap_or(0);
                    if pid > 0 && wid > 0 {
                        return Some(LoSession {
                            driver,
                            writer_pid: pid,
                            writer_wid: wid,
                        });
                    }
                }
            }
        }
        if std::time::Instant::now() > deadline {
            eprintln!("Writer window did not appear within 30 s");
            return None;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

// ── Test 1: Font Color SplitButton exposes `expand` via MSAA fallback ───────
// テスト 1 では、MSAA の代替経路で Font Color の
// SplitButton が `expand` を公開することを確かめる。

/// Confirms the MSAA fallback (`platform-windows/src/msaa.rs`) lets
/// cua-driver see VCL toolbar SplitButtons' dropdown halves.
///
/// Before the MSAA fallback landed: UIA's MSAA→UIA proxy collapsed
/// `ROLE_SYSTEM_BUTTONDROPDOWN` (0x38) to a featureless `SplitButton`
/// with `actions=[invoke]` — agents could re-fire the press half but
/// not open the picker. After the MSAA fallback: SAL-class windows
/// walk via oleacc's `AccessibleObjectFromWindow`, which preserves
/// the BUTTONDROPDOWN role, and cua-driver maps it to
/// `actions=[invoke,expand]`. The `click` tool's `action:"expand"`
/// case clicks the right-edge of the cached rect (the dropdown arrow
/// half) via SendInput.
///
/// If this fails: either the MSAA path stopped applying to SALFRAME
/// (check `uia/mod.rs` SAL class detection), or LO changed its
/// toolbar role (no longer ROLE_SYSTEM_BUTTONDROPDOWN).
///
/// MSAA の代替経路（`platform-windows/src/msaa.rs`）を使えば、cua-driver が
/// VCL ツールバーの SplitButton のドロップダウン側を認識できることを確認する。
///
/// MSAA の代替経路を導入する前は、UIA の MSAA→UIA プロキシが `ROLE_SYSTEM_BUTTONDROPDOWN`
/// （0x38）を `actions=[invoke]` だけの `SplitButton` に変換していた。ボタンの押下は
/// 再実行できても、色選択ウィンドウは開けなかった。導入後は oleacc の `AccessibleObjectFromWindow`
/// で SAL クラスのウィンドウをたどると BUTTONDROPDOWN のロールが保たれ、cua-driver は
/// これを `actions=[invoke,expand]` に対応付ける。`click` ツールの `action:"expand"` は
/// SendInput を使い、キャッシュ済み矩形の右端にあるドロップダウン矢印側をクリックする。
///
/// 失敗した場合は、MSAA 経路が SALFRAME に適用されなくなった可能性
/// （`uia/mod.rs` の SAL クラス判定を確認）と、LibreOffice のツールバーの
/// ロールが ROLE_SYSTEM_BUTTONDROPDOWN から変わった可能性がある。
#[test]
#[ignore]
fn harness_lo_vcl_font_color_split_button_exposes_expand() {
    let mut fx = match setup() {
        Some(s) => s,
        None => return,
    };
    let (pid, wid) = (fx.writer_pid, fx.writer_wid);
    let driver = &mut fx.driver;

    let snap = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "capture_mode": "ax", "query": "Font Color"
        }),
    );
    let text = snap.text();
    assert!(
        text.contains("SplitButton \"Font Color\""),
        "Font Color SplitButton not found in tree: {text:?}"
    );
    let line = text
        .lines()
        .find(|l| l.contains("\"Font Color\""))
        .unwrap_or("");
    assert!(
        line.contains("expand"),
        "Expected `expand` in actions on Font Color SplitButton — got {line:?}. \
         The MSAA fallback may not be running for SALFRAME (check uia/mod.rs \
         SAL class detection — should route ALL SAL* classes through msaa.rs)."
    );
    assert!(
        line.contains("invoke"),
        "Expected `invoke` to remain in actions alongside `expand` — got {line:?}. \
         MSAA walker should expose both press and dropdown halves."
    );
}

// ── Test 2: action:"expand" actually opens the color picker ─────────────────
// テスト 2 では、action:"expand" によって実際に色選択ウィンドウが開くことを確かめる。

/// End-to-end test that the `click(element_index, action:"expand")`
/// dispatch on a MSAA BUTTONDROPDOWN actually opens the dropdown.
///
/// Asserts:
///   1. `get_window_state` finds Font Color by name and yields an
///      element_index.
///   2. `click(element_index=X, action:"expand")` returns success.
///   3. A new top-level window appears under the LO pid with title
///      "Font Color" (the SALTMPSUBFRAME color picker).
///
/// Failures point at:
///   - (1) MSAA walker not finding Font Color (check msaa.rs walker
///         budget / depth, or LO renamed the button).
///   - (2) cua-driver click tool's MSAA dispatch broke (check
///         `tools/impl_.rs` BUTTONDROPDOWN branch).
///   - (3) Right-edge offset wrong for current LO version's toolbar
///         scale (check `rect.right - 4` heuristic in
///         `tools/impl_.rs`).
///
/// MSAA の BUTTONDROPDOWN に `click(element_index, action:"expand")` を
/// 実行すると、ドロップダウンが実際に開くことを確認するエンドツーエンドテスト。
///
/// 確認項目
/// 1. `get_window_state` が Font Color を名前で見つけ、element_index を返す。
/// 2. `click(element_index=X, action:"expand")` が成功する。
/// 3. LibreOffice の PID に「Font Color」というタイトルの新しい最
/// 上位ウィンドウが現れる。これが SALTMPSUBFRAME の色選択ウィンドウ。
///
/// 各項目が失敗した場合に考えられる原因
/// - （1）MSAA のツリー探索で Font Color が見つからない。msaa.rs の探索量や深さの
/// 上限、または LibreOffice でボタン名が変わっていないかを確認する。
/// - （2）cua-driver の click ツールから MSAA への振り分けが動作し
/// ていない。`tools/impl_.rs` の BUTTONDROPDOWN 分岐を確認する。
/// - （3）現在の LibreOffice のツールバーの表示倍率に対して、右端からのオフセットが
/// 合っていない。`tools/impl_.rs` の `rect.right - 4` による位置の推定を確認する。
#[test]
#[ignore]
fn harness_lo_vcl_font_color_expand_opens_picker() {
    let mut fx = match setup() {
        Some(s) => s,
        None => return,
    };
    let (pid, wid) = (fx.writer_pid, fx.writer_wid);
    let driver = &mut fx.driver;

    // Bring Writer to foreground so SendInput click lands on it.
    // SendInput のクリックが Writer に届くよう、Writer を最前面にする。
    let _ = driver.call(
        "bring_to_front",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid
        }),
    );
    std::thread::sleep(Duration::from_millis(400));

    let snap = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "capture_mode": "ax", "query": "Font Color"
        }),
    );
    let text = snap.text();
    let line = text
        .lines()
        .find(|l| l.contains("\"Font Color\"") && l.contains("expand"))
        .unwrap_or_else(|| {
            panic!("Font Color SplitButton with `expand` action not found: {text:?}")
        });
    let s = line.find('[').expect("element_index bracket open");
    let e = line[s..].find(']').expect("element_index bracket close") + s;
    let idx: u64 = line[s + 1..e]
        .trim()
        .parse()
        .unwrap_or_else(|_| panic!("could not parse element_index from line {line:?}"));

    // Snapshot windows under our pid BEFORE the click.
    // クリック前に、テスト対象の PID に属するウィンドウの一覧を記録する。
    let before = driver.call(
        "list_windows",
        serde_json::json!({
            "pid": pid as i64
        }),
    );
    let before_ids: std::collections::HashSet<u64> = before.structured()["windows"]
        .as_array()
        .map(|a| a.iter().filter_map(|w| w["window_id"].as_u64()).collect())
        .unwrap_or_default();

    let resp = driver.call(
        "click",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "element_index": idx, "snapshot_id": snap.snapshot_id(),
            "action": "expand"
        }),
    );
    let resp_text = resp.text();
    assert!(
        resp_text.starts_with("✅"),
        "click(action:expand) failed: {resp_text:?}"
    );
    assert!(
        resp_text.contains("dropdown half"),
        "Expected response to mention dropdown half — got {resp_text:?}. \
         The MSAA dispatch path may not have triggered."
    );

    // Let the picker spawn.
    // 色選択ウィンドウが生成されるまで待つ。
    std::thread::sleep(Duration::from_millis(900));

    let after = driver.call(
        "list_windows",
        serde_json::json!({
            "pid": pid as i64
        }),
    );
    let new_wins: Vec<&serde_json::Value> = after.structured()["windows"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|w| {
                    let id = w["window_id"].as_u64();
                    id.map(|i| !before_ids.contains(&i)).unwrap_or(false)
                })
                .collect()
        })
        .unwrap_or_default();
    let picker = new_wins.iter().find(|w| {
        w["title"]
            .as_str()
            .map(|t| t.contains("Font Color"))
            .unwrap_or(false)
    });
    assert!(
        picker.is_some(),
        "No new window titled 'Font Color' appeared after click(action:expand). \
         new_windows={new_wins:?}. The right-edge dispatch may have hit the \
         wrong pixel (LO's toolbar scaled differently?) or the picker spawned \
         as a child window instead of a top-level."
    );
}

// ── Working path: SALSUBFRAME modal dialogs accept SendInput input ─────────
// 動作を確認できている経路。SALSUBFRAME のモーダルダイアログは SendInput を受け付ける。

/// Confirms the MSAA fallback gives a walkable tree on SALSUBFRAME
/// modal dialogs too (was the "SAL/VCL target, UIA walk skipped" stub
/// before the MSAA path landed), AND that the dialog accepts
/// SendInput-injected keyboard input.
///
/// Specifically:
///   - `hotkey(ctrl+h, foreground)` against the main Writer SALFRAME
///     opens the Find & Replace dialog (a SALSUBFRAME).
///   - `get_window_state(capture_mode:"ax")` on the dialog returns a
///     full element tree via the MSAA walker — includes the "Close"
///     button and the Find/Replace edit fields as addressable
///     element_indices (a recent capability — the pre-MSAA stub had
///     zero actionable elements).
///   - `press_key(escape, foreground)` against the SALSUBFRAME closes
///     it cleanly.
///
/// If this test ever fails, one of three things regressed:
///   (a) Ctrl+H accelerator on the main Writer window stopped firing
///       under SendInput (foreground key dispatch broken on SALFRAME).
///   (b) MSAA walker stopped finding actionable elements in
///       SALSUBFRAME (check `msaa.rs` budget / depth).
///   (c) Foreground Escape stopped reaching the SALSUBFRAME (SAL
///       filter changed in a newer LO).
///
/// SALSUBFRAME のモーダルダイアログも MSAA の代替経路でツリーを
/// たどれ、SendInput によるキー入力を受け付けることを確認する。
/// 導入前は「SAL/VCL target, UIA walk skipped」と表示するスタブだった。
///
/// 具体的な確認項目
/// - Writer のメイン SALFRAME に対する `hotkey(ctrl+h, foreground)` で
/// 検索と置換ダイアログ（SALSUBFRAME）が開く。
/// - ダイアログに対して `get_window_state(capture_mode:"ax")` を呼ぶと、MSAA の
/// 探索から完全な要素ツリーを取得できる。「Close」ボタンと検索・置換の編集欄は
/// element_indices で指定できる。MSAA 対応前のスタブでは、操作可能な要素は 0 件だった。
/// - SALSUBFRAME に対する `press_key(escape, foreground)` でダイアログが正常に閉じる。
///
/// テストが失敗した場合は、三つの回帰が考えられる。（a）SendInput で Writer の
/// メインウィンドウに送る Ctrl+H が動かなくなった（SALFRAME へのフォアグラウンドのキー送信）。
/// （b）MSAA の探索で SALSUBFRAME の操作可能な要素が見つからなくなった（`msaa.rs` の
/// 探索量・深さを確認）。（c）フォアグラウンドで送った Escape が SALSUBFRAME に
/// 届かなくなった（新しい LibreOffice で SAL のフィルターが変わった）。
#[test]
#[ignore]
fn harness_lo_vcl_modal_input_roundtrip_works() {
    let mut fx = match setup() {
        Some(s) => s,
        None => return,
    };
    let (pid, wid) = (fx.writer_pid, fx.writer_wid);
    let driver = &mut fx.driver;

    std::thread::sleep(Duration::from_millis(800));

    let open_resp = driver.call(
        "hotkey",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "keys": ["ctrl", "h"], "delivery_mode": "foreground"
        }),
    );
    let open_text = open_resp.text();
    assert!(
        open_text.starts_with("✅"),
        "hotkey(ctrl+h, foreground) failed: {open_text:?}"
    );

    let dialog_wid = {
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            let wins = driver.call(
                "list_windows",
                serde_json::json!({
                    "pid": pid as i64
                }),
            );
            let found = wins.structured()["windows"].as_array().and_then(|a| {
                a.iter().find_map(|w| {
                    let title = w["title"].as_str().unwrap_or("");
                    let id = w["window_id"].as_u64();
                    if id != Some(wid) && (title.contains("Find") || title.contains("Replace")) {
                        id
                    } else {
                        None
                    }
                })
            });
            if let Some(id) = found {
                break id;
            }
            if std::time::Instant::now() > deadline {
                panic!(
                    "Find & Replace dialog did not appear after Ctrl+H — \
                        Writer accelerator may have regressed under \
                        foreground SendInput on SALFRAME."
                );
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    };

    // Snapshot the dialog — MSAA walker should produce a real tree
    // with the dialog's buttons and edit fields, NOT the old skip
    // stub.
    // ダイアログのスナップショットを取得する。MSAA の探索は、従来のスタブでは
    // なく、ダイアログのボタンと編集欄を含む実際のツリーを返すはず。
    let dialog_ax = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64, "window_id": dialog_wid, "capture_mode": "ax"
        }),
    );
    let dialog_text = dialog_ax.text();
    assert!(
        !dialog_text.contains("SAL/VCL target, UIA walk skipped"),
        "Got the old skip-stub message — MSAA fallback did not engage on \
         this SALSUBFRAME. Snapshot was: {dialog_text:?}"
    );
    assert!(
        dialog_text.contains("Button \"Close\""),
        "Expected MSAA walker to expose a 'Close' Button in the Find & Replace \
         dialog tree (it's a documented child via accChild). Snapshot was: {dialog_text:?}"
    );
    // Sanity: should have several actionable element_indices, not zero.
    // 操作可能な要素の element_indices が 0 件ではなく複数あることを確かめる。
    let actionable_count = dialog_text
        .lines()
        .filter(|l| l.contains("actions=[invoke"))
        .count();
    assert!(
        actionable_count >= 4,
        "Expected ≥4 actionable elements in Find & Replace via MSAA walker, \
         got {actionable_count}. Tree: {dialog_text:?}"
    );

    // Foreground Escape should close the dialog.
    // フォアグラウンドで Escape を送るとダイアログが閉じるはず。
    let esc_resp = driver.call(
        "press_key",
        serde_json::json!({
            "pid": pid as i64, "window_id": dialog_wid,
            "key": "escape", "delivery_mode": "foreground"
        }),
    );
    let esc_text = esc_resp.text();
    assert!(
        esc_text.starts_with("✅"),
        "press_key(escape, foreground) returned an error: {esc_text:?}"
    );
    std::thread::sleep(Duration::from_millis(700));

    let wins_after = driver.call(
        "list_windows",
        serde_json::json!({
            "pid": pid as i64
        }),
    );
    let still_open = wins_after.structured()["windows"]
        .as_array()
        .map(|a| {
            a.iter()
                .any(|w| w["window_id"].as_u64() == Some(dialog_wid))
        })
        .unwrap_or(false);
    assert!(
        !still_open,
        "Find & Replace dialog stayed open after foreground Escape — \
         SAL modal input dispatch regressed. Check uia/mod.rs SAL-class \
         handling and the press_key SendInput path."
    );

    // Cleanup: kill the LO process — Drop impl sweeps soffice.bin.
    // 後片付けで LibreOffice プロセスを終了する。
    // Drop の実装が残った soffice.bin を処理する。
    let _ = driver.call(
        "kill_app",
        serde_json::json!({
            "pid": pid as i64
        }),
    );
}

// ── Test 4: All toolbar SplitButtons expose `expand` ────────────────────────
// テスト 4 ではツールバーの全 SplitButton が `expand` を公開することを確かめる。

/// Confirms the MSAA fallback exposes `actions=[invoke,expand]` on EVERY
/// toolbar SplitButton in LO Writer — not just Font Color.
///
/// Pre-MSAA, the UIA→MSAA proxy collapsed every BUTTONDROPDOWN to a
/// featureless `SplitButton actions=[invoke]`. Post-MSAA, ALL of them
/// (Save, Open, Undo, Redo, Paste, Table, Field, Symbol, Show Tracked
/// Changes, Record, Basic Shapes, Underline, Font Color, Character
/// Highlighting Color, Background Color, Unordered List, Ordered List,
/// Outline Format, Line Spacing, Character Spacing — plus the "System"
/// menu button) report `expand`. Guards against accidental regressions
/// in `msaa::actions_for` (e.g. dropping one of the BUTTONDROPDOWN
/// variants from the role match).
///
/// Asserts ≥15 SplitButtons report `expand` (current count is 20-21
/// depending on toolbar config; floor at 15 to absorb minor LO updates).
///
/// MSAA の代替経路により、Writer のツールバーにある Font Color を
/// 含む全 SplitButton が `actions=[invoke,expand]` を公開することを確認する。
///
/// MSAA 対応前の UIA→MSAA プロキシは、すべての BUTTONDROPDOWN を `SplitButton actions=[invoke]` に
/// まとめていた。対応後は全項目が `expand` を報告する。対象には保存、開く、元に戻す、
/// やり直し、貼り付け、表、フィールド、記号、変更履歴の表示、記録、基本図形、下線、
/// フォントの色、文字の強調表示色、背景色、箇条書き、番号付きリスト、アウトライン書式、
/// 行間、文字間隔と「System」メニューボタンが含まれる。`msaa::actions_for` の
/// ロール照合から BUTTONDROPDOWN の一種が漏れるといった回帰を検出する。
///
/// `expand` を報告する SplitButton が 15 個以上あることを確認する。現在はツールバーの
/// 設定により 20～21 個で、LibreOffice の小さな変更を許容するため下限を 15 個にしている。
#[test]
#[ignore]
fn harness_lo_vcl_all_toolbar_split_buttons_expose_expand() {
    let mut fx = match setup() {
        Some(s) => s,
        None => return,
    };
    let (pid, wid) = (fx.writer_pid, fx.writer_wid);
    let driver = &mut fx.driver;

    let snap = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid, "capture_mode": "ax"
        }),
    );
    let text = snap.text();
    let splitbutton_lines: Vec<&str> = text
        .lines()
        .filter(|l| l.contains("SplitButton") && l.contains("actions=["))
        .collect();
    let with_expand: Vec<&&str> = splitbutton_lines
        .iter()
        .filter(|l| l.contains("expand"))
        .collect();
    assert!(
        splitbutton_lines.len() >= 15,
        "Expected ≥15 SplitButtons in LO Writer toolbar tree, got {}. \
         Possible MSAA walker regression. Full snapshot first 1500 chars: {}",
        splitbutton_lines.len(),
        &text.chars().take(1500).collect::<String>()
    );
    assert_eq!(
        with_expand.len(),
        splitbutton_lines.len(),
        "{}/{} SplitButtons report `expand`. The MSAA role→actions \
         mapping may have dropped one of BUTTONDROPDOWN / BUTTONMENU / \
         BUTTONDROPDOWNGRID / SPLITBUTTON. Missing-expand lines:\n{}",
        with_expand.len(),
        splitbutton_lines.len(),
        splitbutton_lines
            .iter()
            .filter(|l| !l.contains("expand"))
            .map(|l| l.trim())
            .collect::<Vec<_>>()
            .join("\n")
    );
}

// ── Test 5: End-to-end color-pick ───────────────────────────────────────────
// テスト 5 は、色の選択を最初から最後まで確認する。

/// End-to-end regression for the headline workflow: type text, select it,
/// open the Font Color picker via `action:"expand"`, click a named color,
/// verify the picker closes (the canonical signal that LO applied the
/// color).
///
/// Failure points:
///   - MSAA walker can't find Font Color → `msaa.rs` role match broken.
///   - click(action:"expand") doesn't open picker → right-edge dispatch
///     offset wrong for current LO version's toolbar scale.
///   - Picker MSAA walk doesn't find "Green" → walker depth/budget
///     truncating the color grid.
///   - Picker doesn't close after picking → click on color cell isn't
///     landing (offset / role mismatch on ListItem).
///
/// テキストを入力・選択し、`action:"expand"` で Font Color の色選択ウィンドウを開き、
/// 名前を指定して色をクリックするという一連の操作の回帰テスト。LibreOffice が
/// 色を適用した標準的なしるしとして、色選択ウィンドウが閉じたことを確かめる。
///
/// 想定される失敗箇所
/// - MSAA の探索で Font Color を見つけられない場合、`msaa.rs` のロール照合に問題がある。
/// - click(action:"expand") で色選択ウィンドウが開かない場合、ドロップダウン側を
/// 押す位置のオフセットが現在の LibreOffice のツールバーの表示倍率に合っていない。
/// - 色選択ウィンドウ内の MSAA 探索で「Green」を見つけられない場合、
/// 探索の深さか量の上限で色のグリッドが途中までしか取得できていない。
/// - 色を選んだ後もウィンドウが閉じない場合、クリックが色のセルに届いていない。
/// ListItem の位置のオフセットやロールが合っているかを確認する。
#[test]
#[ignore]
fn harness_lo_vcl_color_pick_green_end_to_end() {
    let mut fx = match setup() {
        Some(s) => s,
        None => return,
    };
    let (pid, wid) = (fx.writer_pid, fx.writer_wid);
    let driver = &mut fx.driver;

    // Foreground first so type_text + Ctrl+A land on Writer.
    // type_text と Ctrl+A が Writer に届くよう、まず最前面にする。
    let _ = driver.call(
        "bring_to_front",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid
        }),
    );
    std::thread::sleep(Duration::from_millis(400));

    let _ = driver.call(
        "type_text",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "text": "color pick regression"
        }),
    );
    std::thread::sleep(Duration::from_millis(400));

    let _ = driver.call(
        "hotkey",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "keys": ["ctrl", "a"], "delivery_mode": "foreground"
        }),
    );
    std::thread::sleep(Duration::from_millis(400));

    // Locate Font Color element_index in Writer's MSAA tree.
    // Writer の MSAA ツリーで Font Color の element_index を探す。
    let snap = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "capture_mode": "ax", "query": "Font Color"
        }),
    );
    let snap_text = snap.text();
    let fc_line = snap_text
        .lines()
        .find(|l| l.contains("\"Font Color\"") && l.contains("expand"))
        .unwrap_or_else(|| panic!("Font Color with `expand` not found in tree: {snap_text:?}"));
    let s = fc_line.find('[').expect("[ in fc_line");
    let e = fc_line[s..].find(']').expect("] in fc_line") + s;
    let fc_idx: u64 = fc_line[s + 1..e].trim().parse().expect("fc element_index");

    // Snapshot which windows existed BEFORE opening the picker so
    // we can isolate the picker on appearance.
    // 色選択ウィンドウを開く前からあるウィンドウを記録し、
    // 新しく現れるウィンドウを特定できるようにする。
    let before = driver.call(
        "list_windows",
        serde_json::json!({
            "pid": pid as i64
        }),
    );
    let before_ids: std::collections::HashSet<u64> = before.structured()["windows"]
        .as_array()
        .map(|a| a.iter().filter_map(|w| w["window_id"].as_u64()).collect())
        .unwrap_or_default();

    // Open the dropdown.
    // ドロップダウンを開く。
    let open_resp = driver.call(
        "click",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid,
            "element_index": fc_idx, "snapshot_id": snap.snapshot_id(),
            "action": "expand"
        }),
    );
    let open_text = open_resp.text();
    assert!(
        open_text.contains("dropdown half"),
        "click(action:expand) did not dispatch via MSAA dropdown path: {open_text:?}"
    );
    std::thread::sleep(Duration::from_millis(900));

    // Find the picker window.
    // 色選択ウィンドウを探す。
    let after = driver.call(
        "list_windows",
        serde_json::json!({
            "pid": pid as i64
        }),
    );
    let picker_wid = after.structured()["windows"]
        .as_array()
        .and_then(|a| {
            a.iter().find_map(|w| {
                let id = w["window_id"].as_u64();
                let title = w["title"].as_str().unwrap_or("");
                if id.map(|i| !before_ids.contains(&i)).unwrap_or(false)
                    && title.contains("Font Color")
                {
                    id
                } else {
                    None
                }
            })
        })
        .unwrap_or_else(|| panic!("No new 'Font Color' picker window appeared"));

    // Walk the picker tree to find a green color cell.
    // 色選択ウィンドウのツリーをたどって緑色のセルを探す。
    let psnap = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64, "window_id": picker_wid, "capture_mode": "ax"
        }),
    );
    let psnap_text = psnap.text();
    let green_line = psnap_text
        .lines()
        .find(|l| l.contains("\"Green\"") && l.contains("[") && l.contains("actions=[invoke"))
        .unwrap_or_else(|| {
            panic!(
                "No 'Green' ListItem in picker tree. The MSAA walker may have \
             truncated the color grid or LO's locale renamed the color. \
             First 1500 chars: {}",
                &psnap_text.chars().take(1500).collect::<String>()
            )
        });
    let s = green_line.find('[').expect("[ in green");
    let e = green_line[s..].find(']').expect("] in green") + s;
    let green_idx: u64 = green_line[s + 1..e]
        .trim()
        .parse()
        .expect("green element_index");

    // Pick it. Default action (invoke) clicks center via MSAA dispatch.
    // 選択する。既定のアクション（invoke）は MSAA 経由でセルの中心をクリックする。
    let pick_resp = driver.call(
        "click",
        serde_json::json!({
            "pid": pid as i64, "window_id": picker_wid,
            "element_index": green_idx, "snapshot_id": psnap.snapshot_id()
        }),
    );
    let pick_text = pick_resp.text();
    assert!(
        pick_text.starts_with("✅"),
        "click on Green color cell failed: {pick_text:?}"
    );
    std::thread::sleep(Duration::from_millis(700));

    // Verify the picker closed (LO closes the popup after a color is
    // selected — the canonical "color applied" signal). If it
    // didn't, the click didn't actually land on the cell.
    // 色選択ウィンドウが閉じたことを確認する。LibreOffice は色が
    // 選択されるとポップアップを閉じるので、これを色が適用された
    // しるしとする。閉じなければ実際にはセルにクリックが届いていない。
    let after2 = driver.call(
        "list_windows",
        serde_json::json!({
            "pid": pid as i64
        }),
    );
    let still_open = after2.structured()["windows"]
        .as_array()
        .map(|a| {
            a.iter()
                .any(|w| w["window_id"].as_u64() == Some(picker_wid))
        })
        .unwrap_or(false);
    assert!(
        !still_open,
        "Picker stayed open after click on Green — the cell click \
         didn't land. LO didn't apply the color."
    );
}

// ── Test 6: Recovery dialog walks via MSAA ──────────────────────────────────
// テスト 6 は回復ダイアログを MSAA でたどる。

/// Confirms that the LibreOffice Document Recovery dialog (which used to
/// be walked via UIA) is still walkable after the MSAA-routes-all-SAL
/// change. Pre-MSAA: UIA path returned a walkable tree with "Discard
/// All" / "Recover Selected" buttons addressable. Post-MSAA: same flow
/// must continue to work through the MSAA walker.
///
/// Triggering Recovery requires a previous LO session that exited
/// ungracefully — this test creates that condition by typing into a
/// fresh writer and then `kill_app`-ing it, then re-launches. If the
/// Recovery dialog doesn't appear (LO can't always be coaxed into
/// recovery state, e.g. when the recovery feature is disabled in
/// user config), the test logs and returns OK rather than panicking —
/// it's a regression guard for the post-MSAA Recovery walk, not for
/// LO's recovery-trigger behavior.
///
/// 以前 UIA でたどっていた LibreOffice のドキュメント回復ダイアログを、SAL 全体を MSAA に
/// 振り分ける変更後もたどれることを確認する。以前は UIA のツリーで「Discard All」と
/// 「Recover Selected」のボタンを指定できた。MSAA のツリー探索でも同じ操作ができる必要がある。
///
/// 回復を開始するには、前回の LibreOffice セッションが正常終了していない状態が必要。
/// テストでは新しく起動した Writer に入力し、`kill_app` で終了してから起動し直す。
/// ユーザー設定で回復機能が無効な場合など、必ずしも回復状態を作れるとは限らない。
/// ダイアログが現れなければログを残して正常終了する。この回帰テストで確かめるの
/// は MSAA 移行後の回復ダイアログの探索であり、LibreOffice 自体の回復開始条件ではない。
#[test]
#[ignore]
fn harness_lo_vcl_recovery_dialog_walks_via_msaa() {
    // First: launch Writer WITHOUT -norestore (we WANT recovery
    // behavior), type something, then force-kill so LO marks the
    // session as crashed.
    // まず -norestore を付けずに Writer を起動して回復機能を有効にしておく。
    // 何か入力して強制終了し、LibreOffice にセッションがクラッシュしたと記録させる。
    let writer = match swriter_exe() {
        Some(p) => p,
        None => return,
    };
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "soffice.bin"])
        .output();
    std::thread::sleep(Duration::from_millis(800));

    // Launch (no -norestore, no -nologo flag → default behavior).
    // -norestore と -nologo を付けずに起動し、既定の動作を使う。
    let mut crash_proc = match Command::new(&writer)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(p) => p,
        Err(_) => return,
    };
    std::thread::sleep(Duration::from_secs(5));
    let _ = crash_proc.kill();
    let _ = crash_proc.wait();
    // Force-kill the actual soffice.bin worker too (the launcher is what
    // we just killed; the real LO process is a fork).
    // 直前に終了したのはランチャーで、LibreOffice 本体は
    // 子プロセスなので、実際の soffice.bin ワーカーも強制終了する。
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "soffice.bin"])
        .output();
    std::thread::sleep(Duration::from_secs(2));

    // Re-launch Writer — Recovery dialog should appear.
    // Writer を再起動すると回復ダイアログが現れるはず。
    let Some(mut driver) = McpDriver::spawn() else {
        return;
    };
    if driver
        .reaper()
        .spawn(
            Command::new(&writer)
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
        )
        .is_err()
    {
        return;
    }
    std::thread::sleep(Duration::from_secs(5));

    // Poll for the Recovery dialog.
    // 回復ダイアログが現れるまでポーリングする。
    let recovery_wid_pid: Option<(u64, u32)> = {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        let mut found = None;
        while std::time::Instant::now() < deadline {
            let resp = driver.call("list_windows", serde_json::json!({}));
            if let Some(wins) = resp.structured()["windows"].as_array() {
                if let Some(w) = wins.iter().find(|w| {
                    w["title"]
                        .as_str()
                        .map(|t| t.contains("Recovery"))
                        .unwrap_or(false)
                }) {
                    let id = w["window_id"].as_u64();
                    let pid = w["pid"].as_u64().map(|p| p as u32);
                    if let (Some(i), Some(p)) = (id, pid) {
                        found = Some((i, p));
                        break;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        found
    };

    match recovery_wid_pid {
        None => {
            eprintln!(
                "Recovery dialog did not appear — LO didn't enter recovery \
                       state (possibly disabled in user config, or our crash \
                       trigger didn't take effect). Test cannot assert MSAA \
                       walk on a dialog that doesn't exist; logging and \
                       returning OK."
            );
        }
        Some((rwid, rpid)) => {
            let snap = driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": rpid as i64, "window_id": rwid, "capture_mode": "ax"
                }),
            );
            let text = snap.text();
            assert!(
                !text.contains("SAL/VCL target, UIA walk skipped"),
                "Recovery dialog returned the old SAL-skip stub — MSAA fallback \
                 isn't engaging on SALFRAME Recovery dialogs."
            );
            assert!(
                text.contains("Button \"Discard All\""),
                "Recovery dialog tree should expose `Discard All` Button via MSAA. \
                 Got: {text:?}"
            );
            assert!(
                text.contains("Button \"Recover Selected\""),
                "Recovery dialog tree should expose `Recover Selected` Button via MSAA. \
                 Got: {text:?}"
            );
        }
    }

    // Cleanup: reaper kills the MCP driver + the spawned writer on drop;
    // sweep the soffice.bin daemon that outlives the launcher.
    // 破棄時の終了処理で MCP ドライバーと起動した Writer を停止する。
    // ランチャーの終了後も残る soffice.bin デーモンも後片付けする。
    drop(driver);
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "soffice.bin"])
        .output();
    std::thread::sleep(Duration::from_millis(800));
}

// ── Test 7: LO Calc smoke ──────────────────────────────────────────────────
// テスト 7 は LibreOffice Calc の基本動作を確認する。

/// Confirms the MSAA fallback generalizes beyond Writer. Launches LO
/// Calc, walks the main SALFRAME, asserts ≥15 SplitButtons with `expand`
/// — Calc has Calc-specific dropdowns (Select Function, Row, Column,
/// Freeze Panes) on top of the standard ones (Save, Open, Undo, Redo,
/// Paste, Font Color, etc.).
///
/// Skips cleanly if scalc.exe isn't installed (set LO_SCALC_EXE for
/// non-default paths).
///
/// MSAA の代替経路が Writer 以外でも使えることを確認する。Calc を起動して
/// メインの SALFRAME をたどり、`expand` を持つ SplitButton が 15 個以上あることを
/// 検証する。Calc には、保存、開く、元に戻す、やり直し、貼り付け、フォントの色などの
/// 標準項目に加え、関数の選択、行、列、ウィンドウ枠の固定など固有のドロップダウンがある。
///
/// scalc.exe がインストールされていなければ、正常にスキップする。
/// 標準以外の場所にある場合は LO_SCALC_EXE で指定できる。
#[test]
#[ignore]
fn harness_lo_vcl_calc_msaa_smoke() {
    let scalc = match scalc_exe() {
        Some(p) => p,
        None => return,
    };

    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "soffice.bin"])
        .output();
    std::thread::sleep(Duration::from_millis(800));

    let Some(mut driver) = McpDriver::spawn() else {
        return;
    };
    if driver
        .reaper()
        .spawn(
            Command::new(&scalc)
                .args(["-norestore", "-nologo"])
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
        )
        .is_err()
    {
        return;
    }
    std::thread::sleep(Duration::from_secs(5));

    // Poll for the Calc window.
    // Calc ウィンドウが現れるまでポーリングする。
    let calc_wid_pid: Option<(u64, u32)> = {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        let mut found = None;
        while std::time::Instant::now() < deadline {
            let r = driver.call("list_windows", serde_json::json!({}));
            if let Some(wins) = r.structured()["windows"].as_array() {
                if let Some(w) = wins.iter().find(|w| {
                    w["title"]
                        .as_str()
                        .map(|t| t.contains("LibreOffice Calc"))
                        .unwrap_or(false)
                }) {
                    let id = w["window_id"].as_u64();
                    let pid = w["pid"].as_u64().map(|p| p as u32);
                    if let (Some(i), Some(p)) = (id, pid) {
                        found = Some((i, p));
                        break;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        found
    };

    let (cwid, cpid) = match calc_wid_pid {
        Some(v) => v,
        None => {
            let _ = Command::new("taskkill")
                .args(["/F", "/IM", "soffice.bin"])
                .output();
            panic!("LO Calc window did not appear within 20 s");
        }
    };

    let snap = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": cpid as i64, "window_id": cwid, "capture_mode": "ax"
        }),
    );
    let text = snap.text();
    assert!(
        !text.contains("SAL/VCL target, UIA walk skipped"),
        "Calc returned the old SAL-skip stub — MSAA didn't engage."
    );
    let sb_with_expand = text
        .lines()
        .filter(|l| l.contains("SplitButton") && l.contains("expand"))
        .count();
    assert!(
        sb_with_expand >= 15,
        "Expected ≥15 SplitButtons with `expand` in Calc toolbar (proves MSAA \
         generalizes beyond Writer). Got {sb_with_expand}. The MSAA role \
         mapping may differ in Calc, or the toolbar config is unexpectedly slim."
    );

    // Cleanup: reaper kills the MCP driver + the spawned calc on drop;
    // sweep the soffice.bin daemon that outlives the launcher.
    // 破棄時の終了処理で MCP ドライバーと起動した Calc を停止する。
    // ランチャーの終了後も残る soffice.bin デーモンも後片付けする。
    let _ = driver.call(
        "kill_app",
        serde_json::json!({
            "pid": cpid as i64
        }),
    );
    drop(driver);
    let _ = Command::new("taskkill")
        .args(["/F", "/IM", "soffice.bin"])
        .output();
    std::thread::sleep(Duration::from_millis(800));
}
