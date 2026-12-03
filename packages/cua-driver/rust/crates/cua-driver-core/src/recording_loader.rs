//! Read a `start_recording` output directory into the inputs the
//! renderer needs: `SessionMetadata` block, sorted `[ClickEvent]`,
//! sorted `[CursorSample]`, and sorted `[ActionSpan]`. Pure file I/O
//! and JSON parsing — cross-platform.
//!
//! Reference: `packages/cua-driver/swift/Sources/CuaDriverCore/Recording/Render/TrajectoryLoader.swift`
//!
//! Failure philosophy: missing optional files (cursor.jsonl, no
//! click-class turns) degrade to empty vectors; the renderer copes
//! with zero clicks (output = raw input re-encoded, no zoom). Missing
//! structurally-required files (session.json, recording.mp4) return
//! a hard `LoadError` since a render with no video has nothing to do.
//!
//! `start_recording` の出力ディレクトリから、描画に
//! 必要な `SessionMetadata` と、ソートした `[ClickEvent]`、
//! `[CursorSample]`、`[ActionSpan]` を読み込む。ファイル
//! 入出力と JSON 解析だけなのでプラットフォームに依存しない。
//!
//! 参照実装は `packages/cua-driver/swift/Sources/CuaDriverCore/Recording/Render/TrajectoryLoader.swift`。
//!
//! 任意のファイル（cursor.jsonl など）やクリック系ターンが
//! なくても、空のベクターとして扱う。クリックが 0 件でも、
//! レンダラーは元の映像をズームせず再エンコードできる。
//! 構造上必須の session.json や recording.mp4 がない場合
//! は `LoadError` を返す。映像がなければ描画できないためである。

// 【補足】このファイルの役割: 録画ディレクトリ（`recording.rs` の RecordingSession が
// 書き出す session.json / recording.mp4 / cursor.jsonl / turn-NNNNN/action.json）を読み、
// オフラインレンダラーが使う構造体 `LoadedTrajectory` に変換する。
// 主な呼び出し元は `recording_render.rs` の render()。
// 読み取った ClickEvent / CursorSample / ActionSpan の型は `recording_zoom.rs` で定義され、
// そこでズーム区間の計算に使われる。
// ディレクトリ構成の例:
//   <dir>/session.json, <dir>/recording.mp4, <dir>/cursor.jsonl,
//   <dir>/turn-00001/action.json, <dir>/turn-00002/action.json, ...

use std::path::{Path, PathBuf};

use serde_json::Value;
use thiserror::Error;

use crate::recording_zoom::{ActionSpan, ClickEvent, CursorSample, WindowBounds};

// ── public types ─────────────────────────────────────────────────────────────
// ── 公開する型 ──

// 【補足】録画全体の情報（動画の寸法、カーソルサンプル数、表示倍率、動画パス）。
#[derive(Debug, Clone)]
pub struct SessionMetadata {
    pub video_width: u32,
    pub video_height: u32,
    pub cursor_sample_count: usize,
    /// Display backing-scale factor (1.0 on non-Retina, 2.0 on Retina).
    /// Multiplies cursor-space points → video pixels.
    ///
    /// ディスプレイの描画倍率（通常のディスプレイは 1.0、Retina は 2.0）。
    /// カーソル座標のポイントに掛けて映像のピクセルに換算する。
    pub display_scale_factor: f64,
    /// Source mp4 path (absolute), as recorded by the recording session.
    ///
    /// 記録セッションが保存した入力 mp4 の絶対パス。
    pub video_path: PathBuf,
}

// 【補足】load() の戻り値。trajectory（軌跡）は「録画中にエージェントが行った操作の時系列」の意味。
// clicks はズーム区間の算出に、action_spans は可変速再生（操作していない区間を早送りする等）に使う。
#[derive(Debug)]
pub struct LoadedTrajectory {
    pub metadata: SessionMetadata,
    pub clicks: Vec<ClickEvent>,
    pub cursor_samples: Vec<CursorSample>,
    /// All action turns (click/type-class) projected as spans, for
    /// variable-speed playback. Empty when the trajectory has no
    /// addressable timing data.
    ///
    /// 可変速再生のために、クリック・入力系の
    /// 全操作ターンを時間区間に変換したもの。
    /// 操作履歴に使える時刻がなければ空になる。
    pub action_spans: Vec<ActionSpan>,
}

// 【補足】読み込み失敗の種類。`thiserror` の `#[error("...")]` 属性が Display 実装
// （エラーメッセージ）を自動生成する。Java でいえば例外クラスの階層を enum 1 つで表したもの。
#[derive(Debug, Error)]
pub enum LoadError {
    #[error("session.json not found at {0}")]
    SessionMissing(PathBuf),
    #[error("session.json at {0} is malformed: {1}")]
    SessionMalformed(PathBuf, String),
    #[error("recording.mp4 not found at {0}")]
    VideoMissing(PathBuf),
}

// ── entry point ──────────────────────────────────────────────────────────────
// ── 入口（外から呼ばれる関数） ──

// 【補足】録画ディレクトリを読む入口。session.json と recording.mp4 は必須（無ければ Err）、
// それ以外（cursor.jsonl、turn-*）は欠けていても空の Vec で続行する。
pub fn load(dir: &Path) -> Result<LoadedTrajectory, LoadError> {
    let session_path = dir.join("session.json");
    let cursor_path = dir.join("cursor.jsonl");
    let video_path = dir.join("recording.mp4");

    let metadata = load_session_metadata(&session_path, &video_path)?;
    if !video_path.exists() {
        return Err(LoadError::VideoMissing(video_path));
    }

    let cursor_samples = load_cursor_samples(&cursor_path);
    let clicks = load_clicks(dir);
    let action_spans = load_action_spans(dir);

    Ok(LoadedTrajectory {
        metadata,
        clicks,
        cursor_samples,
        action_spans,
    })
}

// ── session.json ─────────────────────────────────────────────────────────────
// ── session.json（録画全体のメタデータ）を読む ──

fn load_session_metadata(
    session_path: &Path,
    video_path: &Path,
) -> Result<SessionMetadata, LoadError> {
    if !session_path.exists() {
        return Err(LoadError::SessionMissing(session_path.to_owned()));
    }
    let text = std::fs::read_to_string(session_path)
        .map_err(|e| LoadError::SessionMalformed(session_path.to_owned(), e.to_string()))?;
    let v: Value = serde_json::from_str(&text)
        .map_err(|e| LoadError::SessionMalformed(session_path.to_owned(), e.to_string()))?;

    // Width/height may not yet exist in session.json (the recorder we
    // just shipped doesn't write them — that's a follow-up). Probe the
    // recording.mp4 directly with ffprobe to learn the dimensions.
    // リリースしたばかりの記録器は幅と高さをまだ書き込まないため、
    // session.json にその値がないことがある。記録器の対応は今後の作業となる。
    // ffprobe で recording.mp4 を直接調べ、寸法を取得する。
    let (mut video_width, mut video_height) = (0u32, 0u32);
    if let Some(vid) = v.get("video") {
        video_width = vid.get("width").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
        video_height = vid.get("height").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
    }
    if video_width == 0 || video_height == 0 {
        if let Some((w, h)) = probe_video_dimensions(video_path) {
            video_width = w;
            video_height = h;
        }
    }

    let cursor_sample_count = v
        .get("cursor")
        .and_then(|c| c.get("sample_count"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0) as usize;

    let display_scale_factor = v
        .get("display_scale_factor")
        .and_then(|x| x.as_f64())
        .unwrap_or(1.0);

    Ok(SessionMetadata {
        video_width,
        video_height,
        cursor_sample_count,
        display_scale_factor,
        video_path: video_path.to_owned(),
    })
}

/// Shell to `ffprobe` to learn the recorded mp4's pixel dimensions.
/// Returns `None` if ffprobe isn't available or the output isn't
/// parseable — the renderer falls back to 1920×1080 only as an
/// absolute last resort.
///
/// `ffprobe` を別プロセスで実行し、録画した mp4 の
/// ピクセル寸法を取得する。コマンドがない場合や出力を
/// 解析できない場合は `None` を返す。レンダラーは
/// 他に手段がない場合だけ 1920×1080 を使う。
///
/// 【注意: 実装との差異】現在の Rust 実装には 1920×1080 へのフォールバックが見当たらない。
/// session.json に寸法が無く ffprobe も失敗すると、video_width/height は 0 のまま
/// `recording_render.rs` に渡される。
fn probe_video_dimensions(video_path: &Path) -> Option<(u32, u32)> {
    use std::process::Command;
    let ffprobe = crate::video_ffmpeg::find_ffprobe()?;
    let out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0:s=x",
        ])
        .arg(video_path)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    let trimmed = s.trim();
    let mut parts = trimmed.split('x');
    let w: u32 = parts.next()?.trim().parse().ok()?;
    let h: u32 = parts.next()?.trim().parse().ok()?;
    Some((w, h))
}

// ── cursor.jsonl ─────────────────────────────────────────────────────────────
// ── cursor.jsonl（カーソル位置の時系列サンプル）を読む ──

// 【補足】JSON Lines（1 行 1 JSON）形式を 1 行ずつ解析する。壊れた行や x/y の無い行は
// エラーにせず読み飛ばす（録画が途中で強制終了して最終行が欠けても全体を失わないため）。
// 最後に時刻 t_ms 順に並べ替える。`partial_cmp` は f64 の比較（NaN があると比較不能なので
// その場合は Equal 扱い）。Java の Comparator に相当する。
fn load_cursor_samples(path: &Path) -> Vec<CursorSample> {
    if !path.exists() {
        return Vec::new();
    }
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    let mut out: Vec<CursorSample> = Vec::with_capacity(text.len() / 48);
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let t_ms = double_value(v.get("t_ms")).unwrap_or(0.0);
        let x = match double_value(v.get("x")) {
            Some(x) => x,
            None => continue,
        };
        let y = match double_value(v.get("y")) {
            Some(y) => y,
            None => continue,
        };
        out.push(CursorSample { t_ms, x, y });
    }
    out.sort_by(|a, b| {
        a.t_ms
            .partial_cmp(&b.t_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

// ── turn-*/action.json → clicks ──────────────────────────────────────────────
// ── turn-*/action.json からクリックを抽出 ──

// 【補足】ディレクトリ直下の `turn-` で始まるサブディレクトリを全て走査し、
// クリック系ツールの action.json だけを ClickEvent に変換する。read_dir の順序は OS 依存で
// 保証されないため、最後に時刻順へ並べ替えている。
fn load_clicks(dir: &Path) -> Vec<ClickEvent> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return out,
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_s = name.to_string_lossy();
        if !name_s.starts_with("turn-") {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let action_path = path.join("action.json");
        if let Some(c) = parse_click_turn(&action_path) {
            out.push(c);
        }
    }
    out.sort_by(|a, b| {
        a.t_ms
            .partial_cmp(&b.t_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

// 【補足】1 ターン分の action.json を読み、クリックなら座標と時刻を返す。
// 戻り値の Option は Java の Optional に相当し、関数内の `?` は「None なら即 None を返す」の意味。
fn parse_click_turn(action_path: &Path) -> Option<ClickEvent> {
    let text = std::fs::read_to_string(action_path).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let tool = v.get("tool")?.as_str()?;
    if !is_click_class_tool(tool) {
        return None;
    }

    // Coordinate recovery, in priority order:
    //   1. `arguments.{x,y}` — pixel-addressed clicks pass coords directly.
    //   2. `click_point.{x,y}` — recorded by the session for some click paths.
    //   3. `result_summary` text scan — for element-indexed clicks the
    //      recorder doesn't yet write click_point but the tool result
    //      surfaces the screen coords like "Performed UIA Invoke on [28]
    //      (screen (745,679))". Parsing that out keeps zoom working for
    //      the element_index workflow until the session is updated to
    //      record click_point for that path too.
    // 次の優先順で座標を復元する。
    //   1. `arguments.{x,y}`。ピクセル指定のクリックは座標を直接渡す。
    //   2. `click_point.{x,y}`。一部のクリック経路ではセッションが座標を記録する。
    //   3. `result_summary` のテキストから読み取る。要素インデックスで
    // 指定したクリックではまだ click_point を記録しないが、
    // 結果には「Performed UIA Invoke on [28] (screen (745,679))」の
    // ように画面座標がある。この経路でも click_point を
    // 記録するようになるまで、テキストを解析し
    // て element_index を使う操作でもズームできるようにする。
    let (x, y) = if let Some(args) = v.get("arguments") {
        let ax = double_value(args.get("x"));
        let ay = double_value(args.get("y"));
        if let (Some(x), Some(y)) = (ax, ay) {
            (x, y)
        } else if let Some(cp) = v.get("click_point") {
            (double_value(cp.get("x"))?, double_value(cp.get("y"))?)
        } else {
            parse_screen_from_summary(
                v.get("result_summary")
                    .and_then(|s| s.as_str())
                    .unwrap_or(""),
            )?
        }
    } else if let Some(cp) = v.get("click_point") {
        (double_value(cp.get("x"))?, double_value(cp.get("y"))?)
    } else {
        return None;
    };

    let t_ms = double_value(v.get("t_ms_from_session_start"))?;
    Some(ClickEvent { t_ms, x, y })
}

/// Pull "(screen (X,Y))" out of a tool-result text. Returns `(x, y)`
/// when the pattern is present and parses as numbers. Used as last-
/// resort coord recovery for element-indexed clicks whose action.json
/// doesn't yet carry click_point.
///
/// ツール結果のテキストに「(screen (X,Y))」があり、
/// 数値を解析できれば `(x, y)` を返す。action.json に
/// まだ click_point を持たない要素インデックス指定の
/// クリックで、最後の手段として座標を復元するために使う。
fn parse_screen_from_summary(summary: &str) -> Option<(f64, f64)> {
    // Looking for: "...(screen (123,456))..." — find the inner parens
    // right after "screen ".
    // 「...(screen (123,456))...」という表記から、
    // 「screen 」の直後にある内側の括弧を探す。
    let idx = summary.find("(screen (")?;
    let rest = &summary[idx + "(screen (".len()..];
    let close = rest.find("))")?;
    let pair = &rest[..close];
    let mut parts = pair.splitn(2, ',');
    let x: f64 = parts.next()?.trim().parse().ok()?;
    let y: f64 = parts.next()?.trim().parse().ok()?;
    Some((x, y))
}

// 【補足】ズームの対象とする「クリック系」ツール名。`matches!` は値がパターンのどれかに
// 一致するかを bool で返すマクロ。
fn is_click_class_tool(name: &str) -> bool {
    matches!(name, "click" | "double_click" | "right_click")
}

// 【補足】可変速再生で「操作中」とみなすツール名。クリック系に加えて文字入力系を含む。
fn is_click_or_type_class_tool(name: &str) -> bool {
    matches!(
        name,
        "click" | "double_click" | "right_click" | "type_text" | "type_text_chars"
    )
}

// ── turn-*/action.json → action spans ────────────────────────────────────────
// ── turn-*/action.json から操作の時間区間を抽出 ──

fn load_action_spans(dir: &Path) -> Vec<ActionSpan> {
    let mut spans = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return spans,
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_s = name.to_string_lossy();
        if !name_s.starts_with("turn-") {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Some(s) = parse_action_span(&path.join("action.json")) {
            spans.push(s);
        }
    }
    spans.sort_by(|a, b| {
        a.start_ms
            .partial_cmp(&b.start_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    spans
}

// 【補足】1 ターンを「開始〜終了」の時間区間に変換する。終了時刻は
// t_ms_from_session_start（ツール完了時刻）、開始時刻は t_start_ms_from_session_start
// （無ければ終了時刻と同じ＝長さ 0 の区間）。window_bounds は幅・高さが正のときだけ採用する。
fn parse_action_span(action_path: &Path) -> Option<ActionSpan> {
    let text = std::fs::read_to_string(action_path).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let tool = v.get("tool")?.as_str()?;
    if !is_click_or_type_class_tool(tool) {
        return None;
    }

    let end_ms = double_value(v.get("t_ms_from_session_start"))?;
    let start_ms = double_value(v.get("t_start_ms_from_session_start")).unwrap_or(end_ms);

    let window_bounds = v.get("window_bounds").and_then(|wb| {
        let x = double_value(wb.get("x"))?;
        let y = double_value(wb.get("y"))?;
        let width = double_value(wb.get("width"))?;
        let height = double_value(wb.get("height"))?;
        if width > 0.0 && height > 0.0 {
            Some(WindowBounds {
                x,
                y,
                width,
                height,
            })
        } else {
            None
        }
    });

    let click_point = v.get("click_point").and_then(|cp| {
        let x = double_value(cp.get("x"))?;
        let y = double_value(cp.get("y"))?;
        Some((x, y))
    });

    Some(ActionSpan {
        start_ms,
        end_ms,
        window_bounds,
        click_point,
        focus_waypoints: None,
    })
}

// ── helpers ──────────────────────────────────────────────────────────────────
// ── 補助となる処理 ──

// 【補足】JSON 値を f64 に変換する。数値（浮動小数・符号付き・符号なし整数）に加え、
// "123.4" のような文字列も受け付ける。Swift 版など別実装が書いたファイルでも型揺れに耐えるため【推測】。
fn double_value(v: Option<&Value>) -> Option<f64> {
    let v = v?;
    if let Some(d) = v.as_f64() {
        return Some(d);
    }
    if let Some(i) = v.as_i64() {
        return Some(i as f64);
    }
    if let Some(u) = v.as_u64() {
        return Some(u as f64);
    }
    if let Some(s) = v.as_str() {
        return s.parse().ok();
    }
    None
}
