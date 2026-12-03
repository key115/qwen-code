//! Internal, local-only preview notifications after an authorized observation.
//!
//! 認可済みの観測後にローカルのプレビューへ送る内部通知。

// 【補足】このファイルの役割:
// - PiP（Picture-in-Picture、操作対象ウィンドウを小窓で表示するプレビュー）へ
//   「どのウィンドウが観測されたか」を知らせるための、プロセス全体で 1 つのフック（差し込み口）。
// - core クレート自身は PiP を描画しない。受信側（PipSink）は macOS 版の
//   packages/cua-driver/rust/crates/platform-macos/src/pip/mod.rs が set_pip_sink() で登録する。
// - 送信側は core の tool.rs（観測ツール実行後、`pip_hook::enabled()` を確認して observe_target）と、
//   platform-macos/src/tools/mod.rs（セッション/ランタイム終了時の remove_session / remove_runtime）。
// - Sink が未登録（None）の環境（Linux/Windows やプレビュー無効時）では、すべての関数が何もしない。

use std::sync::{Arc, RwLock};

// 【補足】PiP に渡す「観測したウィンドウ」の情報。
// session はセッション ID、pid/window_id は対象アプリのプロセス ID とウィンドウ ID。
// is_live は「その観測の認可（authorization）がまだ有効か」を後から問い合わせるクロージャ。
// `Arc<dyn Fn() -> bool + Send + Sync>` は Java でいう「スレッド間で共有できる
// BooleanSupplier の参照カウント付きポインタ」に相当する。
#[derive(Clone)]
pub struct PipTarget {
    pub session: String,
    pub pid: i32,
    pub window_id: u32,
    /// Rechecks the observation's authority without extending its lifetime.
    ///
    /// 観測に対する認可を再確認する。有効期間は延長しない。
    pub is_live: Arc<dyn Fn() -> bool + Send + Sync>,
}

// 【補足】PiP 通知の受信側インターフェース（Java の interface 相当。trait）。
// - observe: 観測されたウィンドウを PiP の表示対象として通知する。
// - remove_session: 指定セッションが終了したので、その表示を片付ける。
// - remove_runtime: 指定プレフィックスで始まるセッション群（1 ランタイム分）をまとめて片付ける。
pub trait PipSink: Send + Sync {
    fn observe(&self, target: PipTarget);
    fn remove_session(&self, session: &str);
    fn remove_runtime(&self, prefix: &str);
}

// 【補足】登録中の Sink を保持するグローバル変数（Java の static フィールド相当）。
// RwLock で保護し、読み取りは並行可能・書き換えは排他にしている。
static SINK: RwLock<Option<Arc<dyn PipSink>>> = RwLock::new(None);

// 【補足】Sink を登録/差し替え/解除（None）する。macOS の PiP 起動処理から呼ばれる。
pub fn set_pip_sink(sink: Option<Arc<dyn PipSink>>) {
    *SINK.write().unwrap() = sink;
}

pub fn enabled() -> bool {
    SINK.read().unwrap().is_some()
}

// 【補足】以下 3 関数は共通パターン:
// 1. 読み取りロックを取って Arc を clone する（参照カウントを増やすだけで安価）。
// 2. その文（statement）の終わりでロックが解放される。
// 3. ロックを持たない状態で Sink のメソッドを呼ぶ。
// こうしないと、Sink の中で set_pip_sink() を呼んだ場合に（書き込みロック待ちで）
// デッドロックする。下のテストがまさにこの状況を検証している。
pub fn observe_target(target: PipTarget) {
    let sink = SINK.read().unwrap().clone();
    if let Some(sink) = sink {
        sink.observe(target);
    }
}

pub fn remove_session(session: &str) {
    let sink = SINK.read().unwrap().clone();
    if let Some(sink) = sink {
        sink.remove_session(session);
    }
}

pub fn remove_runtime(prefix: &str) {
    let sink = SINK.read().unwrap().clone();
    if let Some(sink) = sink {
        sink.remove_runtime(prefix);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // 【補足】テスト用の Sink。受け取った通知を文字列として記録するだけ。
    // 他テストと並行実行されてもグローバル SINK の影響を受けないよう、
    // "pip-hook-test/..." という固有の名前のときだけ記録する。
    #[derive(Default)]
    struct Receiver(Mutex<Vec<String>>);

    impl PipSink for Receiver {
        fn observe(&self, target: PipTarget) {
            if target.session == "pip-hook-test/two" {
                self.0.lock().unwrap().push(target.session);
                // Receivers may release the hook during teardown.
                // 終了処理中は受信側がフックを解放してもよい。
                set_pip_sink(None);
            }
        }
        fn remove_session(&self, session: &str) {
            if session == "pip-hook-test/one" {
                self.0.lock().unwrap().push(format!("session:{session}"));
            }
        }
        fn remove_runtime(&self, prefix: &str) {
            if prefix == "pip-hook-test/runtime/" {
                self.0.lock().unwrap().push(format!("runtime:{prefix}"));
            }
        }
    }

    // 【補足】検証内容:
    // 1. Sink を差し替えると、以降の通知は新しい Sink にだけ届く（first にはセッション削除 1 件のみ）。
    // 2. Sink の observe() の中で set_pip_sink(None) を呼んでもデッドロックしない
    //    （＝レジストリのロックを保持したまま Sink を呼んでいない）。
    // 3. 解除後の remove_session("ignored") はどちらにも届かない。
    #[test]
    fn replaceable_sink_is_called_without_holding_its_registry_lock() {
        let first = Arc::new(Receiver::default());
        set_pip_sink(Some(first.clone()));
        remove_session("pip-hook-test/one");
        let second = Arc::new(Receiver::default());
        set_pip_sink(Some(second.clone()));
        remove_runtime("pip-hook-test/runtime/");
        observe_target(PipTarget {
            session: "pip-hook-test/two".into(),
            pid: 1,
            window_id: 2,
            is_live: Arc::new(|| true),
        });
        remove_session("ignored");
        assert_eq!(*first.0.lock().unwrap(), ["session:pip-hook-test/one"]);
        assert_eq!(
            *second.0.lock().unwrap(),
            ["runtime:pip-hook-test/runtime/", "pip-hook-test/two"]
        );
    }
}
