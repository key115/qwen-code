//! Cross-platform video-capture abstraction.
//!
//! The recording session calls into a single `VideoBackend` trait; the
//! concrete implementation is selected at process startup by the
//! platform crate. Today:
//!
//! - **macOS:** native ScreenCaptureKit via `platform_macos::video_sckit`
//!   (no extra TCC grant — inherits cua-driver's own Screen Recording
//!   permission, no subprocess).
//! - **Windows + Linux:** ffmpeg subprocess via `video_ffmpeg`
//!   (`gdigrab` / `x11grab` input + libx264 encode).
//!
//! The factory is registered with `set_video_backend_factory` from each
//! platform's `main.rs` startup block, mirroring how `SCREENSHOT_FN` /
//! `AX_SNAPSHOT_FN` are wired in `recording.rs`.
//!
//! `VideoMetadata` is the shape `RecordingSession` stamps into
//! `session.json` after `stop()` — kept identical to the prior concrete
//! `VideoRecorder::stop` return so the on-disk schema is unchanged.
//!
//! プラットフォーム共通の映像キャプチャ用インターフェース。
//!
//! 記録セッションは共通の `VideoBackend` トレイトを呼ぶ。
//! 具体的な実装はプロセス起動時に各プラットフォームの
//! クレートが選ぶ。現在は以下のとおり。
//!
//! - **macOS** は `platform_macos::video_sckit` から
//! ネイティブの ScreenCaptureKit を使う。cua-driver 自身の
//! 画面収録権限を継承し、追加の TCC 許可や子プロセスは不要。
//! - **Windows／Linux** は `video_ffmpeg` で ffmpeg を子プロセスとして
//! 起動し、`gdigrab` または `x11grab` を入力に、libx264 でエンコードする。
//!
//! 各プラットフォームの `main.rs` の起動処理が `set_video_backend_factory` を
//! 呼んでファクトリーを登録する。`recording.rs` の
//! `SCREENSHOT_FN` と `AX_SNAPSHOT_FN` と同じ接続方法である。
//!
//! `VideoMetadata` は、`RecordingSession` が `stop()` の後に
//! `session.json` に書き込む形式。従来の具象実装 `VideoRecorder::stop` の
//! 戻り値と同じ形を保ち、ディスク上のスキーマを維持する。

// 【補足】このファイルの役割: 操作記録（recording）機能で「画面を動画として録画する」部分の
// 抽象化。OS ごとに録画手段が違うため、Java のインターフェース＋ファクトリーに相当する
// トレイト（trait）を定義し、実装の差し替えをプロセス起動時に行う。
// - 登録側: crates/cua-driver-sdk/src/runtime.rs が set_video_backend_factory() を呼ぶ
//   （macOS は platform-macos/src/video_sckit.rs、他 OS は video_ffmpeg.rs の実装）。
// - 利用側: crates/cua-driver-core/src/recording.rs が start_video() で録画を開始し、
//   セッション終了時に VideoBackend::stop() でファイルを確定する。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Finalized metadata returned by `VideoBackend::stop`. Mirrors the
/// Swift impl's `FinalMetadata` so `session.json` carries the same
/// shape across all backends.
///
/// `VideoBackend::stop` が返す確定済みメタデータ。
/// Swift の `FinalMetadata` に合わせることで、どの
/// バックエンドでも `session.json` が同じ形になる。
#[derive(Debug, Clone)]
pub struct VideoMetadata {
    pub path: PathBuf,
    /// Wall-clock duration the recorder was active.
    ///
    /// 録画していた実時間の長さ。
    pub duration_ms: u64,
    /// Whether the backend finalized the mp4 cleanly (playable file).
    ///
    /// バックエンドが mp4 の書き込みを正常に完了し、再生可能なファイルにできたかどうか。
    pub finalized: bool,
}

/// One active capture session. Owned by `RecordingSession` for the
/// session's lifetime; `stop()` consumes it and finalizes the file.
///
/// 実行中のキャプチャセッション 1 件。`RecordingSession` がセッションの
/// 存続中保持し、`stop()` が所有権を引き取ってファイルを確定する。
// 【補足】`Send` は「別スレッドへ所有権を移してよい型」を表す Rust のマーカートレイト。
// `stop(self: Box<Self>)` は self を値で受け取る（消費する）ため、stop 後に同じ録画を
// 再度操作することがコンパイル時に禁止される（二重 stop の防止）。
pub trait VideoBackend: Send {
    fn stop(self: Box<Self>) -> anyhow::Result<VideoMetadata>;
}

/// Spawns a fresh `VideoBackend` writing to `output_path`. Registered
/// once at startup via `set_video_backend_factory`.
///
/// `output_path` に書き込む新しい `VideoBackend` を起動する。
/// `set_video_backend_factory` により起動時に一度登録する。
pub trait VideoBackendFactory: Send + Sync {
    fn start(&self, output_path: &Path) -> anyhow::Result<Box<dyn VideoBackend>>;
}

// 【補足】`OnceLock` は一度だけ値を設定できるスレッド安全なグローバル変数
// （Java の遅延初期化シングルトンに近い）。`Box<dyn ...>` はトレイトオブジェクト、
// つまりインターフェース型の参照で、実体の型は実行時に決まる。
static VIDEO_BACKEND_FACTORY: OnceLock<Box<dyn VideoBackendFactory>> = OnceLock::new();

/// Register the platform's video backend. Idempotent — subsequent calls
/// are silently ignored, matching the other recording-callback setters.
///
/// プラットフォームの映像バックエンドを登録する。他の
/// 記録用コールバックと同じく冪等で、2 回目以降は何もせずに戻る。
pub fn set_video_backend_factory(factory: Box<dyn VideoBackendFactory>) {
    let _ = VIDEO_BACKEND_FACTORY.set(factory);
}

/// Start a video capture using the registered backend. Returns an error
/// when no backend has been registered for this platform (treated by
/// `RecordingSession` as "video failed to start" — the per-turn pipeline
/// keeps running).
///
/// 登録済みのバックエンドで映像のキャプチャを
/// 開始する。この OS 向けのバックエンドが未登録なら
/// エラーを返す。`RecordingSession` は映像の
/// 開始失敗とみなし、ターンごとの記録は継続する。
pub fn start_video(output_path: &Path) -> anyhow::Result<Box<dyn VideoBackend>> {
    let factory = VIDEO_BACKEND_FACTORY
        .get()
        .ok_or_else(|| anyhow::anyhow!("no video backend registered for this platform"))?;
    factory.start(output_path)
}
