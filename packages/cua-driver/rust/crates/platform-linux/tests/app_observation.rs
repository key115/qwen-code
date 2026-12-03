//! Run under an isolated X11 desktop with GTK3/AT-SPI and a window manager.
//!
//! GTK3、AT-SPI、ウィンドウマネージャーを備えた分離済みの X11 デスクトップで実行する。
#![cfg(target_os = "linux")]
use serde_json::{json, Value};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

// 【補足】このファイルの役割: Linux 版 cua-driver（コンピューター操作ドライバー）の結合テスト。
// 実際の GTK3 アプリ（Python で起動する小さなウィンドウ）を相手に、ツールレジストリ経由で
// `get_window_state` / `set_value` / `list_windows` を呼び、次の 3 点を確かめる。
//   1. `max_elements` で要素数を絞ったとき、結果が切り詰められた（capture_truncated）と報告されること
//   2. 取得した要素トークン（element_token）を使って GTK の入力欄に実際に値を書き込めること
//   3. 最小化（iconify）されたアプリを観測してもスクリーンショットが返り、元の前面ウィンドウに戻ること
// 実行には分離された X11 環境・openbox・D-Bus・AT-SPI（アクセシビリティ API）が必要なため
// `#[ignore]` 付きで、通常の `cargo test` では実行されない（`--ignored` で明示的に実行する）。
// 対象コード: platform-linux/src/tools（build_registry）、platform-linux/src/x11（list_windows）。

// 【補足】テスト用の GTK アプリ 1 個分のプロセスを表すフィクスチャ。
// `child` は起動した python3 プロセス、`state` は入力欄の内容が変わるたびに書き出される一時ファイル。
// テストは `state` を読むことで「set_value が本当にアプリ側の値を変えたか」を外から確認する。
struct Fixture {
    child: Child,
    state: std::path::PathBuf,
}
// 【補足】Drop は Java の try-with-resources の close() に近い後始末。テストが assert で
// panic しても、スコープを抜けるときに GTK プロセスを kill して一時ファイルを消す。
// これがないとテスト失敗のたびにウィンドウやファイルが残り、次の実行に影響する。
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_file(&self.state);
    }
}
impl Fixture {
    // 【補足】`name` をウィンドウタイトルにした GTK ウィンドウを起動する。中身は
    // テキスト入力欄（初期値 'before'、変更時に state ファイルへ書き出す）と、
    // ボタン 10 個。ボタンを多めに置くのは、`max_elements: 3` で要素数の上限に
    // 確実に引っかかる（切り詰めが発生する）ようにするため。
    fn start(name: &str) -> Self {
        let state =
            std::env::temp_dir().join(format!("cua-review-{}-{name}.txt", std::process::id()));
        let child = Command::new("/usr/bin/python3").arg("-c").arg(r#"
import gi,sys
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk
window=Gtk.Window(title=sys.argv[1]);window.set_default_size(320,240)
box=Gtk.Box(orientation=Gtk.Orientation.VERTICAL);window.add(box)
entry=Gtk.Entry();entry.set_text('before');entry.connect('changed',lambda e:open(sys.argv[2],'w').write(e.get_text()));box.pack_start(entry,False,False,0)
for n in range(10): box.pack_start(Gtk.Button(label='Button '+str(n)),False,False,0)
window.show_all();Gtk.main()"#).arg(name).arg(&state).spawn().unwrap();
        Self { child, state }
    }
    // 【補足】起動したプロセス（PID）が持つ X11 ウィンドウ ID（XID）を返す。
    // GTK のウィンドウ表示は非同期なので、最大 10 秒間 100ms 間隔でポーリングして待つ。
    fn window(&self) -> u64 {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(w) = platform_linux::x11::list_windows(Some(self.child.id())).first() {
                return w.xid;
            }
            assert!(Instant::now() < deadline, "GTK window unavailable");
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

// 【補足】ツールレジストリ経由でツールを 1 回呼び出すヘルパー。
// `_transport_session_id` を付けるのは、本番では MCP などのトランスポート層が付与する
// セッション識別子を模すため（要素トークンなどはセッション単位で管理される【推測】）。
// `invoke_from_trusted_adapter` は信頼済みアダプター（内部呼び出し）として権限確認を通す入口。
async fn call(
    registry: &cua_driver_core::tool::ToolRegistry,
    name: &str,
    mut args: Value,
) -> cua_driver_core::protocol::ToolResult {
    args["_transport_session_id"] = json!("app-observation-fixture");
    registry.invoke_from_trusted_adapter(name, args).await
}

// 【補足】メインのシナリオテスト。流れ:
//   1. 対象アプリ（target）と、前面にいる別アプリ（prior）を起動する。後から起動した prior が前面になる。
//   2. `max_elements: 3` で get_window_state を呼び、切り詰めフラグと要素 ID/トークンを確認する。
//   3. テキスト入力欄のトークンで set_value を呼び、state ファイルが "after" になったことを確認する。
//   4. Xlib で対象ウィンドウを最小化し、list_windows が「画面外でもアプリの対象ウィンドウ」として返すことを確認する。
//   5. 最小化状態のまま get_window_state を呼び、スクリーンショットが返ること、
//      観測のために一時的に復元したウィンドウの後でも前面が prior に戻っていることを確認する。
// `flavor = "multi_thread"` は tokio の非同期ランタイムをマルチスレッドで動かす指定。
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires isolated X11, openbox, dbus-run-session, GTK3 and AT-SPI"]
async fn live_app_bounded_ids_and_minimized_observation() {
    use cua_driver_core::observation_revision::{
        ACCESSIBILITY_SERIALIZER_VERSION, APP_ACCESSIBILITY_PROJECTION_VERSION,
    };
    let fixture = Fixture::start("CUA review target");
    let xid = fixture.window();
    let prior = Fixture::start("CUA review prior");
    let prior_xid = prior.window();
    std::thread::sleep(Duration::from_millis(500));
    // 【補足】ウィンドウが落ち着くまで少し待ってから、実際のツール群を登録したレジストリを作る。
    // `observation_revision` は、要素の直列化形式（serializer）や投影形式（projection）のバージョンを
    // クライアント側が明示するためのもの。ドライバー側と合わないと結果の解釈がずれるので一致させている。
    let registry = platform_linux::tools::build_registry(false);
    let mut args = json!({"pid":fixture.child.id(),"window_id":xid,"app_context":true,"max_elements":3,"include_screenshot":true,
        "observation_revision":{"version":1,"serializer_version":ACCESSIBILITY_SERIALIZER_VERSION,"projection_version":APP_ACCESSIBILITY_PROJECTION_VERSION}});
    let result = call(&registry, "get_window_state", args.clone()).await;
    assert!(result.is_error != Some(true), "{result:?}");
    let data = result.structured_content.unwrap();
    assert_eq!(data["capture_truncated"], true, "{data}");
    let elements = data["elements"].as_array().unwrap();
    // 【補足】role に "text" を含む要素（GTK の Entry）を探す。上限 3 件でも先頭付近の
    // 入力欄は取得されていることを前提にしている。
    let entry = elements
        .iter()
        .find(|e| {
            e["role"]
                .as_str()
                .is_some_and(|r| r.to_lowercase().contains("text"))
        })
        .expect("captured entry");
    assert!(entry["element_id"].is_number(), "{entry}");
    let token = entry["element_token"].as_str().unwrap();
    let outcome = call(
        &registry,
        "set_value",
        json!({"pid":fixture.child.id(),"window_id":xid,"element_token":token,"value":"after"}),
    )
    .await;
    assert!(outcome.is_error != Some(true), "{outcome:?}");
    assert_eq!(std::fs::read_to_string(&fixture.state).unwrap(), "after");
    // 【補足】ここから最小化の検証。Xlib（C の X11 ライブラリ）を直接呼ぶため `unsafe` が必要。
    // XIconifyWindow で最小化し、XSync でサーバーへの送信完了を待ってから接続を閉じる。
    unsafe {
        let display = x11::xlib::XOpenDisplay(std::ptr::null());
        assert!(!display.is_null());
        x11::xlib::XIconifyWindow(display, xid as _, 0);
        x11::xlib::XSync(display, 0);
        x11::xlib::XCloseDisplay(display);
    }
    std::thread::sleep(Duration::from_millis(300));
    assert!(!platform_linux::x11::list_windows(Some(fixture.child.id()))[0].is_on_screen);
    let windows = call(
        &registry,
        "list_windows",
        json!({"pid":fixture.child.id(),"app_context":true,"on_screen_only":false}),
    )
    .await;
    assert!(windows.is_error != Some(true), "{windows:?}");
    assert!(windows.structured_content.unwrap()["windows"]
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["is_app_target"] == Value::Bool(true)));
    assert_eq!(
        active_window(),
        prior_xid,
        "fixture owns the prior foreground"
    );
    // 【補足】最小化されたウィンドウを再度観測する。ドライバーは観測のために一時的に
    // ウィンドウを表示状態へ戻し、スクリーンショットを撮った後、前面ウィンドウを
    // 元の prior に戻す必要がある（ユーザーの作業中ウィンドウを奪わないため）。
    args["max_elements"] = json!(100);
    let result = call(&registry, "get_window_state", args).await;
    assert!(result.is_error != Some(true), "{result:?}");
    assert!(platform_linux::x11::list_windows(Some(fixture.child.id()))[0].is_on_screen);
    assert!(
        result
            .content
            .iter()
            .any(|item| matches!(item, cua_driver_core::protocol::Content::Image { .. })),
        "screenshot must be returned"
    );
    assert_eq!(
        active_window(),
        prior_xid,
        "observation restores prior foreground"
    );
    println!("bounded native token updated GTK text; minimized App returned a screenshot and restored focus");
}

// 【補足】ルートウィンドウの `_NET_ACTIVE_WINDOW` プロパティ（EWMH 規約でウィンドウマネージャーが
// 管理する「現在アクティブなウィンドウ」）を x11rb で読み、その XID を返す。
// テストで「前面ウィンドウが prior のままか」を判定するために使う。
fn active_window() -> u64 {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt};
    let (conn, screen) = x11rb::connect(None).unwrap();
    let atom = conn
        .intern_atom(false, b"_NET_ACTIVE_WINDOW")
        .unwrap()
        .reply()
        .unwrap()
        .atom;
    conn.get_property(
        false,
        conn.setup().roots[screen].root,
        atom,
        AtomEnum::WINDOW,
        0,
        1,
    )
    .unwrap()
    .reply()
    .unwrap()
    .value32()
    .unwrap()
    .next()
    .unwrap() as u64
}
