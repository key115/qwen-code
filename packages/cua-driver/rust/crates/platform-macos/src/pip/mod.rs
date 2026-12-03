//! Local, read-only previews of successfully observed, authorized windows.
//!
//! 許可されたウィンドウを正常に観測できた場合に、
//! その読み取り専用プレビューをローカルに表示する。

// 【補足】このファイルの役割:
// - PiP（Picture-in-Picture）プレビュー機能の macOS 実装の中枢（コントローラー）。
//   AI エージェントが観測（スクリーンショット取得など）したウィンドウを、小さな常時表示パネルに
//   約 3fps（333ms 間隔）で映し続け、利用者が「エージェントが今どの画面を見ているか」を確認できるようにする。
// - 受信の流れ: cua-driver-core/src/pip_hook.rs の observe_target() → 本ファイルの
//   `impl PipSink for Controller` の observe() → セッションごとの状態（state.rs）に登録。
// - 描画の流れ: 専用スレッド "cua-preview" の sample() が定期的にキャプチャ → state.rs に
//   フレームを公開（publish）→ native.rs の draw() が AppKit のメインスレッドでパネルを更新。
// - 起動: cua-driver/src/main.rs と cua-driver-sdk/src/runtime.rs から initialize() が呼ばれる。
//   ランタイム終了時は cua-driver-sdk/src/runtime.rs が flush_runtime() でキャプチャの完了を待つ。
// - 関連ファイル: pip/state.rs（セッション状態・レイアウト計算）、pip/native.rs（AppKit の窓）。

mod native;
mod state;

use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use cua_driver_core::pip_hook::{self, PipSink, PipTarget};
use image::{ImageFormat, Pixel, Rgba, RgbaImage};
use pip_preview::PipConfig;

// 【補足】1 回のキャプチャ結果（パネル 1 枚分の描画内容）。
// cards は表示するウィンドウ画像の一覧（1 セッションにつき最大 2 枚。state.rs の observe() 参照）、
// targets はキャプチャ時点の対象一覧（パネル側で再度「まだ有効か」を確認するために持ち回る）。
struct Scene {
    cards: Vec<Card>,
    targets: Vec<PipTarget>,
}

// 【補足】ウィンドウ 1 枚分のプレビュー画像。png が None のときは「Window unavailable」と
// ラベル表示する（キャプチャ失敗時）。size は元ウィンドウの大きさで、レイアウト計算に使う。
struct Card {
    window_id: u32,
    png: Option<Vec<u8>>,
    size: (u32, u32),
    label: String,
}

// 【補足】PiP 全体を管理するシングルトン（プロセスに 1 つ）。
// - config: パネルの大きさなどの設定（pip_preview クレートの PipConfig）。
// - sessions: セッション ID → プレビュー状態（state.rs の Sessions）。
// - sampling: キャプチャ用スレッドが動いているか。二重起動を防ぐフラグ。
// - busy: セッション ID → 実行中のキャプチャ数。flush_runtime() が「0 になるまで待つ」ために使う。
// - drained: busy が減ったことを待機側へ知らせる非同期通知（Java の Condition に近い）。
// Rust では共有データを Mutex<T> で包み、lock() したときだけ中身に触れる（Java の synchronized
// ブロックに相当するが、ロックとデータが型で結び付いている点が違う）。
struct Controller {
    config: PipConfig,
    sessions: Mutex<state::Sessions>,
    sampling: Mutex<bool>,
    busy: Mutex<HashMap<String, usize>>,
    drained: tokio::sync::Notify,
}

// 【補足】一度だけ初期化されるグローバル変数（Java の遅延初期化された static final に相当）。
static CONTROLLER: OnceLock<Arc<Controller>> = OnceLock::new();

// 【補足】PiP を有効化する入口。cua-driver/src/main.rs と cua-driver-sdk/src/runtime.rs から呼ばれる。
// 手順:
// 1. 設定で無効なら何もしない。
// 2. すでに Controller があれば、pip_hook に再登録するだけ（再初期化はしない）。
// 3. AppKit をメインスレッドで使えるよう準備し、パネルサイズが許容範囲（幅 160〜2048、高さ 120〜2048）か検査。
// 4. Controller を作り、pip_hook::set_pip_sink() で受信側として登録する。
//    以後、core の観測ツールが実行されるたびに observe() が呼ばれるようになる。
pub fn initialize(config: &PipConfig) -> anyhow::Result<()> {
    if !config.enabled {
        return Ok(());
    }
    if let Some(controller) = CONTROLLER.get() {
        pip_hook::set_pip_sink(Some(controller.clone()));
        return Ok(());
    }
    crate::cursor::overlay::initialize_appkit_on_main_thread().map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        (160..=2048).contains(&config.geometry.width)
            && (120..=2048).contains(&config.geometry.height),
        "preview geometry is outside the supported range"
    );
    let controller = CONTROLLER.get_or_init(|| {
        Arc::new(Controller {
            config: config.clone(),
            sessions: Mutex::new(state::Sessions::default()),
            sampling: Mutex::new(false),
            busy: Mutex::new(HashMap::new()),
            drained: tokio::sync::Notify::new(),
        })
    });
    pip_hook::set_pip_sink(Some(controller.clone()));
    Ok(())
}

// 【補足】指定ランタイム（セッション ID が prefix で始まるもの）の実行中キャプチャがすべて
// 終わるまで待つ（最大 8 秒）。cua-driver-sdk/src/runtime.rs のランタイム停止処理から呼ばれる。
// これがないと、停止後もキャプチャが対象ウィンドウの情報を握ったまま残る恐れがある。
pub async fn flush_runtime(prefix: &str) -> anyhow::Result<()> {
    if let Some(controller) = CONTROLLER.get() {
        controller.wait_runtime(prefix).await?;
    }
    Ok(())
}

// 【補足】キャプチャスレッドが 1 セッション分を処理するための作業単位。
// generation は作業作成時点の世代番号で、処理中に新しい観測が来て世代が進んだら結果を捨てる。
struct SampleJob {
    targets: Vec<PipTarget>,
    session: String,
    generation: u64,
    // Drop the target snapshots before acknowledging this capture's cleanup.
    // このキャプチャの後片付け完了を通知する前に、対象のスナップショットを破棄する。
    _lease: Arc<SampleLease>,
}

// 【補足】「このセッションのキャプチャが実行中」であることを表す貸し出し券（lease）。
// Arc で共有され、最後の参照が消えたときに Drop（Java の try-with-resources の close() に近い、
// スコープを抜けると自動で呼ばれる後片付け）が走り、busy のカウントを 1 減らして待機側に通知する。
// Apple のキャプチャ API のコールバックが呼び出し元より長生きする場合もあるため、
// capture() へもこの lease を渡し、ネイティブ側が使い終わるまでカウントを残す。
struct SampleLease {
    controller: Arc<Controller>,
    session: String,
}

impl Drop for SampleLease {
    fn drop(&mut self) {
        let mut busy = self.controller.busy.lock().unwrap();
        let count = busy.get_mut(&self.session).expect("active preview capture");
        *count -= 1;
        if *count == 0 {
            busy.remove(&self.session);
        }
        self.controller.drained.notify_waiters();
    }
}

// 【補足】AppKit（macOS の GUI フレームワーク）のイベントループをメインスレッドで回す。
// macOS では窓の描画をメインスレッドで行う必要があるため、cua-driver/src/main.rs が
// メインスレッドをこのループに明け渡し、サーバー処理は別スレッドで動かす。
pub fn run_appkit_main_loop() {
    crate::cursor::overlay::run_appkit_main_loop();
}

// 【補足】pip_hook からの通知を受ける実装（Java でいう implements PipSink）。
impl PipSink for Controller {
    // 【補足】観測されたウィンドウをプレビュー対象に加える。
    // 1. セッション ID・pid・ウィンドウ ID が不正、または認可が切れていれば無視。
    // 2. bind_process_lifetime() で「観測時点のプロセス起動時刻」と結び付け、PID 再利用を検出できるようにする。
    // 3. ウィンドウが今も同じ pid に属しているか確認してから state に登録。
    // 4. キャプチャスレッドが止まっていれば起動する（sampling フラグで二重起動防止）。
    fn observe(&self, target: PipTarget) {
        if target.session.is_empty()
            || target.pid <= 0
            || target.window_id == 0
            || !(target.is_live)()
        {
            return;
        }
        let pid = target.pid;
        let Some(target) = bind_process_lifetime(target, move || {
            crate::ax::enablement::process_start_stamp(pid)
        }) else {
            return;
        };
        if !target_is_live(&target) {
            return;
        }
        self.sessions.lock().unwrap().observe(target);
        let mut sampling = self.sampling.lock().unwrap();
        if !*sampling {
            *sampling = true;
            let controller = CONTROLLER.get().unwrap().clone();
            if let Err(error) = std::thread::Builder::new()
                .name("cua-preview".into())
                .spawn(move || controller.sample())
            {
                *sampling = false;
                tracing::warn!("could not start window preview: {error}");
            }
        }
    }

    // 【補足】セッション終了時に呼ばれ、状態を消してパネルを閉じる。
    // remove_runtime は同じ処理をランタイム（prefix 一致のセッション群）単位で行う。
    fn remove_session(&self, session: &str) {
        self.sessions.lock().unwrap().entries.remove(session);
        native::close(session.to_owned());
    }

    fn remove_runtime(&self, prefix: &str) {
        let keys = self.sessions.lock().unwrap().remove_runtime(prefix);
        for key in keys {
            native::close(key);
        }
    }
}

impl Controller {
    // 【補足】flush_runtime() の本体。prefix に一致する busy エントリが無くなるまで待つ。
    // 通知の取りこぼしを防ぐため、busy を確認する「前」に notified() を作って enable() しておく
    // （確認と待機の間に notify_waiters() が来ても見逃さない、条件変数の定石）。
    async fn wait_runtime(&self, prefix: &str) -> anyhow::Result<()> {
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let notified = self.drained.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if !self
                    .busy
                    .lock()
                    .unwrap()
                    .keys()
                    .any(|session| session.starts_with(prefix))
                {
                    return;
                }
                notified.await;
            }
        })
        .await
        .map_err(|_| anyhow::anyhow!("window preview capture did not drain before shutdown"))
    }

    // 【補足】キャプチャスレッド "cua-preview" の本体。observe() から起動される。
    // ループ 1 周の流れ:
    // 1. 全セッションの対象をスナップショットし、SampleJob（+ busy カウント加算）を作る。
    // 2. 対象が 0 件ならスレッドを終了（sampling=false）。observe() と同じ順でロックを取るので競合しない。
    // 3. 各 job について、世代が古ければスキップ。生きている対象が 0 件ならセッションごと削除。
    // 4. capture() で画像を取り、state に publish。新たに描画待ちになったら native::draw() を予約。
    // 5. 1 周が 333ms になるよう sleep（約 3fps）。
    fn sample(self: Arc<Self>) {
        loop {
            let started = Instant::now();
            let jobs: Vec<_> = {
                let sessions = self.sessions.lock().unwrap();
                let mut busy = self.busy.lock().unwrap();
                sessions
                    .entries
                    .iter()
                    .map(|(session, preview)| {
                        *busy.entry(session.clone()).or_default() += 1;
                        SampleJob {
                            targets: preview.targets.clone(),
                            session: session.clone(),
                            generation: preview.generation,
                            _lease: Arc::new(SampleLease {
                                controller: self.clone(),
                                session: session.clone(),
                            }),
                        }
                    })
                    .collect()
            };
            if jobs.is_empty() {
                // Take locks in observe's order so a new observation cannot miss startup.
                // 新しい観測が起動を見落とさないよう、observe と同じ順番でロックを取得する。
                let sessions = self.sessions.lock().unwrap();
                let mut sampling = self.sampling.lock().unwrap();
                if sessions.entries.is_empty() {
                    *sampling = false;
                    return;
                }
                continue;
            }
            for job in jobs {
                let session = &job.session;
                let generation = job.generation;
                if !self.sessions.lock().unwrap().matches(session, generation) {
                    continue;
                }
                let live: Vec<_> = job
                    .targets
                    .iter()
                    .filter(|target| target_is_live(target))
                    .cloned()
                    .collect();
                if live.is_empty() {
                    self.remove_if_current(session, generation);
                    continue;
                }
                {
                    let mut sessions = self.sessions.lock().unwrap();
                    let Some(preview) = sessions
                        .entries
                        .get_mut(session)
                        .filter(|p| p.generation == generation)
                    else {
                        continue;
                    };
                    preview.targets = live.clone();
                }
                let scene = self.capture(live, job._lease.clone());
                if self
                    .sessions
                    .lock()
                    .unwrap()
                    .publish(session, generation, scene)
                {
                    native::draw(session.clone());
                }
            }
            std::thread::sleep(Duration::from_millis(333).saturating_sub(started.elapsed()));
        }
    }

    fn remove_if_current(&self, session: &str, generation: u64) {
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.matches(session, generation) {
            sessions.entries.remove(session);
            native::close(session.to_owned());
        }
    }

    // 【補足】対象ウィンドウ群をキャプチャして Scene を作る。
    // 画像はパネルサイズの 2 倍（Retina 表示向け）に収まるよう縮小して PNG 化する。
    // キャプチャできなかったウィンドウは画像なしの Card にする。
    // 最後にどれか 1 つでも認可が切れていれば、結果全体を None（無効フレーム）として捨てる。
    fn capture(&self, targets: Vec<PipTarget>, lifetime: Arc<dyn Send + Sync>) -> Option<Scene> {
        let bounds = (
            self.config.geometry.width * 2,
            self.config.geometry.height * 2,
        );
        let cards = targets
            .iter()
            .map(|target| {
                if let Some((image, label)) = capture_target(target, lifetime.clone()) {
                    let size = image.dimensions();
                    let (_, _, width, height) = state::fit(size, bounds);
                    let image = image::imageops::resize(
                        &image,
                        width,
                        height,
                        image::imageops::FilterType::Triangle,
                    );
                    let mut png = Cursor::new(Vec::new());
                    let png = image
                        .write_to(&mut png, ImageFormat::Png)
                        .ok()
                        .map(|()| png.into_inner());
                    Card {
                        window_id: target.window_id,
                        png,
                        size,
                        label,
                    }
                } else {
                    let size = crate::windows::window_info_by_id(target.window_id)
                        .filter(|window| window.pid == target.pid)
                        .map(|window| {
                            (
                                window.bounds.width.max(1.0) as u32,
                                window.bounds.height.max(1.0) as u32,
                            )
                        })
                        .unwrap_or((bounds.0, bounds.1));
                    Card {
                        window_id: target.window_id,
                        png: None,
                        size,
                        label: "Window unavailable".into(),
                    }
                }
            })
            .collect();
        if targets.iter().any(|target| !(target.is_live)()) {
            return None;
        }
        Some(Scene { cards, targets })
    }
}

// 【補足】target.is_live を「元の認可が有効 かつ プロセス起動時刻が観測時と同じ」に置き換える。
// PID は OS に再利用されるので、対象アプリが終了して別プロセスが同じ PID を得た場合に、
// その新プロセスの画面を誤って映さないための防御。起動時刻が取れなければ None（安全側に倒す）。
fn bind_process_lifetime(
    mut target: PipTarget,
    start_stamp: impl Fn() -> Option<(u64, u64)> + Send + Sync + 'static,
) -> Option<PipTarget> {
    let observed = start_stamp()?;
    let authorized = target.is_live;
    target.is_live = Arc::new(move || authorized() && start_stamp() == Some(observed));
    Some(target)
}

// 【補足】認可が有効で、かつウィンドウ ID がまだ存在し同じ pid に属しているか。
fn target_is_live(target: &PipTarget) -> bool {
    (target.is_live)()
        && crate::windows::window_info_by_id(target.window_id)
            .is_some_and(|window| window.pid == target.pid)
}

// 【補足】ウィンドウ 1 枚をキャプチャし、(画像, アプリ名ラベル) を返す。
// 安全のため、キャプチャの前後でウィンドウ情報（pid・レイヤー・位置・大きさ）を比べ、
// 途中で変化した・認可や画面収録権限が失われた場合は結果を捨てる（None）。
// その後、エージェントの仮想カーソルを画像に重ね描きし、ラベルは制御文字を除いて 40 文字に切る。
fn capture_target(
    target: &PipTarget,
    lifetime: Arc<dyn Send + Sync>,
) -> Option<(RgbaImage, String)> {
    if !(target.is_live)() || !crate::permissions::status::screen_recording_granted() {
        return None;
    }
    let before = crate::windows::window_info_by_id(target.window_id)?;
    if before.pid != target.pid {
        return None;
    }
    let png = crate::capture::screenshot_window_bytes_native(target.window_id, lifetime).ok()?;
    let after = crate::windows::window_info_by_id(target.window_id)?;
    if before.pid != after.pid
        || before.layer != after.layer
        || before.bounds.x != after.bounds.x
        || before.bounds.y != after.bounds.y
        || before.bounds.width != after.bounds.width
        || before.bounds.height != after.bounds.height
        || !(target.is_live)()
        || !crate::permissions::status::screen_recording_granted()
    {
        return None;
    }
    let mut image = image::load_from_memory(&png).ok()?.into_rgba8();
    let scale = crate::tools::px_frame::validate_capture_frame(
        target.window_id,
        &after.bounds,
        image.width(),
        image.height(),
    )
    .ok()?;
    if let Some(cursor) = crate::cursor::overlay::preview_cursor(&target.session) {
        paint_cursor(&mut image, &cursor, target.window_id, &after.bounds, scale);
    }
    Some((
        image,
        after
            .app_name
            .chars()
            .filter(|c| !c.is_control())
            .take(40)
            .collect(),
    ))
}

// 【補足】エージェントのカーソル（cursor_overlay）をプレビュー画像に合成する。
// カーソルがこのウィンドウに固定（pinned）されていない・非表示・フェードアウト済み・ウィンドウ外なら描かない。
// 座標はデスクトップ座標からウィンドウ左上基準へ変換し、Retina の倍率 scale を掛けて描画する。
// オーバーレイは乗算済みアルファ（premultiplied alpha）なので demultiply() で戻してから合成する。
fn paint_cursor(
    image: &mut RgbaImage,
    cursor: &cursor_overlay::RenderStateCore,
    window_id: u32,
    bounds: &crate::windows::WindowBounds,
    scale: f64,
) {
    if !cursor.cfg.enabled
        || !cursor.visible
        || cursor.idle_alpha < 0.004
        || cursor.pinned_wid != Some(u64::from(window_id))
        || cursor.pos.0 < bounds.x
        || cursor.pos.1 < bounds.y
        || cursor.pos.0 >= bounds.x + bounds.width
        || cursor.pos.1 >= bounds.y + bounds.height
    {
        return;
    }
    let mut local = cursor.clone();
    local.pos = (cursor.pos.0 - bounds.x, cursor.pos.1 - bounds.y);
    let overlay = cursor_overlay::render_frame(
        &local,
        image.width(),
        image.height(),
        0.0,
        0.0,
        None,
        scale as f32,
    );
    for (pixel, mark) in image.pixels_mut().zip(overlay.pixels()) {
        if mark.alpha() != 0 {
            let straight = mark.demultiply();
            pixel.blend(&Rgba([
                straight.red(),
                straight.green(),
                straight.blue(),
                straight.alpha(),
            ]));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】paint_cursor() の検証:
    // - 別ウィンドウ（ID 8）にはカーソルを描かない。
    // - 描画位置はウィンドウ左上基準の論理座標（25,25）を 2 倍した付近（100px 未満）になる。
    // - デスクトップ座標が負（マルチディスプレイの左/上側）でも同じ結果になる。
    // - アイドルでフェードアウトしたカーソルは描かない。
    #[test]
    fn cursor_uses_exact_window_and_logical_origin_before_retina_scaling() {
        let mut cursor =
            cursor_overlay::RenderStateCore::new(cursor_overlay::CursorConfig::default());
        cursor.pos = (125.0, 225.0);
        cursor.pinned_wid = Some(7);
        let bounds = crate::windows::WindowBounds {
            x: 100.0,
            y: 200.0,
            width: 100.0,
            height: 100.0,
        };
        let blank = RgbaImage::from_pixel(200, 200, Rgba([0, 0, 0, 255]));
        let mut image = blank.clone();
        paint_cursor(&mut image, &cursor, 8, &bounds, 2.0);
        assert_eq!(
            image, blank,
            "a different window must not inherit this cursor"
        );
        paint_cursor(&mut image, &cursor, 7, &bounds, 2.0);
        assert_ne!(image, blank);
        assert!(
            image
                .enumerate_pixels()
                .any(|(x, y, p)| x < 100 && y < 100 && p.0 != [0, 0, 0, 255]),
            "cursor must be near the source-local 50px position"
        );
        cursor.pos = (-275.0, -175.0);
        let negative_bounds = crate::windows::WindowBounds {
            x: -300.0,
            y: -200.0,
            ..bounds.clone()
        };
        let mut negative = blank.clone();
        paint_cursor(&mut negative, &cursor, 7, &negative_bounds, 2.0);
        assert_eq!(
            negative, image,
            "negative desktop origins must preserve window-local pixels"
        );
        cursor.pos = (125.0, 225.0);
        cursor.idle_alpha = 0.0;
        let mut hidden = blank.clone();
        paint_cursor(&mut hidden, &cursor, 7, &bounds, 2.0);
        assert_eq!(hidden, blank, "idle fade must propagate to the preview");
    }

    // 【補足】wait_runtime() の検証:
    // - "a/" の job が残っている間は待ち続け、job を drop してもネイティブ側の lease 複製が
    //   残っていればまだ待つ（Apple のコールバックが長生きするケースを想定）。
    // - すべての lease が消えた時点で完了し、その時点で対象のスナップショット（marker）も解放済みであること。
    // - 別ランタイム "b/" の busy には影響しないこと。
    #[tokio::test]
    async fn runtime_drain_waits_for_owned_snapshots_without_stopping_another_owner() {
        let controller = Arc::new(Controller {
            config: PipConfig::default(),
            sessions: Mutex::new(state::Sessions::default()),
            sampling: Mutex::new(false),
            busy: Mutex::new(HashMap::from([("a/one".into(), 1), ("b/two".into(), 1)])),
            drained: tokio::sync::Notify::new(),
        });
        let marker = Arc::new(());
        let weak = Arc::downgrade(&marker);
        let owned = marker.clone();
        drop(marker);
        let job = SampleJob {
            targets: vec![PipTarget {
                session: "a/one".into(),
                pid: 1,
                window_id: 2,
                is_live: Arc::new(move || {
                    let _ = &owned;
                    true
                }),
            }],
            session: "a/one".into(),
            generation: 1,
            _lease: Arc::new(SampleLease {
                controller: controller.clone(),
                session: "a/one".into(),
            }),
        };
        let waiting = controller.clone();
        let drain = tokio::spawn(async move { waiting.wait_runtime("a/").await });
        tokio::task::yield_now().await;
        assert!(!drain.is_finished());
        assert!(weak.upgrade().is_some());
        let native_capture = job._lease.clone();
        drop(job);
        tokio::task::yield_now().await;
        assert!(
            !drain.is_finished(),
            "an Apple callback may outlive its caller's timeout"
        );
        drop(native_capture);
        drain.await.unwrap().unwrap();
        assert!(
            weak.upgrade().is_none(),
            "owner snapshots must drop before acknowledging cleanup"
        );
        assert!(controller.busy.lock().unwrap().contains_key("b/two"));
    }

    // 【補足】bind_process_lifetime() の検証: 起動時刻が取れなければ登録不可、
    // 起動時刻が変わった（PID 再利用）または取れなくなった場合は is_live が false になる。
    #[test]
    fn pid_reuse_or_unprovable_process_identity_invalidates_preview_authority() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let make_target = || PipTarget {
            session: "owner".into(),
            pid: 1,
            window_id: 2,
            is_live: Arc::new(|| true),
        };
        assert!(bind_process_lifetime(make_target(), || None).is_none());
        let stamp = Arc::new(AtomicU64::new(7));
        let current = stamp.clone();
        let target = bind_process_lifetime(make_target(), move || {
            match current.load(Ordering::SeqCst) {
                0 => None,
                value => Some((value, 0)),
            }
        })
        .unwrap();
        assert!((target.is_live)());
        stamp.store(8, Ordering::SeqCst);
        assert!(
            !(target.is_live)(),
            "the same PID must not inherit a prior process's preview"
        );
        stamp.store(0, Ordering::SeqCst);
        assert!(!(target.is_live)(), "missing identity must fail closed");
    }

    // 【補足】認可が切れた対象は、ネイティブのキャプチャ API を呼ぶ前に弾かれることを検証する。
    #[test]
    fn revoked_observation_never_reaches_native_capture() {
        let target = PipTarget {
            session: "ended".into(),
            pid: 1,
            window_id: 2,
            is_live: Arc::new(|| false),
        };
        assert!(capture_target(&target, Arc::new(())).is_none());
        assert!(!target_is_live(&target));
    }
}
