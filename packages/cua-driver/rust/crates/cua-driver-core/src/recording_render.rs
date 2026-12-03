//! Zoom-on-click renderer. Reads a recording directory produced by
//! `start_recording`, builds an ffmpeg filter graph that applies the
//! zoom curve from `recording_zoom`, and writes a new MP4.
//!
//! Cross-platform by construction: the only OS dep is the ffmpeg
//! subprocess, which is already cross-platform.
//!
//! Reference: `packages/cua-driver/swift/Sources/CuaDriverCore/Recording/Render/RecordingRenderer.swift`
//!
//! ## Why a sendcmd file instead of one giant filter expression
//!
//! The naive approach is to fold the entire zoom timeline into one big
//! `crop=…:if(between(t,t1,t2),...)` expression chain. ffmpeg's
//! expression parser has practical depth limits (varies by build, ~50-
//! 100 nests) and debugging a stringified curve is painful.
//!
//! The cleaner approach is `sendcmd`: pre-compute per-frame
//! `(scale, focus_x, focus_y)` in Rust, write timed `crop` + `scale`
//! parameter changes into a sendcmd file, and let ffmpeg apply them in
//! sequence. The sendcmd file is human-readable for verification.
//!
//! ## What we emit
//!
//! Filter chain: `sendcmd=f=<file>,crop=w=W:h=H:x=X:y=Y,scale=outW:outH`
//! plus the standard `pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p`
//! tail for codec compatibility.
//!
//! `sendcmd` issues commands like `crop w 800` at exact timestamps. We
//! sample the zoom curve at 30 Hz (matching the recorded framerate)
//! and write one command set per sample — produces smooth animation
//! since ffmpeg internally interpolates between consecutive frame
//! updates.
//!
//! クリックに合わせてズームする映像のレンダラー。`start_recording` が
//! 作ったディレクトリを読み、`recording_zoom` のズーム曲線を
//! 適用する ffmpeg のフィルターグラフを構成し、新しい MP4 に書き出す。
//!
//! OS に依存するのは、すでに複数のプラットフォームに対応して
//! いる ffmpeg の子プロセスだけなので、同じ実装を各 OS で使える。
//!
//! 参照実装は `packages/cua-driver/swift/Sources/CuaDriverCore/Recording/Render/RecordingRenderer.swift`。
//!
//! ## 巨大なフィルター式の代わりに sendcmd ファイルを使う理由
//!
//! ズームのタイムラインを `crop=…:if(between(t,t1,t2),...)` の
//! ような式を連ねた一つの式に詰め込む方法もある。だが ffmpeg の
//! 式パーサーには実用上の深さ制限（ビルドによって異なるが
//! 約 50～100 段）があり、文字列にした曲線のデバッグも難しい。
//!
//! `sendcmd` なら、フレームごとの `(scale, focus_x, focus_y)` を
//! Rust で事前計算し、時刻付きの `crop` と `scale` の
//! パラメーター変更を sendcmd ファイルに書き、ffmpeg に
//! 順次適用させられる。検証時にはファイルを人が直接読める。
//!
//! ## 生成するフィルター
//!
//! フィルター列は `sendcmd=f=<file>,crop=w=W:h=H:x=X:y=Y,scale=outW:outH`。
//! 末尾にコーデックの互換性を保つ標準の
//! `pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p` を付ける。
//!
//! `sendcmd` は正確なタイムスタンプで `crop w 800` などの
//! 命令を発行する。録画のフレームレートと同じ 30 Hz で
//! ズーム曲線をサンプリングし、各サンプルにつき一組の
//! 命令を書く。連続するフレーム更新を ffmpeg が
//! 内部で補間するので、アニメーションが滑らかになる。

// 【補足】このファイルの役割: 録画済みディレクトリ（`recording.rs` が書き出した
// recording.mp4 と各ターンの action.json）を読み、クリック位置に寄るズーム演出を
// かけた MP4 を ffmpeg で書き出す「後処理（オフライン）レンダラー」。
// 呼び出し元は CLI の `qwen-cua-driver recording render` サブコマンド
// （`crates/cua-driver/src/cli.rs` の run_recording_render()）。
// 録画データの読み込みは `recording_loader.rs` の load()、
// ズーム区間の算出は `recording_zoom.rs` の generate_zoom_regions() が担う。
// 【注意: 実装との差異】上のモジュールドキュメントは sendcmd ファイル方式を説明しているが、
// 現在の実装（render() / build_zoompan_expressions()）は sendcmd を使わず、
// `zoompan` フィルターの式を文字列で組み立てる方式になっている。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::recording_loader::{load, LoadError};
use crate::recording_zoom::{generate_zoom_regions, ZoomRegion};
use crate::video_ffmpeg::{find_ffmpeg, find_ffprobe};

/// Default zoom magnification.
///
/// 既定のズーム倍率。
const DEFAULT_ZOOM_SCALE: f64 = 2.0;

// 【補足】レンダリングの設定。CLI 引数（--no-zoom、--scale）から作られる。
// Java でいえば設定用の POJO に近い。`#[derive(Clone)]` で値コピーが可能になる。
#[derive(Debug, Clone)]
pub struct RenderOptions {
    /// Skip the zoom curve and re-encode the input as-is. Useful as a
    /// baseline (same resolution, same duration, no visual change) to
    /// verify the reader/writer pipeline independent of the zoom math.
    ///
    /// ズーム曲線を適用せず入力をそのまま再エンコードする。
    /// 解像度・長さ・見た目が同じ映像を基準に、
    /// 読み書きの経路をズーム計算と独立して検証できる。
    pub no_zoom: bool,
    /// Zoom scale at the peak of each region. `2.0` is 2× magnification.
    ///
    /// 各区間のピーク時のズーム倍率。`2.0` は 2 倍に拡大する。
    pub default_scale: f64,
}

impl Default for RenderOptions {
    fn default() -> Self {
        Self {
            no_zoom: false,
            default_scale: DEFAULT_ZOOM_SCALE,
        }
    }
}

// 【補足】render() の結果。出力先パス、入力映像の長さ（ミリ秒、ffprobe が無ければ 0）、
// 生成したズーム区間の数を CLI が表示に使う。
#[derive(Debug)]
pub struct RenderResult {
    pub output_path: PathBuf,
    pub input_duration_ms: f64,
    pub zoom_region_count: usize,
}

/// Render a recording directory at `input_dir` into a polished mp4 at
/// `output_path`.
///
/// `input_dir` の録画ディレクトリを読み込み、
/// 処理後の mp4 を `output_path` に書き出す。
///
/// 【補足】処理の流れ:
/// 1. `load()` で録画ディレクトリ（session.json、turn-NNNNN/action.json 等）を読み、クリック一覧と動画情報を得る。
/// 2. PATH 上の ffmpeg を探す。無ければインストール方法を含むエラーを返す。
/// 3. クリック一覧からズーム区間（ZoomRegion）を作る（`no_zoom` なら空）。
/// 4. 区間があれば zoompan の z/x/y 式を作り、デバッグ用に render.expression.txt にも書き出す。
/// 5. ffmpeg を子プロセスとして同期実行し（`output()` は終了まで待つ）、失敗時は stderr をエラーに含める。
///
/// 戻り値の `anyhow::Result` は「どんなエラー型でも包める Result」で、Java の
/// `throws Exception` に近い使い方。`?` 演算子はエラーなら即 return する（例外の伝播に相当）。
pub fn render(
    input_dir: &Path,
    output_path: &Path,
    opts: &RenderOptions,
) -> anyhow::Result<RenderResult> {
    let traj =
        load(input_dir).map_err(|e: LoadError| anyhow::anyhow!("load {input_dir:?}: {e}"))?;
    let ffmpeg = find_ffmpeg().ok_or_else(|| {
        anyhow::anyhow!(
            "ffmpeg not found on PATH. Install with: \
             winget install Gyan.FFmpeg (Windows), \
             brew install ffmpeg (macOS), \
             or apt install ffmpeg (Linux)."
        )
    })?;

    let in_dur = probe_duration_ms(&traj.metadata.video_path).unwrap_or(0.0);

    // Build the filter chain. The two paths diverge:
    //   - `no_zoom`: just transcode through codec-compatibility pad+pix_fmt
    //   - normal:    generate sendcmd file, prepend crop+scale chain
    // フィルター列を組み立てる。次の二つの経路に分かれる。
    //   - `no_zoom` では、コーデック互換の pad と pix_fmt だけを適用して再エンコードする。
    //   - 通常は sendcmd ファイルを生成し、先頭に crop と scale を追加する。
    let regions = if opts.no_zoom {
        Vec::new()
    } else {
        generate_zoom_regions(&traj.clicks, opts.default_scale)
    };

    if let Some(parent) = output_path.parent() {
        std::fs::create_dir_all(parent).ok();
    }

    let filter_chain = if regions.is_empty() {
        // Pure transcode path.
        // 映像を再エンコードするだけの経路。
        "pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p".to_string()
    } else {
        // **Per-frame** smooth zoom via the `zoompan` filter. Earlier
        // attempts using `crop`'s `w`/`h` expressions silently failed
        // because the `crop` filter evaluates w/h **once at init** —
        // only x/y are evaluated per frame. zoompan was designed for
        // this exact use case (Ken Burns-style zoom): its `z`, `x`, `y`
        // expressions all evaluate every output frame.
        //
        // Knobs:
        //   - z (zoom factor): expression from `build_zoom_expression`
        //   - x, y (top-left of source crop window in input coords):
        //         expressions from `build_xy_expressions`
        //   - d=1: produce one output frame per input frame (zoompan's
        //         default is 90 which is a slideshow assumption)
        //   - fps=30: target frame rate
        //   - s=WxH: output size matches input
        //
        // 日本語
        // zoompan フィルターで「フレームごとに」滑らかにズームする。以前は `crop` の
        // `w`/`h` 式を使おうとしたが、`crop` は w/h を「初期化時に 1 回だけ」評価し、
        // フレームごとに評価されるのは x/y だけなので、黙って期待どおりに動かなかった。
        // zoompan はまさにこの用途（Ken Burns 風ズーム）向けで、`z`・`x`・`y` の式を
        // 出力フレームごとに評価する。
        //
        // 指定するパラメーター。
        //   - z はズーム倍率。`build_zoom_expression` が返す式を使う。
        //   - x, y は入力座標系で表した切り抜き領域の左上。
        // `build_xy_expressions` が返す式を使う。
        //   - d=1 は入力 1 フレームごとに出力 1 フレームを生成する。
        // zoompan の既定値 90 はスライドショー向けである。
        //   - fps=30 は目標フレームレート。
        //   - s=WxH で出力を入力と同じ寸法にする。
        let video_w = traj.metadata.video_width as f64;
        let video_h = traj.metadata.video_height as f64;
        let (zoom_expr, x_expr, y_expr) = build_zoompan_expressions(
            &regions,
            video_w,
            video_h,
            traj.metadata.display_scale_factor,
        );
        let expr_dump = input_dir.join("render.expression.txt");
        let _ = std::fs::write(
            &expr_dump,
            format!("z:\n{zoom_expr}\n\nx:\n{x_expr}\n\ny:\n{y_expr}\n"),
        );
        format!(
            "zoompan=z='{z}':x='{x}':y='{y}':d=1:s={w}x{h}:fps=30,\
             pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p",
            z = zoom_expr,
            x = x_expr,
            y = y_expr,
            w = traj.metadata.video_width,
            h = traj.metadata.video_height,
        )
    };

    // Build ffmpeg command.
    // ffmpeg のコマンドを組み立てる。
    let mut cmd = Command::new(&ffmpeg);
    cmd.arg("-y")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(&traj.metadata.video_path)
        .arg("-vf")
        .arg(&filter_chain)
        .arg("-c:v")
        .arg("libx264")
        .arg("-preset")
        .arg("medium") // medium is fine for off-line render
        // オフラインのレンダリングには medium で十分。
        .arg("-pix_fmt")
        .arg("yuv420p")
        .arg("-movflags")
        .arg("+faststart")
        .arg(output_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let out = cmd
        .output()
        .map_err(|e| anyhow::anyhow!("spawn ffmpeg: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        anyhow::bail!("ffmpeg failed (exit {}): {stderr}", out.status);
    }

    Ok(RenderResult {
        output_path: output_path.to_owned(),
        input_duration_ms: in_dur,
        zoom_region_count: regions.len(),
    })
}

/// Build the three `zoompan` expressions (`z`, `x`, `y`) that drive
/// smooth per-frame zoom. zoompan's `time` variable is seconds-since-
/// stream-start; per-region branches use it the same way as the old
/// crop-expression approach.
///
/// Per-region math (in seconds — `time` is the stream-presentation
/// timestamp in seconds; we use `time` because zoompan's `t` variable
/// is overloaded):
///
/// ```text
///   in_t     = clip((time - START)/ZOOM_IN_SEC,  0, 1)
///   out_t    = clip((END - time)/ZOOM_OUT_SEC,   0, 1)
///   phase    = (during zoom-in) in_t → (during hold) 1 → (during zoom-out) out_t
///   ease     = 1 - (1-phase)^5         // quintic ease-out
///   z        = 1 + ease * (SCALE - 1)  // zoompan zoom factor
///   x        = clip(focus_x - iw/(2*z),  0, iw - iw/z)
///   y        = clip(focus_y - ih/(2*z),  0, ih - ih/z)
/// ```
///
/// zoompan semantics: `z` is the zoom factor (1 = no zoom, 2 = 2×),
/// `x` / `y` are the top-left of the source crop window in INPUT
/// coords, source crop size is `iw/z`-by-`ih/z`. Output is always
/// `s=WxH` (set in the filter args).
///
/// フレームごとに滑らかにズームするため、
/// `zoompan` の 3 式（`z`、`x`、`y`）を作る。
/// zoompan の `time` はストリーム開始からの秒数。区間ごと
/// に分岐する際、以前の crop の式と同様にこの値を使う。
///
/// 区間ごとの計算。`time` はストリームの
/// 表示タイムスタンプを秒で表す。zoompan の `t` は
/// 用途が複数あるため `time` を使う。
///
/// zoompan では `z` が倍率（1 は拡大なし、2 は 2 倍）、
/// `x` と `y` が入力座標での切り抜き領域の左上を表す。
/// 元画像での切り抜き寸法は幅 `iw/z`、高さ `ih/z`。
/// 出力は常にフィルター引数の `s=WxH` で指定する。
///
/// 【補足】`points_to_pixels` は録画時の表示倍率（display_scale_factor、Retina なら 2.0）。
/// クリック座標は論理座標（ポイント）で記録されているため、動画のピクセル座標に変換する。
/// 戻り値は区間ごとの `if(between(time,開始,終了), 区間の式, 次の式)` を入れ子にした
/// 3 本の文字列。区間が多いほど式が深くなる点に注意（モジュール冒頭の深さ制限の話）。
fn build_zoompan_expressions(
    regions: &[ZoomRegion],
    video_w: f64,
    video_h: f64,
    points_to_pixels: f64,
) -> (String, String, String) {
    // Outside-region defaults: no zoom, anchored at origin (since the
    // crop window IS the full frame at z=1).
    // 区間外ではズームなしとし、原点に合わせる。
    // z=1 なら切り抜き領域はフレーム全体である。
    let mut z_expr = "1".to_string();
    let mut x_expr = "0".to_string();
    let mut y_expr = "0".to_string();

    // Iterate in REVERSE — outer `if` covers the FIRST region, nested
    // `else` branches cover later ones, final fallthrough = no-zoom.
    // 逆順に回す。最も外側の `if` が最初の区間、入れ子の `else` が
    // 後続の区間を扱い、どれにも該当しなければズームしない。
    for region in regions.iter().rev() {
        let start_s = region.start_ms / 1000.0;
        let end_s = region.end_ms / 1000.0;
        let (zoom_in_ms, zoom_out_ms) = region.effective_durations();
        let zoom_in_s = (zoom_in_ms / 1000.0).max(1e-3);
        let zoom_out_s = (zoom_out_ms / 1000.0).max(1e-3);
        let in_end_s = start_s + zoom_in_s;
        let out_start_s = end_s - zoom_out_s;

        // Focus in pixels.
        // ピクセル単位の注目位置。
        let fx_px = region.focus_x * points_to_pixels;
        let fy_px = region.focus_y * points_to_pixels;
        let peak_scale = region.scale;

        // Phase + ease + scale_at_t expressed in zoompan's `time` var.
        // 段階、イージング、scale_at_t を zoompan の `time` で表す。
        let in_t = format!("max(0,min(1,(time-{start_s})/{zoom_in_s}))");
        let out_t = format!("max(0,min(1,({end_s}-time)/{zoom_out_s}))");
        let phase = format!("if(lt(time,{in_end_s}),{in_t},if(gt(time,{out_start_s}),{out_t},1))");
        let ease = format!("(1-pow(1-({phase}),5))");
        let region_z = format!("(1+{ease}*({peak_scale}-1))");
        // x = clip(focus - iw/(2*z), 0, iw - iw/z)
        // （x は「注目点 − 切り抜き幅の半分」を、0 〜「画面幅 − 切り抜き幅」の範囲に収めた値。
        //   これで注目点が中央に来つつ、切り抜き枠が画面外にはみ出さない）
        // 【補足】具体例: 幅 1920px、z=2 なら切り抜き幅は 960px。注目点 x=100px のとき
        // 100-480=-380 は 0 に切り上げられ、画面左端に寄せた枠になる。
        let region_x =
            format!("max(0,min({video_w}-{video_w}/{region_z},{fx_px}-{video_w}/(2*{region_z})))");
        let region_y =
            format!("max(0,min({video_h}-{video_h}/{region_z},{fy_px}-{video_h}/(2*{region_z})))");

        z_expr = format!("if(between(time,{start_s},{end_s}),{region_z},{z_expr})");
        x_expr = format!("if(between(time,{start_s},{end_s}),{region_x},{x_expr})");
        y_expr = format!("if(between(time,{start_s},{end_s}),{region_y},{y_expr})");
    }

    (z_expr, x_expr, y_expr)
}

/// Use ffprobe to get the input video duration in ms. Falls back to 0
/// when ffprobe isn't available; the renderer still produces output
/// but the sendcmd tail may stop earlier than the actual frames.
///
/// ffprobe で入力映像の長さをミリ秒で取得する。ffprobe が
/// ない場合は 0 に戻る。レンダラーは出力できるが、sendcmd の
/// 指定末尾が実際の最終フレームより前になることがある。
fn probe_duration_ms(video_path: &Path) -> Option<f64> {
    let ffprobe = find_ffprobe()?;
    let out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(video_path)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    let secs: f64 = s.trim().parse().ok()?;
    Some(secs * 1000.0)
}
