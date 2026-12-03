use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::protocol::ToolResult;
use crate::tool::{
    current_dispatch_session_identity, DispatchSessionIdentity, Tool, ToolDef, ToolRegistry,
};
use serde_json::Value;

// 【補足】このファイルの役割:
// key_down / key_up ツール（キーを「押しっぱなし」にする・離す操作）の共通実装。
// 例えば Shift を押したままデスクトップ上でクリックする、といった操作を可能にする。
// - 押下中のキーはプロセス全体のリスト（held_keys）で管理し、どのセッションが押しているかを記録する。
// - 別セッションが押下中のキーを持つ間は、他セッションの入力を拒否する（admit_input、input_busy）。
// - セッション終了時・ランタイム終了時には押しっぱなしのキーを必ず離す（キーが押されたまま
//   OS に残ると、ユーザーの PC 操作がおかしくなるため）。
// 実際のキー送信は OS ごとの DesktopKeyboard 実装（crates/platform-{macos,windows,linux} の
// input/keyboard.rs 等）が担い、各 tools 側から register() で登録される。
// 入力前のチェック admit_input() は crates/cua-driver-core/src/tool.rs のツール実行処理から呼ばれる。

// 【補足】OS ごとのキーボード操作を抽象化したトレイト（Java のインターフェース相当）。
// - resolve: キー名（例: "shift"）を OS 固有のキーコードに変換する。
// - transition: キーを押す（down=true）/離す（down=false）。held は送信後に押下状態となる
//   他キーのコード一覧で、修飾キーフラグの計算などに使う。
pub trait DesktopKeyboard: Send + Sync {
    fn resolve(&self, key: &str) -> Result<u32, String>;
    fn transition(&self, code: u32, down: bool, held: &[u32]) -> Result<(), String>;
}

// 【補足】押下中のキー 1 つ分の記録。
// - manager: どのランタイム（register() 呼び出しごとに採番）が押したか。
// - owner: どのセッションが押したか（他セッションの入力をブロックする判定に使う）。
// - keyboard: 後で離すときに使う OS 実装への参照（Arc で共有）。
struct HeldKey {
    manager: u64,
    owner: DispatchSessionIdentity,
    code: u32,
    keyboard: Arc<dyn DesktopKeyboard>,
}

fn held_keys() -> &'static Mutex<Vec<HeldKey>> {
    static KEYS: OnceLock<Mutex<Vec<HeldKey>>> = OnceLock::new();
    KEYS.get_or_init(|| Mutex::new(Vec::new()))
}

// 【補足】現在押下中の全キーコードを返す。各 OS の DesktopKeyboard 実装が、他の入力を送る際に
// 修飾キーの状態を合わせるため参照する（例: platform-macos の keyboard.rs）。
pub fn held_codes() -> Vec<u32> {
    held_keys()
        .lock()
        .unwrap()
        .iter()
        .map(|key| key.code)
        .collect()
}

// 【補足】入力系ツールを実行してよいかの事前チェック（tool.rs から呼ばれる）。判定順:
// 1. key_down/key_up 自体は常に通す（判定は transition() 側で行う）。
// 2. 押下中のキーが無ければ通す。
// 3. 押下中キーの持ち主が今のセッションと違えば input_busy で拒否。
// 4. 同じセッションでも、許可されるのは「scope=desktop の click/double_click/right_click/scroll/drag で、
//    modifier/key 引数を持たないもの」だけ。文字入力やアプリ単位の入力などは held_keys_active で拒否する
//    （押しっぱなしのキーと他の修飾キー指定が混ざると、意図しないショートカットが発火し得るため）。
// `Result<(), ToolResult>` は Ok なら続行、Err ならそのエラー結果をツール結果として返す意味。
pub(crate) fn admit_input(name: &str, args: &Value) -> Result<(), ToolResult> {
    if matches!(name, "key_down" | "key_up") {
        return Ok(());
    }
    let held = held_keys().lock().unwrap();
    if held.is_empty() {
        return Ok(());
    }
    let owner = current_dispatch_session_identity();
    if held.iter().any(|key| Some(&key.owner) != owner.as_ref()) {
        return Err(crate::computer_use::error(
            "input_busy",
            "Another session holds desktop keys.",
            false,
        ));
    }
    if args["scope"] != "desktop"
        || !matches!(
            name,
            "click" | "double_click" | "right_click" | "scroll" | "drag"
        )
        || args.get("modifier").is_some()
        || args.get("key").is_some()
    {
        return Err(crate::computer_use::error("held_keys_active", "Release held desktop keys before app input, text, chords or clicks with explicit modifiers. Use key_down/key_up for held chords.", false));
    }
    Ok(())
}

// 【補足】キーの押下/解放を 1 回行い、held_keys を更新する。
// - 他セッションが押下中キーを持っていれば input_busy。
// - 押す（down）: すでに押下中なら何もしない（冪等）。未押下なら「先にリストへ追加してから」OS へ送る。
//   送信が失敗しても記録は残す。OS 側で実は押されたかもしれない（不確実）ため、
//   記録を残しておけば後の解放・クリーンアップで確実に離す対象になる（下のテスト参照）。
// - 離す（up）: 未押下なら何もしない。別ランタイムが押したキーは離せない。OS への送信が
//   成功した場合だけリストから除く（失敗したら押下中のまま残し、後で再試行できるようにする）。
fn transition(
    manager: u64,
    keyboard: Arc<dyn DesktopKeyboard>,
    owner: DispatchSessionIdentity,
    code: u32,
    down: bool,
) -> Result<(), ToolResult> {
    let mut held = held_keys().lock().unwrap();
    if held.iter().any(|key| key.owner != owner) {
        return Err(crate::computer_use::error(
            "input_busy",
            "Another session holds desktop keys.",
            false,
        ));
    }
    let index = held.iter().position(|key| key.code == code);
    if down {
        if index.is_some() {
            return Ok(());
        }
        held.push(HeldKey {
            manager,
            owner,
            code,
            keyboard: keyboard.clone(),
        });
        let codes = held.iter().map(|key| key.code).collect::<Vec<_>>();
        keyboard
            .transition(code, true, &codes)
            .map_err(|reason| crate::computer_use::error("operation_failed", reason, true))
    } else {
        let Some(index) = index else {
            return Ok(());
        };
        if held[index].manager != manager {
            return Err(crate::computer_use::error(
                "input_busy",
                "The held key belongs to another runtime.",
                false,
            ));
        }
        let codes = held
            .iter()
            .filter(|key| key.code != code)
            .map(|key| key.code)
            .collect::<Vec<_>>();
        keyboard
            .transition(code, false, &codes)
            .map_err(|reason| crate::computer_use::error("operation_failed", reason, true))?;
        held.remove(index);
        Ok(())
    }
}

// 【補足】指定ランタイム（manager）が押したキーをまとめて離す。session が Some なら、そのセッション
// （session_id または transport_session_id が一致）のキーだけが対象。None なら全セッション分。
// 削除で添字がずれないよう末尾から逆順に走査する。失敗したキーはリストに残し、エラー理由を
// "; " で連結して返す（次回のクリーンアップで再試行される）。
fn release_matching(manager: u64, session: Option<&str>) -> Result<(), String> {
    let mut held = held_keys().lock().unwrap();
    let mut failures = Vec::new();
    for index in (0..held.len()).rev() {
        let key = &held[index];
        if key.manager != manager
            || session.is_some_and(|session| {
                key.owner.session_id != session && key.owner.transport_session_id != session
            })
        {
            continue;
        }
        let codes = held
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != index)
            .map(|(_, key)| key.code)
            .collect::<Vec<_>>();
        match key.keyboard.transition(key.code, false, &codes) {
            Ok(()) => {
                held.remove(index);
            }
            Err(reason) => failures.push(reason),
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

// 【補足】key_down / key_up ツール本体。down フィールドで押す/離すを切り替え、1 つの型で両方を実装する。
// invoke() は 1) バインド済みセッションの確認 2) scope=desktop の確認 3) キー名→コード変換
// 4) transition() 実行、の順で処理する。成功時は「送信した。再試行前に画面を確認せよ」と返す。
struct KeyTool {
    def: ToolDef,
    manager: u64,
    keyboard: Arc<dyn DesktopKeyboard>,
    down: bool,
}

#[async_trait::async_trait]
impl Tool for KeyTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }
    async fn invoke(&self, args: Value) -> ToolResult {
        let Some(owner) = current_dispatch_session_identity() else {
            return crate::computer_use::error(
                "session_unavailable",
                "Holding keys requires a bound session.",
                false,
            );
        };
        if args["scope"] != "desktop" {
            return crate::computer_use::error(
                "invalid_arguments",
                "key_down/key_up require scope:desktop.",
                false,
            );
        }
        let Some(key) = args["key"].as_str() else {
            return crate::computer_use::error("invalid_arguments", "Provide a key name.", false);
        };
        let code = match self.keyboard.resolve(key) {
            Ok(code) => code,
            Err(reason) => return crate::computer_use::error("invalid_arguments", reason, false),
        };
        match transition(self.manager, self.keyboard.clone(), owner, code, self.down) {
            Ok(()) => ToolResult::text("Key state sent; observe before retrying.")
                .with_structured(serde_json::json!({"computer_use":1,"sent":true})),
            Err(result) => result,
        }
    }
}

// 【補足】key_down/key_up ツールをレジストリへ登録する（各 OS の tools 初期化処理から呼ばれる）。
// 1. 呼び出しごとに一意な manager 番号を採番する（同一プロセス内に複数ランタイムがあり得るため）。
// 2. セッション終了フックを登録し、終了したセッションの押下中キーを離す。
// 3. ランタイム終了時のクリーンアップを登録し、このランタイムの全押下中キーを離す。
// 4. 契約（cua_driver_contract）に定義されたツール仕様から key_down/key_up の定義を作って登録する。
pub fn register(registry: &mut ToolRegistry, keyboard: Arc<dyn DesktopKeyboard>) {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let manager = NEXT.fetch_add(1, Ordering::Relaxed);
    registry.retain_session_end_hook(crate::session::register_scoped_fallible_session_end_hook(
        "desktop_keyboard",
        move |session| release_matching(manager, Some(session)),
    ));
    registry.retain_runtime_cleanup(move || {
        if let Err(reason) = release_matching(manager, None) {
            eprintln!("[cua-driver] key cleanup incomplete: {reason}");
        }
    });
    for spec in cua_driver_contract::computer_use::tools()
        .into_iter()
        .filter(|spec| matches!(spec.name, "key_down" | "key_up"))
    {
        let down = spec.name == "key_down";
        registry.register(Box::new(KeyTool {
            def: ToolDef {
                name: spec.name.into(),
                description: spec.description.into(),
                input_schema: spec.input_schema,
                read_only: false,
                destructive: false,
                idempotent: true,
                open_world: true,
            },
            manager,
            keyboard: keyboard.clone(),
            down,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    // 【補足】テスト用の偽キーボード。送信されたイベントを記録し、fail が true なら次の 1 回だけ
    // 失敗を返す（swap で false に戻す）ことで「送信結果が不確実」な状況を再現する。
    #[derive(Default)]
    struct Keyboard {
        events: Mutex<Vec<(u32, bool)>>,
        fail: AtomicBool,
    }
    impl DesktopKeyboard for Keyboard {
        fn resolve(&self, _: &str) -> Result<u32, String> {
            Ok(1)
        }
        fn transition(&self, code: u32, down: bool, _: &[u32]) -> Result<(), String> {
            self.events.lock().unwrap().push((code, down));
            if self.fail.swap(false, Ordering::SeqCst) {
                Err("uncertain dispatch".into())
            } else {
                Ok(())
            }
        }
    }
    // 【補足】検証内容:
    // 1. 押下送信が失敗しても、キーは owner の押下中として記録される。
    // 2. 押下中の間、別セッション（other）からの解放は拒否され、OS へは何も送られない。
    // 3. 同じキーの再押下は冪等で OS へ送らない。
    // 4. セッション終了時の解放が失敗するとキーは残り、transport_session_id 指定の再試行で解放される。
    #[test]
    fn uncertain_down_is_owned_until_successful_release_and_cleanup_retries() {
        let keyboard = Arc::new(Keyboard::default());
        let owner = DispatchSessionIdentity {
            runtime_scope: "keyboard-test".into(),
            session_id: "keyboard-session".into(),
            transport_session_id: "keyboard-transport".into(),
        };
        let mut other = owner.clone();
        other.session_id = "other".into();
        keyboard.fail.store(true, Ordering::SeqCst);
        assert!(transition(991, keyboard.clone(), owner.clone(), 10001, true).is_err());
        assert!(transition(992, keyboard.clone(), other, 10001, false).is_err());
        assert_eq!(*keyboard.events.lock().unwrap(), vec![(10001, true)]);
        assert!(transition(991, keyboard.clone(), owner, 10001, true).is_ok());
        keyboard.fail.store(true, Ordering::SeqCst);
        assert!(release_matching(991, Some("keyboard-session")).is_err());
        assert!(held_codes().contains(&10001));
        release_matching(991, Some("keyboard-transport")).unwrap();
        assert!(!held_codes().contains(&10001));
        assert_eq!(
            *keyboard.events.lock().unwrap(),
            vec![(10001, true), (10001, false), (10001, false)]
        );
    }
}
