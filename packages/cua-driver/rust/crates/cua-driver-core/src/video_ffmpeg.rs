//! ffmpeg-subprocess video backend (Windows + Linux).
//!
//! macOS uses native ScreenCaptureKit in `platform_macos::video_sckit`
//! — that backend doesn't need ffmpeg and doesn't carry the TCC
//! per-binary subprocess gotcha. This file is the cross-platform
//! fallback for OSes where we ship a subprocess pipeline instead.
//!
//! Inputs per OS:
//! - **Windows:** `gdigrab` (full virtual desktop)
//! - **Linux:**   `x11grab` (`$DISPLAY` env var, defaults to `:0.0`)
//!
//! Encoder is `libx264 -preset ultrafast -pix_fmt yuv420p` everywhere.
//! Lifecycle: spawn → caller stays alive → send `q\n` on stdin for a
//! clean shutdown that finalizes the moov atom (force-kill on stall).
//!
//! ffmpeg を子プロセスとして使う Windows／Linux 用映像バックエンド。
//!
//! macOS は `platform_macos::video_sckit` がネイティブの
//! ScreenCaptureKit を使う。ffmpeg は不要で、子プロセスの
//! バイナリごとに TCC の許可が必要になる問題もない。このファイルは、
//! 子プロセスを使う構成で配布する他の OS 向けの共通代替処理である。
//!
//! OS ごとの映像入力。
//! - **Windows** は `gdigrab` で仮想デスクトップ全体を取得する。
//! - **Linux** は `x11grab` を使う（環境変数 `$DISPLAY` でディスプレイを指定し、既定は `:0.0`）。
//!
//! エンコーダーはすべて `libx264 -preset ultrafast -pix_fmt yuv420p`。子プロセスを
//! 起動し、呼び出し元が存続する間は録画を続ける。終了時は標準入力に `q\n` を送り、
//! moov アトムを書き終えてから正常終了させる。停止したままなら強制終了する。

// 【補足】このファイルの役割: video.rs の VideoBackend トレイトを ffmpeg 子プロセスで実装する。
// - 登録: crates/cua-driver-sdk/src/runtime.rs が Windows/Linux で
//   FfmpegVideoBackendFactory を set_video_backend_factory() に渡す。
// - find_ffmpeg()/find_ffprobe() は録画以外からも使われる（recording_tools.rs の
//   ffmpeg 有無チェック、recording_render.rs / recording_loader.rs の mp4 解析）。
// 【補足】moov アトムは mp4 の目次にあたるデータで、ffmpeg が正常終了時に書く。
// 強制終了（kill）するとこれが欠けて再生できないファイルになるため、まず `q` を送って
// ffmpeg 自身に終了処理をさせ、応答がないときだけ kill する。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use crate::video::{VideoBackend, VideoBackendFactory, VideoMetadata};

// 【補足】フィールドを持たないファクトリー（ユニット構造体）。start() のたびに ffmpeg を新規起動する。
pub struct FfmpegVideoBackendFactory;

impl VideoBackendFactory for FfmpegVideoBackendFactory {
    fn start(&self, output_path: &Path) -> anyhow::Result<Box<dyn VideoBackend>> {
        FfmpegVideoBackend::start(output_path).map(|b| Box::new(b) as Box<dyn VideoBackend>)
    }
}

// 【補足】録画中の ffmpeg 1 プロセス分の状態。child は子プロセスのハンドル、
// started_at は録画時間（duration_ms）を計算するための開始時刻。
pub struct FfmpegVideoBackend {
    child: Child,
    output_path: PathBuf,
    started_at: Instant,
    /// Drains ffmpeg's stderr so its pipe doesn't fill up and block the
    /// encoder. The collected tail is read in `stop()` for diagnostics
    /// when ffmpeg exits non-zero.
    ///
    /// ffmpeg の標準エラーを読み続け、パイプが満杯に
    /// なってエンコーダーが止まるのを防ぐ。ゼロ以外の
    /// 終了コードなら、`stop()` が収集済みの末尾を診断に使う。
    stderr_thread: Option<std::thread::JoinHandle<Vec<u8>>>,
}

impl FfmpegVideoBackend {
    fn start(output_path: &Path) -> anyhow::Result<Self> {
        let output_path = output_path.to_path_buf();

        let ffmpeg = match find_ffmpeg() {
            Some(p) => p,
            None => anyhow::bail!(
                "ffmpeg not found on PATH. Install with: \
                 winget install Gyan.FFmpeg (Windows) or \
                 apt install ffmpeg (Linux)."
            ),
        };

        if let Some(parent) = output_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                anyhow::anyhow!(
                    "failed to create recording output directory {}: {e}",
                    parent.display()
                )
            })?;
        }

        // 【補足】組み立てるコマンドは概ね次の形になる（Linux の例）:
        //   ffmpeg -y -loglevel error -f x11grab -framerate 30 -draw_mouse 1 -i :0.0
        //     -vf pad=... -c:v libx264 -preset ultrafast -pix_fmt yuv420p
        //     -movflags +faststart -g 30 <output.mp4>
        // -y は上書き許可、+faststart は moov を先頭に移して再生開始を速くする、
        // -g 30 は 30 フレームごとにキーフレームを入れる（シークしやすくする）指定。
        let mut cmd = Command::new(&ffmpeg);
        cmd.arg("-y").arg("-loglevel").arg("error");

        platform_input_args(&mut cmd);

        // yuv420p needs even dimensions; pad rather than crop so the full
        // display stays in frame on odd resolutions (e.g. 1512×949 Win11).
        // yuv420p には偶数の寸法が必要。1512×949 の Win11 など奇数の
        // 解像度でも画面全体が映るよう、切り抜かず余白を追加する。
        cmd.arg("-vf").arg("pad=ceil(iw/2)*2:ceil(ih/2)*2");

        cmd.arg("-c:v")
            .arg("libx264")
            .arg("-preset")
            .arg("ultrafast")
            .arg("-pix_fmt")
            .arg("yuv420p")
            .arg("-movflags")
            .arg("+faststart")
            .arg("-g")
            .arg("30")
            .arg(&output_path);

        cmd.stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| anyhow::anyhow!("Failed to spawn ffmpeg ({}): {e}", ffmpeg.display()))?;

        // 【補足】stderr を読む専用スレッドを起動する。読み切った後は末尾 4096 バイトだけ残し、
        // エラー時の診断メッセージ（stop() や下の即時終了チェック）に使う。
        // `move` クロージャは stderr の所有権をスレッドへ移す Rust の書き方。
        let stderr_thread = child.stderr.take().map(|mut stderr| {
            std::thread::spawn(move || -> Vec<u8> {
                use std::io::Read;
                let mut buf = Vec::with_capacity(4096);
                let _ = stderr.read_to_end(&mut buf);
                let len = buf.len();
                if len > 4096 {
                    buf.drain(..len - 4096);
                }
                buf
            })
        });

        // Fast-fail probe — surface stderr immediately when ffmpeg dies
        // on startup (bad input device, missing codec). Without this the
        // recording session would record a useless empty mp4.
        // 入力デバイスの誤りやコーデック不足で ffmpeg が
        // 起動直後に終了したら、ただちに検出して標準エラーを
        // 示す。空の mp4 を記録したままにしないためである。
        // 【補足】try_wait() は終了を待たずに「終了済みなら Some(status)、実行中なら None」を返す。
        // 1.5 秒間 100ms 間隔で確認し、その間生きていれば起動成功とみなす。
        let probe_deadline = Instant::now() + Duration::from_millis(1500);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let tail = stderr_thread
                        .map(|h| h.join().unwrap_or_default())
                        .unwrap_or_default();
                    let tail_str = String::from_utf8_lossy(&tail);
                    let _ = child.kill();
                    anyhow::bail!("ffmpeg exited immediately ({status}). stderr tail:\n{tail_str}");
                }
                Ok(None) => {
                    if Instant::now() >= probe_deadline {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) => anyhow::bail!("ffmpeg try_wait failed: {e}"),
            }
        }

        Ok(FfmpegVideoBackend {
            child,
            output_path,
            started_at: Instant::now(),
            stderr_thread,
        })
    }
}

impl VideoBackend for FfmpegVideoBackend {
    // 【補足】録画停止の手順:
    //   1. 標準入力に "q\n" を送り、ffmpeg に正常終了を依頼する。
    //   2. 最大 3 秒、80ms 間隔で終了を確認する。終了コード 0 なら成功、それ以外はエラー。
    //   3. 期限切れなら kill して wait（ゾンビプロセスを残さないため回収）し、タイムアウトエラー。
    //   4. stderr スレッドを join し、失敗時は stderr の末尾をログに出す。
    // `?` 演算子はエラーなら即座に呼び出し元へ返す（Java の throws に近い）。
    fn stop(mut self: Box<Self>) -> anyhow::Result<VideoMetadata> {
        let elapsed = self.started_at.elapsed();
        if let Some(mut stdin) = self.child.stdin.take() {
            let _ = stdin.write_all(b"q\n");
            let _ = stdin.flush();
        }

        let shutdown_timeout = Duration::from_millis(3000);
        let deadline = Instant::now() + shutdown_timeout;
        let result = loop {
            match self.child.try_wait()? {
                Some(status) if status.success() => break Ok(()),
                Some(status) => {
                    let cause = status
                        .code()
                        .map_or_else(|| status.to_string(), |code| format!("code {code}"));
                    break Err(anyhow::anyhow!("ffmpeg exited with {cause}"));
                }
                None if Instant::now() > deadline => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    break Err(anyhow::anyhow!(
                        "ffmpeg shutdown timed out after {} ms",
                        shutdown_timeout.as_millis()
                    ));
                }
                None => std::thread::sleep(Duration::from_millis(80)),
            }
        };
        if let Some(handle) = self.stderr_thread.take() {
            let stderr = handle.join().unwrap_or_default();
            if let Err(error) = &result {
                tracing::warn!(target: "recording",
                    %error,
                    stderr_tail = %String::from_utf8_lossy(&stderr),
                    "ffmpeg shutdown failed");
            }
        }
        result?;
        Ok(VideoMetadata {
            path: self.output_path,
            duration_ms: elapsed.as_millis() as u64,
            finalized: true,
        })
    }
}

/// Locate `ffprobe` next to the resolved `ffmpeg`. Used by the recording
/// renderer to probe mp4 duration. ffprobe ships next to ffmpeg in every
/// distro I've seen.
///
/// 特定した `ffmpeg` と同じディレクトリで `ffprobe` を探す。
/// 録画レンダラーが mp4 の長さを調べるために使う。原著者が確認した
/// すべてのディストリビューションでは ffprobe は ffmpeg に同梱される。
pub fn find_ffprobe() -> Option<PathBuf> {
    let ffmpeg = find_ffmpeg()?;
    if ffmpeg
        .parent()
        .map(|p| p.as_os_str().is_empty())
        .unwrap_or(true)
    {
        return Some(PathBuf::from("ffprobe"));
    }
    let mut p = ffmpeg.clone();
    p.set_file_name(if cfg!(target_os = "windows") {
        "ffprobe.exe"
    } else {
        "ffprobe"
    });
    if p.exists() {
        Some(p)
    } else {
        None
    }
}

// 【補足】ffmpeg 実行ファイルを探す。探索順:
//   1. PATH 上の `ffmpeg -version` が成功すればそれを使う。
//   2. Windows: winget（Gyan.FFmpeg パッケージ）や chocolatey の典型的なインストール先。
//   3. Linux / macOS: /usr/bin や Homebrew などの典型的なパス。
// `#[cfg(target_os = ...)]` はコンパイル対象 OS でだけ有効になるブロック（条件付きコンパイル）。
// `pub(crate)` は同じクレート内だけに公開する可視性（Java のパッケージプライベートに近い）。
pub(crate) fn find_ffmpeg() -> Option<PathBuf> {
    if Command::new("ffmpeg")
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some(PathBuf::from("ffmpeg"));
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(local_appdata) = std::env::var("LOCALAPPDATA") {
            let pkg_root = PathBuf::from(local_appdata).join("Microsoft/WinGet/Packages");
            if let Ok(entries) = std::fs::read_dir(&pkg_root) {
                for e in entries.flatten() {
                    let name = e.file_name();
                    if name.to_string_lossy().starts_with("Gyan.FFmpeg") {
                        if let Ok(sub_entries) = std::fs::read_dir(e.path()) {
                            for sub in sub_entries.flatten() {
                                let cand = sub.path().join("bin").join("ffmpeg.exe");
                                if cand.exists() {
                                    return Some(cand);
                                }
                            }
                        }
                    }
                }
            }
        }
        for p in &[
            "C:/ProgramData/chocolatey/bin/ffmpeg.exe",
            "C:/tools/ffmpeg/bin/ffmpeg.exe",
        ] {
            let pb = PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        for p in &[
            "/usr/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/snap/bin/ffmpeg",
        ] {
            let pb = PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        // ffmpeg backend isn't wired on macOS, but recording_render still
        // calls find_ffprobe to inspect existing mp4s. Keep the macOS
        // probe so that path keeps working when ffmpeg is installed.
        // macOS の録画は ffmpeg バックエンドを使わないが、recording_render は
        // 既存の mp4 を調べるために find_ffprobe を呼ぶ。ffmpeg を
        // インストール済みならこの経路が動くよう、macOS 用の検出処理を保つ。
        for p in &[
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/usr/bin/ffmpeg",
        ] {
            let pb = PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
    }

    None
}

// 【補足】OS ごとの画面キャプチャ入力（-f gdigrab / x11grab と入力元）をコマンドに追加する。
fn platform_input_args(cmd: &mut Command) {
    let framerate = "30";

    #[cfg(target_os = "windows")]
    {
        cmd.arg("-f")
            .arg("gdigrab")
            .arg("-framerate")
            .arg(framerate)
            .arg("-draw_mouse")
            .arg("1")
            .arg("-i")
            .arg("desktop");
    }

    #[cfg(target_os = "linux")]
    {
        let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":0.0".into());
        // x11grab draws the real X pointer by default. When the synthetic agent
        // cursor is the actor (the usual case for a recorded run), the real
        // pointer is just noise — set CUA_DRIVER_RS_DRAW_SYSTEM_CURSOR=0 to
        // suppress it so only the agent cursor appears.
        // x11grab は既定で実際の X ポインターも描く。記録時に
        // 一般的な合成エージェントカーソルの操作では、実ポインターは
        // 映像の妨げになる。CUA_DRIVER_RS_DRAW_SYSTEM_CURSOR=0 を
        // 指定すると実ポインターを隠し、エージェントカーソルだけを映せる。
        let draw_mouse = match std::env::var("CUA_DRIVER_RS_DRAW_SYSTEM_CURSOR").as_deref() {
            Ok("0") => "0",
            _ => "1",
        };
        cmd.arg("-f")
            .arg("x11grab")
            .arg("-framerate")
            .arg(framerate)
            .arg("-draw_mouse")
            .arg(draw_mouse)
            .arg("-i")
            .arg(display);
    }

    // macOS not wired here — the macOS factory is `SckitVideoBackendFactory`
    // in platform-macos and the ffmpeg backend is never registered.
    // macOS はこの経路を使わない。platform-macos 内の `SckitVideoBackendFactory` が
    // ファクトリーとなり、ffmpeg バックエンドは登録しない。
    #[cfg(target_os = "macos")]
    {
        let _ = framerate;
        let _ = cmd;
    }
}

// 【補足】stop() の終了処理のテスト。実際の ffmpeg を使わず、テストバイナリ自身を
// 「偽の ffmpeg」として子プロセス起動する（テストランナーに --exact で encoder_child だけを
// 実行させる自己再帰の手法）。環境変数 CUA_P7_ENCODER_CHILD_MODE で終了の仕方を切り替える。
#[cfg(test)]
mod shutdown_tests {
    use super::*;

    // 【補足】偽エンコーダー本体。環境変数が無い通常のテスト実行では何もせず成功する。
    // 子プロセスとして起動された場合は "q\n" を受け取るまで待ち、モードに応じて
    // 正常終了（ok）／終了コード 23（exit23）／応答なしで固まる（timeout）のいずれかを演じる。
    #[test]
    fn encoder_child() {
        let Ok(mode) = std::env::var("CUA_P7_ENCODER_CHILD_MODE") else {
            return;
        };
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
        assert_eq!(line, "q\n");
        eprintln!("owned encoder fixture received shutdown");
        match mode.as_str() {
            "exit23" => std::process::exit(23),
            "timeout" => loop {
                std::thread::sleep(Duration::from_secs(1));
            },
            _ => {}
        }
    }

    // 【補足】3 つのモードそれぞれで stop() が期待どおりの結果（成功／終了コードのエラー／
    // タイムアウトのエラー）を返すこと、そしてタイムアウト時も子プロセスを kill・回収して
    // 戻ってくること（テストがハングしないこと）を検証する。
    #[test]
    fn stop_reports_encoder_exit_and_timeout_after_reaping_child() {
        for (mode, expected) in [
            ("ok", None),
            ("exit23", Some("ffmpeg exited with code 23")),
            ("timeout", Some("ffmpeg shutdown timed out after 3000 ms")),
        ] {
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "video_ffmpeg::shutdown_tests::encoder_child",
                    "--nocapture",
                ])
                .env("CUA_P7_ENCODER_CHILD_MODE", mode)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let mut stderr = child.stderr.take().unwrap();
            let stderr_thread = std::thread::spawn(move || {
                use std::io::Read;
                let mut bytes = Vec::new();
                stderr.read_to_end(&mut bytes).unwrap();
                bytes
            });
            let backend = FfmpegVideoBackend {
                child,
                output_path: PathBuf::from("unused-fixture.mp4"),
                started_at: Instant::now(),
                stderr_thread: Some(stderr_thread),
            };
            let result = Box::new(backend).stop();
            match expected {
                Some(message) => assert_eq!(result.unwrap_err().to_string(), message),
                None => assert!(result.unwrap().finalized),
            }
        }
    }
}
