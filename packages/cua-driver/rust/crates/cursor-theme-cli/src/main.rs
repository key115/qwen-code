//! Short-lived, unprivileged cursor-theme authoring tool.
//!
//! 短時間だけ実行する、特権を必要としないカーソルテーマ作成ツール。

// 【補足】このファイルの役割: `cua-cursor-theme` バイナリ（CLI）の全実装。CUA ドライバーは
// エージェントの操作位置を示す「アニメーション付きカーソル」を画面に重ねて描くが、その見た目（テーマ）を
// 作成・検証・インストールするためのツール。`qwen-cua-driver cursor-theme <サブコマンド>` として
// 呼ばれると、crates/cua-driver/src/main.rs がこのバイナリへ引数を転送して実行する。
// 処理の中心は「ソース（.lottie = dotLottie 形式の ZIP）→ コンパイル済みテーマ（.cua-theme）」の変換:
// 1. read_source_archive: ZIP を安全に展開（サイズ・件数・パス・ファイル種別を厳しく制限）
// 2. compile_source: マニフェスト（cua/theme.json, manifest.json）を検証し、操作（idle, click 等）ごとに
//    アニメーションをコンパイル
// 3. compile_animation / compile_layer: Lottie の JSON を 1 フレームずつ評価し、ベクター描画命令の列に変換
// テーマのエンコード・インストール・描画は cursor-overlay クレート（../cursor-overlay）側にある。
// 信頼できない第三者のテーマファイルを扱う前提なので、入力検証が多い。

use anyhow::{anyhow, bail, Context, Result};
use cursor_overlay::{
    encode_theme, inspect_artifact, install_artifact, list_installed_themes, uninstall_theme,
    validate_compiled_theme, CompiledAnimation, CompiledDrawCommand, CompiledFrame,
    CompiledGeometry, CompiledStroke, CompiledTheme, CompiledTransform, CursorAction,
    CursorVisualState, ReducedMotion, THEME_PROFILE,
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{Cursor, Read},
    path::{Component, Path, PathBuf},
};
use zip::ZipArchive;

// 【補足】入力制限。ZIP 爆弾（展開すると巨大になるファイル）やメモリ枯渇を防ぐ上限値と、
// テーマ仕様 v2 で固定のキャンバス（128x128 ピクセル）・フレームレート（30fps）・最大フレーム数（4 秒分）。
const MAX_ARCHIVE_BYTES: usize = 24 * 1024 * 1024;
const MAX_ENTRY_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 80;
const CANVAS: u32 = 128;
const FPS: f32 = 30.0;
const MAX_FRAMES: usize = 120;

// 【補足】型エイリアス。ZIP 内のパス → 中身のバイト列、および (元の ZIP 全体, 展開済みエントリ) の組。
// BTreeMap はキー順に並ぶ Map（Java の TreeMap 相当）で、処理順を決定的にする。
type SourceArchiveEntries = BTreeMap<String, Vec<u8>>;
type SourceArchive = (Vec<u8>, SourceArchiveEntries);

// 【補足】`cua/theme.json`（Cua 独自のマニフェスト）の構造。serde の Deserialize で JSON から直接
// 構造体に変換する（Java の Jackson の @JsonProperty に近い）。deny_unknown_fields により未知のキーは
// エラーにして、綴り間違いや旧仕様のフィールドを黙って無視しない。
// actions は "idle" や "click" などの操作名 → 使うアニメーションの対応表。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ThemeManifest {
    schema: String,
    id: String,
    name: String,
    version: String,
    author: String,
    license: String,
    compatibility: Compatibility,
    canvas: Canvas,
    hotspot: Hotspot,
    actions: BTreeMap<String, AnimationRef>,
    #[serde(default)]
    variants: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct Compatibility {
    profile: String,
    semantics: u32,
}

#[derive(Debug, Deserialize)]
struct Canvas {
    width: u32,
    height: u32,
    fps: f32,
}

#[derive(Debug, Deserialize)]
struct Hotspot {
    x: u16,
    y: u16,
}

// 【補足】still_frame は「動きを減らす（reduced motion）」設定時などに表示する静止フレームの番号。
#[derive(Debug, Deserialize)]
struct AnimationRef {
    animation: String,
    #[serde(default)]
    still_frame: u16,
}

// 【補足】dotLottie 標準の `manifest.json`。ここではアニメーション ID の一覧だけを読む。
#[derive(Debug, Deserialize)]
struct DotLottieManifest {
    animations: Vec<DotLottieAnimation>,
}

#[derive(Debug, Deserialize)]
struct DotLottieAnimation {
    id: String,
}

fn usage() -> &'static str {
    "Usage:
  qwen-cua-driver cursor-theme validate <source.lottie> [--development]
  qwen-cua-driver cursor-theme build <source.lottie> --output <theme.cua-theme> [--development]
  qwen-cua-driver cursor-theme inspect <theme.cua-theme> [--json]
  qwen-cua-driver cursor-theme preview <theme.cua-theme> --output <directory>
  qwen-cua-driver cursor-theme install <theme.cua-theme>
  qwen-cua-driver cursor-theme list [--json]
  qwen-cua-driver cursor-theme uninstall <theme-id>"
}

// 【補足】エラーは `{error:#}` で原因の連鎖（context で付けた説明を含む）まで 1 行で表示し、終了コード 1 で終わる。
fn main() {
    if let Err(error) = run() {
        eprintln!("qwen-cua-driver cursor-theme: {error:#}");
        std::process::exit(1);
    }
}

// 【補足】サブコマンドの振り分け。
// - validate / build: ソースをコンパイル（build はファイルに書き出す）。--development なら profile の完全一致検査を緩める。
// - inspect: コンパイル済みテーマのメタ情報を表示。preview: 操作ごとの PNG を出力。
// - install / list / uninstall: ユーザー環境へのテーマの導入管理（実装は cursor-overlay）。
// `bail!` はエラーを作って即 return するマクロ（Java の throw new ... に相当）。
fn run() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    let Some(command) = args.first().map(String::as_str) else {
        bail!(usage());
    };
    match command {
        "validate" => {
            let source = required_path(&args, 1, "source .lottie")?;
            let full = !args.iter().any(|value| value == "--development");
            let theme = compile_source(&source, full)?;
            println!(
                "valid: {} {} ({} actions, profile {})",
                theme.id,
                theme.version,
                theme.actions.len(),
                theme.profile
            );
        }
        "build" => {
            let source = required_path(&args, 1, "source .lottie")?;
            let output = flag_path(&args, "--output")?;
            let full = !args.iter().any(|value| value == "--development");
            let theme = compile_source(&source, full)?;
            let bytes = encode_theme(&theme)?;
            fs::write(&output, bytes).with_context(|| format!("write {}", output.display()))?;
            println!(
                "built {} {} → {}",
                theme.id,
                theme.version,
                output.display()
            );
        }
        "inspect" => {
            let artifact = required_path(&args, 1, "compiled theme")?;
            let theme = inspect_artifact(&artifact)?;
            if args.iter().any(|value| value == "--json") {
                println!("{}", serde_json::to_string_pretty(&theme)?);
            } else {
                println!("id: {}", theme.id);
                println!("name: {}", theme.name);
                println!("version: {}", theme.version);
                println!("author: {}", theme.author);
                println!("license: {}", theme.license);
                println!("profile: {}", theme.profile);
                println!("content hash: {}", theme.content_hash());
                println!("actions: {}", theme.actions.len());
            }
        }
        "preview" => {
            let artifact = required_path(&args, 1, "compiled theme")?;
            let output = flag_path(&args, "--output")?;
            preview(&inspect_artifact(&artifact)?, &output)?;
            println!("preview written to {}", output.display());
        }
        "install" => {
            let artifact = required_path(&args, 1, "compiled theme")?;
            let bytes =
                fs::read(&artifact).with_context(|| format!("read {}", artifact.display()))?;
            let target = install_artifact(&bytes)?;
            println!("installed {}", target.display());
        }
        "list" => {
            let themes = list_installed_themes()?;
            if args.iter().any(|value| value == "--json") {
                println!("{}", serde_json::to_string_pretty(&themes)?);
            } else {
                for theme in themes {
                    println!("{theme}");
                }
            }
        }
        "uninstall" => {
            let id = args.get(1).ok_or_else(|| anyhow!("missing theme id"))?;
            if uninstall_theme(id)? {
                println!("uninstalled {id}");
            } else {
                println!("theme {id} was not installed");
            }
        }
        "--help" | "-h" | "help" => println!("{}", usage()),
        other => bail!("unknown cursor-theme command `{other}`\n\n{}", usage()),
    }
    Ok(())
}

// 【補足】位置引数のパスを取り出す。'-' で始まる値はフラグなのでパスとして受け付けない。
fn required_path(args: &[String], index: usize, label: &str) -> Result<PathBuf> {
    args.get(index)
        .filter(|value| !value.starts_with('-'))
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("missing {label}"))
}

// 【補足】`--output <path>` のようなフラグの直後の値を取り出す。
fn flag_path(args: &[String], flag: &str) -> Result<PathBuf> {
    let index = args
        .iter()
        .position(|value| value == flag)
        .ok_or_else(|| anyhow!("missing required {flag}"))?;
    args.get(index + 1)
        .filter(|value| !value.starts_with('-'))
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("missing value for {flag}"))
}

// 【補足】dotLottie（ZIP）を安全に読み込む。信頼できない入力への防御として次を検査する:
// 1. ZIP 全体のサイズとエントリ数の上限
// 2. パストラバーサル（"../" や絶対パス）と、通常でないパス要素の拒否
// 3. シンボリックリンク等、通常ファイル以外の拒否（unix_mode の上位ビット 0o170000 がファイル種別）
// 4. 許可リストにあるファイル名だけ受け付ける（manifest.json, cua/theme.json, a/*.json）
// 5. 重複エントリの拒否
// 6. 展開後サイズを 1 エントリ・合計の両方で制限。ZIP ヘッダーの申告サイズは偽装できるので、
//    実際の読み込みも take(上限+1) で打ち切り、読めた量で再確認する
// 戻り値の元バイト列は、コンパイル結果のハッシュ（source_hash）計算に使う。
fn read_source_archive(path: &Path) -> Result<SourceArchive> {
    let bytes = fs::read(path).with_context(|| format!("read {}", path.display()))?;
    if bytes.len() > MAX_ARCHIVE_BYTES {
        bail!("source archive exceeds the {MAX_ARCHIVE_BYTES}-byte limit");
    }
    let mut archive = ZipArchive::new(Cursor::new(&bytes)).context("open dotLottie archive")?;
    if archive.len() > MAX_ENTRIES {
        bail!("source archive exceeds the {MAX_ENTRIES}-entry limit");
    }
    let mut entries = BTreeMap::new();
    let mut total = 0usize;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).context("read archive entry")?;
        if entry.is_dir() {
            continue;
        }
        let Some(path) = entry.enclosed_name() else {
            bail!("archive entry contains an absolute or parent path");
        };
        if path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        {
            bail!("archive entry contains a non-normal path segment");
        }
        if let Some(mode) = entry.unix_mode() {
            let file_type = mode & 0o170000;
            if file_type != 0 && file_type != 0o100000 {
                bail!("archive contains a symlink or non-regular entry");
            }
        }
        let name = path.to_string_lossy().replace('\\', "/");
        let allowed = name == "manifest.json"
            || name == "cua/theme.json"
            || (name.starts_with("a/") && name.ends_with(".json"));
        if !allowed {
            bail!("unsupported archive entry `{name}`");
        }
        if entries.contains_key(&name) {
            bail!("duplicate archive entry `{name}`");
        }
        let declared = usize::try_from(entry.size()).unwrap_or(usize::MAX);
        if declared > MAX_ENTRY_BYTES {
            bail!("archive entry `{name}` exceeds the per-entry limit");
        }
        let mut data = Vec::with_capacity(declared.min(64 * 1024));
        entry
            .by_ref()
            .take((MAX_ENTRY_BYTES + 1) as u64)
            .read_to_end(&mut data)
            .with_context(|| format!("read archive entry `{name}`"))?;
        if data.len() > MAX_ENTRY_BYTES {
            bail!("archive entry `{name}` exceeds the per-entry limit");
        }
        total = total.saturating_add(data.len());
        if total > MAX_TOTAL_BYTES {
            bail!("archive exceeds the decompressed-size limit");
        }
        entries.insert(name, data);
    }
    Ok((bytes, entries))
}

// 【補足】UTF-8 検査付きの JSON 読み込み。`for<'de> Deserialize<'de>` は「任意のライフタイムの入力から
// デシリアライズできる型」というジェネリクス制約（借用せず所有データを作る型、の意）。
fn parse_json<T: for<'de> Deserialize<'de>>(bytes: &[u8], name: &str) -> Result<T> {
    let text = std::str::from_utf8(bytes).with_context(|| format!("{name} is not UTF-8"))?;
    serde_json::from_str(text).with_context(|| format!("parse {name}"))
}

// 【補足】ソースからテーマをコンパイルする本体。full=true（--development なし）なら公開用の完全検証。
// 1. ZIP を読み、cua/theme.json を一度汎用 JSON（Value）として読んで旧 v1 スキーマを検出し、移行方法付きで拒否する
//    （型付きで直接読むと deny_unknown_fields の分かりにくいエラーになるため、先に判定している【推測】）。
// 2. スキーマ v2・意味バージョン 2・キャンバス 128x128@30fps・（full なら）profile 一致・variants 未使用を検査。
// 3. 標準 manifest.json のアニメーション ID と照合し、参照される各アニメーション a/{id}.json をコンパイル。
// 4. 操作名が CursorAction の既知の値か検査し、静止フレームを設定して actions に登録。
// 5. 元 ZIP の SHA-256 を source_hash として記録し、validate_compiled_theme で最終検証する。
fn compile_source(path: &Path, full: bool) -> Result<CompiledTheme> {
    let (source, entries) = read_source_archive(path)?;
    let manifest_bytes = entries
        .get("cua/theme.json")
        .ok_or_else(|| anyhow!("archive is missing cua/theme.json"))?;
    let manifest_value: Value = parse_json(manifest_bytes, "cua/theme.json")?;
    let source_schema = manifest_value
        .get("schema")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if source_schema == "cua.cursor-theme/1" {
        bail!(
            "cursor-theme source targets the retired v1 contract; remove `modifiers` and rebuild as cua.cursor-theme/2"
        );
    }
    let manifest: ThemeManifest =
        serde_json::from_value(manifest_value).context("parse cua/theme.json")?;
    if manifest.schema != "cua.cursor-theme/2" {
        bail!("unsupported source schema `{}`", manifest.schema);
    }
    if manifest.compatibility.semantics != 2 {
        bail!(
            "unsupported cursor semantic version {}",
            manifest.compatibility.semantics
        );
    }
    if manifest.canvas.width != CANVAS
        || manifest.canvas.height != CANVAS
        || (manifest.canvas.fps - FPS).abs() > f32::EPSILON
    {
        bail!("Cua cursor profile v2 requires a 128×128 canvas at 30 fps");
    }
    if full && manifest.compatibility.profile != THEME_PROFILE {
        bail!("full validation requires profile `{THEME_PROFILE}`");
    }
    if !manifest.variants.is_empty() {
        bail!(
            "cursor-theme variants are not supported by profile v2; publish each visual variant as a separate theme id"
        );
    }

    // Parse the standard manifest too: it must exist and be valid JSON. The
    // Cua manifest remains authoritative for semantic mapping.
    // 標準のマニフェストも解析し、存在して有効な JSON であることを
    // 確認する。操作の意味の対応付けには引き続き Cua マニフェストを使う。
    let standard = entries
        .get("manifest.json")
        .ok_or_else(|| anyhow!("archive is missing manifest.json"))?;
    let standard: DotLottieManifest = parse_json(standard, "manifest.json")?;

    let referenced: BTreeSet<&str> = manifest
        .actions
        .values()
        .map(|item| item.animation.as_str())
        .collect();
    let standard_ids: BTreeSet<&str> = standard
        .animations
        .iter()
        .map(|animation| animation.id.as_str())
        .collect();
    if standard_ids.len() != standard.animations.len() {
        bail!("manifest.json contains duplicate animation ids");
    }
    for id in &referenced {
        if !standard_ids.contains(id) {
            bail!("Cua semantic manifest references `{id}`, which is absent from manifest.json");
        }
    }
    let mut compiled = BTreeMap::new();
    for id in referenced {
        let name = format!("a/{id}.json");
        let source = entries
            .get(&name)
            .ok_or_else(|| anyhow!("semantic manifest references missing animation `{id}`"))?;
        compiled.insert(id.to_owned(), compile_animation(source, id)?);
    }

    let mut actions = BTreeMap::new();
    for (name, reference) in manifest.actions {
        if !CursorAction::ALL
            .iter()
            .any(|action| action.as_str() == name)
        {
            bail!("unknown action `{name}`");
        }
        actions.insert(
            name,
            with_still_frame(
                compiled
                    .get(&reference.animation)
                    .cloned()
                    .ok_or_else(|| anyhow!("missing compiled action"))?,
                reference.still_frame,
            )?,
        );
    }
    let mut hasher = Sha256::new();
    hasher.update(&source);
    let source_hash: [u8; 32] = hasher.finalize().into();
    let theme = CompiledTheme {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        author: manifest.author,
        license: manifest.license,
        profile: manifest.compatibility.profile,
        source_hash,
        hotspot: [manifest.hotspot.x, manifest.hotspot.y],
        actions,
    };
    validate_compiled_theme(&theme, full)?;
    Ok(theme)
}

// 【補足】静止フレーム番号がフレーム数の範囲内か確認して設定する。
fn with_still_frame(
    mut animation: CompiledAnimation,
    still_frame: u16,
) -> Result<CompiledAnimation> {
    if usize::from(still_frame) >= animation.frames.len() {
        bail!("still_frame {still_frame} is outside the animation");
    }
    animation.still_frame = still_frame;
    Ok(animation)
}

// 【補足】以下は Lottie JSON の値を読み出す小さな補助関数群。
// Lottie のプロパティは {"a": 0 or 1, "k": 値} の形で、a=1 ならアニメーション（k はキーフレーム配列）、
// a=0 なら固定値。NaN や無限大は描画を壊すので有限値だけを受け付ける。
fn number(value: &Value, label: &str) -> Result<f32> {
    value
        .as_f64()
        .map(|value| value as f32)
        .filter(|value| value.is_finite())
        .ok_or_else(|| anyhow!("{label} must be a finite number"))
}

// 【補足】数値または数値配列を Vec<f32> にそろえる（スカラーは要素 1 個の配列にする）。
fn numeric_array(value: &Value, label: &str) -> Result<Vec<f32>> {
    if let Some(values) = value.as_array() {
        return values
            .iter()
            .map(|value| number(value, label))
            .collect::<Result<Vec<_>>>();
    }
    Ok(vec![number(value, label)?])
}

fn property_key<'a>(property: &'a Value, label: &str) -> Result<&'a Value> {
    property
        .get("k")
        .ok_or_else(|| anyhow!("{label} is missing its value"))
}

// 【補足】キーフレームのイージング用ベジェ制御点（"o"=出側, "i"=入側）の x / y 成分を読む。
// 値は数値または配列の場合があり、読めなければ fallback（線形補間相当の値）を使う。
fn handle_component(keyframe: &Value, side: &str, axis: &str, fallback: f32) -> f32 {
    keyframe
        .get(side)
        .and_then(|value| value.get(axis))
        .and_then(|value| {
            value
                .as_f64()
                .or_else(|| value.as_array()?.first()?.as_f64())
        })
        .map(|value| value as f32)
        .filter(|value| value.is_finite())
        .unwrap_or(fallback)
}

// 【補足】始点 0・終点 1 の 3 次ベジェ曲線の 1 軸座標（CSS の cubic-bezier と同じ形）。
fn cubic_coordinate(t: f32, first: f32, second: f32) -> f32 {
    let one_minus = 1.0 - t;
    3.0 * one_minus * one_minus * t * first + 3.0 * one_minus * t * t * second + t * t * t
}

// 【補足】線形の進捗（0〜1）をイージング後の進捗に変換する。
// - "h": 1 はホールド（次のキーフレームまで値を変えない）なので常に 0。
// - それ以外は、ベジェ曲線の x が progress になるパラメーター t を二分探索（14 回 ≒ 1/16384 の精度）で求め、
//   その t における y を返す。CSS アニメーションの cubic-bezier と同じ考え方。
fn eased_progress(progress: f32, current: &Value, next: &Value) -> f32 {
    if current.get("h").and_then(Value::as_i64) == Some(1) {
        return 0.0;
    }
    let x1 = handle_component(current, "o", "x", 0.0).clamp(0.0, 1.0);
    let y1 = handle_component(current, "o", "y", 0.0);
    let x2 = handle_component(next, "i", "x", 1.0).clamp(0.0, 1.0);
    let y2 = handle_component(next, "i", "y", 1.0);
    let target = progress.clamp(0.0, 1.0);
    let mut low = 0.0;
    let mut high = 1.0;
    for _ in 0..14 {
        let middle = (low + high) * 0.5;
        if cubic_coordinate(middle, x1, x2) < target {
            low = middle;
        } else {
            high = middle;
        }
    }
    cubic_coordinate((low + high) * 0.5, y1, y2).clamp(0.0, 1.0)
}

// 【補足】あるフレーム時刻でのプロパティ値を求める（キーフレーム補間）。
// 1. 固定値（a != 1）ならそのまま返す。
// 2. 最初のキーフレームより前なら最初の値。
// 3. 隣り合う 2 キーフレーム（windows(2)）の区間に入ったら、開始値 "s" と終了値（"e" か次の "s"）を
//    イージング済みの進捗で線形補間する。次元数（例: [x, y]）が一致しなければエラー。
// 4. 最後のキーフレームより後なら最後の値。
fn property_value(property: &Value, frame: f32, label: &str) -> Result<Vec<f32>> {
    let animated = property.get("a").and_then(Value::as_i64).unwrap_or(0) == 1;
    let key = property_key(property, label)?;
    if !animated {
        return numeric_array(key, label);
    }
    let keyframes = key
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or_else(|| anyhow!("{label} has no keyframes"))?;
    let first = &keyframes[0];
    let first_time = first
        .get("t")
        .map(|value| number(value, label))
        .transpose()?
        .unwrap_or(0.0);
    if frame <= first_time {
        return numeric_array(
            first
                .get("s")
                .ok_or_else(|| anyhow!("{label} keyframe has no start value"))?,
            label,
        );
    }
    for pair in keyframes.windows(2) {
        let current = &pair[0];
        let next = &pair[1];
        let start_time = current
            .get("t")
            .map(|value| number(value, label))
            .transpose()?
            .unwrap_or(0.0);
        let end_time = next
            .get("t")
            .map(|value| number(value, label))
            .transpose()?
            .unwrap_or(start_time);
        if frame < end_time {
            let start = numeric_array(
                current
                    .get("s")
                    .ok_or_else(|| anyhow!("{label} keyframe has no start value"))?,
                label,
            )?;
            let end = if let Some(value) = current.get("e") {
                numeric_array(value, label)?
            } else {
                numeric_array(
                    next.get("s")
                        .ok_or_else(|| anyhow!("{label} keyframe has no end value"))?,
                    label,
                )?
            };
            if start.len() != end.len() {
                bail!("{label} changes dimensionality between keyframes");
            }
            let linear = if end_time > start_time {
                (frame - start_time) / (end_time - start_time)
            } else {
                0.0
            };
            let progress = eased_progress(linear, current, next);
            return Ok(start
                .iter()
                .zip(end.iter())
                .map(|(start, end)| start + (end - start) * progress)
                .collect());
        }
    }
    numeric_array(
        keyframes
            .last()
            .and_then(|value| value.get("s"))
            .ok_or_else(|| anyhow!("{label} final keyframe has no value"))?,
        label,
    )
}

fn property_scalar(property: &Value, frame: f32, label: &str) -> Result<f32> {
    property_value(property, frame, label)?
        .first()
        .copied()
        .ok_or_else(|| anyhow!("{label} is empty"))
}

fn property_pair(property: &Value, frame: f32, label: &str) -> Result<[f32; 2]> {
    let values = property_value(property, frame, label)?;
    if values.len() < 2 {
        bail!("{label} must contain two numbers");
    }
    Ok([values[0], values[1]])
}

// 【補足】変形プロパティ（2 要素）を読み、存在しなければ既定値を返す。
fn transform_property(
    transform: &Value,
    key: &str,
    frame: f32,
    default: [f32; 2],
    label: &str,
) -> Result<[f32; 2]> {
    transform
        .get(key)
        .map(|property| property_pair(property, frame, label))
        .unwrap_or(Ok(default))
}

// 【補足】Lottie の変形 "ks" を評価する。a=アンカー、p=位置、s=拡大率（%）、r=回転（度）、o=不透明度（%）。
// 拡大率と不透明度は % から 0〜1 の比率に変換し、(変形, 不透明度) の組で返す。
fn compile_transform(
    transform: &Value,
    frame: f32,
    label: &str,
) -> Result<(CompiledTransform, f32)> {
    let anchor = transform_property(transform, "a", frame, [0.0, 0.0], label)?;
    let position = transform_property(transform, "p", frame, [0.0, 0.0], label)?;
    let scale = transform_property(transform, "s", frame, [100.0, 100.0], label)?;
    let rotation = transform
        .get("r")
        .map(|property| property_scalar(property, frame, label))
        .transpose()?
        .unwrap_or(0.0);
    let opacity = transform
        .get("o")
        .map(|property| property_scalar(property, frame, label))
        .transpose()?
        .unwrap_or(100.0);
    Ok((
        CompiledTransform {
            anchor,
            position,
            scale: [scale[0] / 100.0, scale[1] / 100.0],
            rotation_degrees: rotation,
        },
        (opacity / 100.0).clamp(0.0, 1.0),
    ))
}

// 【補足】0〜1 の RGB(A) を 0〜255 の [R, G, B, A] に変換する。アルファ省略時は 1（不透明）。
fn color(property: &Value, frame: f32, label: &str) -> Result<[u8; 4]> {
    let values = property_value(property, frame, label)?;
    if values.len() < 3 {
        bail!("{label} must contain at least three channels");
    }
    let channel = |index: usize, fallback: f32| {
        (values
            .get(index)
            .copied()
            .unwrap_or(fallback)
            .clamp(0.0, 1.0)
            * 255.0)
            .round() as u8
    };
    Ok([
        channel(0, 0.0),
        channel(1, 0.0),
        channel(2, 0.0),
        channel(3, 1.0),
    ])
}

// 【補足】形状の位置・サイズはアニメーション不可（仕様を小さく保つための制限）。固定値だけを受け付ける。
fn static_pair(property: &Value, label: &str) -> Result<[f32; 2]> {
    if property.get("a").and_then(Value::as_i64).unwrap_or(0) != 0 {
        bail!("{label} geometry animation is not supported by the bounded vector profile");
    }
    property_pair(property, 0.0, label)
}

// 【補足】形状を変換する。対応するのは 3 種類だけ:
// - "sh": パス（頂点 v、入側接線 i、出側接線 o、閉じるか c）
// - "el": 楕円（中心 p、サイズ s）
// - "rc": 角丸矩形（中心 p、サイズ s、角丸 r）
// それ以外の Lottie 形状は「有界ベクタープロファイル」外として拒否する。
fn compile_geometry(shape: &Value, label: &str) -> Result<CompiledGeometry> {
    match shape.get("ty").and_then(Value::as_str) {
        Some("sh") => {
            let property = shape
                .get("ks")
                .ok_or_else(|| anyhow!("{label} path is missing geometry"))?;
            if property.get("a").and_then(Value::as_i64).unwrap_or(0) != 0 {
                bail!("{label} path animation is not supported by the bounded vector profile");
            }
            let path = property_key(property, label)?;
            let points = |key: &str| -> Result<Vec<[f32; 2]>> {
                path.get(key)
                    .and_then(Value::as_array)
                    .ok_or_else(|| anyhow!("{label} path is missing `{key}`"))?
                    .iter()
                    .map(|value| {
                        let values = numeric_array(value, label)?;
                        if values.len() < 2 {
                            bail!("{label} path coordinate must contain two numbers");
                        }
                        Ok([values[0], values[1]])
                    })
                    .collect()
            };
            Ok(CompiledGeometry::Path {
                vertices: points("v")?,
                in_tangents: points("i")?,
                out_tangents: points("o")?,
                closed: path.get("c").and_then(Value::as_bool).unwrap_or(false),
            })
        }
        Some("el") => Ok(CompiledGeometry::Ellipse {
            center: static_pair(
                shape
                    .get("p")
                    .ok_or_else(|| anyhow!("{label} ellipse has no position"))?,
                label,
            )?,
            size: static_pair(
                shape
                    .get("s")
                    .ok_or_else(|| anyhow!("{label} ellipse has no size"))?,
                label,
            )?,
        }),
        Some("rc") => Ok(CompiledGeometry::Rectangle {
            center: static_pair(
                shape
                    .get("p")
                    .ok_or_else(|| anyhow!("{label} rectangle has no position"))?,
                label,
            )?,
            size: static_pair(
                shape
                    .get("s")
                    .ok_or_else(|| anyhow!("{label} rectangle has no size"))?,
                label,
            )?,
            roundness: shape
                .get("r")
                .map(|property| property_scalar(property, 0.0, label))
                .transpose()?
                .unwrap_or(0.0),
        }),
        Some(other) => bail!("{label} uses unsupported Lottie shape `{other}`"),
        None => bail!("{label} shape has no type"),
    }
}

// 【補足】レイヤー内で見つかった塗り（Fill）または線（Stroke）の一時表現。Rust の enum は各バリアントが
// データを持てる（Java の sealed interface + record に近い）。
enum CompiledStyle {
    Fill {
        color: [u8; 4],
        opacity: f32,
    },
    Stroke {
        stroke: CompiledStroke,
        opacity: f32,
    },
}

// 【補足】1 レイヤーの 1 フレーム分を描画命令に変換する。
// 1. シェイプレイヤー（ty=4）以外、3D（ddd）、親子関係（parent）、トラックマット（tt）、マスク、エフェクト（ef）は拒否。
// 2. フレームがレイヤーの表示期間 [ip, op) の外なら何も描かない。
// 3. レイヤーの変形と不透明度を評価する。
// 4. shapes を走査し、形状（sh/el/rc）と塗り・線（fl/st）を集める。形状ごとの変形（tr）は恒等変換のみ許可。
// 5. 塗り・線の 1 スタイルにつき 1 命令を作り、レイヤー内の全形状をその命令で描く。不透明度はレイヤー×スタイルの積。
fn compile_layer(layer: &Value, frame: f32, id: &str) -> Result<Vec<CompiledDrawCommand>> {
    let label = format!("animation `{id}`");
    if layer.get("ty").and_then(Value::as_i64) != Some(4)
        || layer.get("ddd").and_then(Value::as_i64).unwrap_or(0) != 0
        || layer.get("parent").is_some()
        || layer.get("tt").is_some()
        || layer.get("masksProperties").is_some()
        || layer.get("ef").is_some()
    {
        bail!("{label} uses a layer outside the bounded vector profile");
    }
    let in_point = layer
        .get("ip")
        .map(|value| number(value, &label))
        .transpose()?
        .unwrap_or(0.0);
    let out_point = layer
        .get("op")
        .map(|value| number(value, &label))
        .transpose()?
        .unwrap_or(0.0);
    if frame < in_point || frame >= out_point {
        return Ok(Vec::new());
    }
    let (layer_transform, layer_opacity) = compile_transform(
        layer
            .get("ks")
            .ok_or_else(|| anyhow!("{label} layer has no transform"))?,
        frame,
        &label,
    )?;
    let shapes = layer
        .get("shapes")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("{label} shape layer has no shapes"))?;
    let mut geometries = Vec::new();
    let mut styles = Vec::new();
    for shape in shapes {
        match shape.get("ty").and_then(Value::as_str) {
            Some("sh" | "el" | "rc") => geometries.push(compile_geometry(shape, &label)?),
            Some("fl") => {
                let fill_color = color(
                    shape
                        .get("c")
                        .ok_or_else(|| anyhow!("{label} fill has no color"))?,
                    frame,
                    &label,
                )?;
                let opacity = shape
                    .get("o")
                    .map(|property| property_scalar(property, frame, &label))
                    .transpose()?
                    .unwrap_or(100.0)
                    / 100.0;
                styles.push(CompiledStyle::Fill {
                    color: fill_color,
                    opacity,
                });
            }
            Some("st") => {
                let stroke_color = color(
                    shape
                        .get("c")
                        .ok_or_else(|| anyhow!("{label} stroke has no color"))?,
                    frame,
                    &label,
                )?;
                let opacity = shape
                    .get("o")
                    .map(|property| property_scalar(property, frame, &label))
                    .transpose()?
                    .unwrap_or(100.0)
                    / 100.0;
                let width = property_scalar(
                    shape
                        .get("w")
                        .ok_or_else(|| anyhow!("{label} stroke has no width"))?,
                    frame,
                    &label,
                )?;
                styles.push(CompiledStyle::Stroke {
                    stroke: CompiledStroke {
                        color: stroke_color,
                        width,
                        line_cap: shape.get("lc").and_then(Value::as_u64).unwrap_or(2) as u8,
                        line_join: shape.get("lj").and_then(Value::as_u64).unwrap_or(2) as u8,
                    },
                    opacity,
                });
            }
            Some("tr") => {
                let (shape_transform, shape_opacity) = compile_transform(shape, frame, &label)?;
                if shape_transform != CompiledTransform::default()
                    || (shape_opacity - 1.0).abs() > f32::EPSILON
                {
                    bail!("{label} uses a non-identity shape transform; move it to the layer transform");
                }
            }
            Some(other) => bail!("{label} uses unsupported Lottie shape `{other}`"),
            None => bail!("{label} shape has no type"),
        }
    }
    if geometries.is_empty() || styles.is_empty() {
        bail!("{label} shape layer must contain geometry and paint");
    }
    Ok(styles
        .into_iter()
        .map(|style| match style {
            CompiledStyle::Fill { color, opacity } => CompiledDrawCommand {
                geometries: geometries.clone(),
                transform: layer_transform,
                opacity: (layer_opacity * opacity).clamp(0.0, 1.0),
                fill: Some(color),
                stroke: None,
            },
            CompiledStyle::Stroke { stroke, opacity } => CompiledDrawCommand {
                geometries: geometries.clone(),
                transform: layer_transform,
                opacity: (layer_opacity * opacity).clamp(0.0, 1.0),
                fill: None,
                stroke: Some(stroke),
            },
        })
        .collect())
}

// 【補足】1 つの Lottie アニメーション JSON をコンパイルする。
// 128x128@30fps、外部アセットなし、フレーム数 1〜MAX_FRAMES を検査したうえで、
// 各フレームについて全レイヤーを評価して描画命令列にする。Lottie の layers は先頭が最前面なので、
// rev() で逆順（奥から手前）に並べ、描画順と一致させる。
// 実行時に Lottie を解釈せず、事前に全フレームを単純な描画命令へ展開しておくのが設計の要点（実行時を軽く安全にするため【推測】）。
fn compile_animation(bytes: &[u8], id: &str) -> Result<CompiledAnimation> {
    let text =
        std::str::from_utf8(bytes).with_context(|| format!("animation `{id}` is not UTF-8"))?;
    let animation: Value =
        serde_json::from_str(text).with_context(|| format!("parse animation `{id}`"))?;
    let width = animation.get("w").and_then(Value::as_u64).unwrap_or(0) as u32;
    let height = animation.get("h").and_then(Value::as_u64).unwrap_or(0) as u32;
    let frame_rate = animation
        .get("fr")
        .map(|value| number(value, id))
        .transpose()?
        .unwrap_or(0.0);
    if width != CANVAS || height != CANVAS || (frame_rate - FPS).abs() > f32::EPSILON {
        bail!("animation `{id}` must be 128×128 at 30 fps");
    }
    if animation
        .get("assets")
        .and_then(Value::as_array)
        .is_some_and(|assets| !assets.is_empty())
    {
        bail!("animation `{id}` cannot contain external or nested assets");
    }
    let in_point = animation
        .get("ip")
        .map(|value| number(value, id))
        .transpose()?
        .unwrap_or(0.0);
    let out_point = animation
        .get("op")
        .map(|value| number(value, id))
        .transpose()?
        .unwrap_or(0.0);
    let count = (out_point - in_point).ceil() as usize;
    if count == 0 || count > MAX_FRAMES {
        bail!("animation `{id}` must contain 1..={MAX_FRAMES} frames");
    }
    let layers = animation
        .get("layers")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("animation `{id}` has no layers"))?;
    let mut frames = Vec::with_capacity(count);
    for index in 0..count {
        let frame_number = in_point + index as f32;
        let mut commands = Vec::new();
        for layer in layers.iter().rev() {
            commands.extend(compile_layer(layer, frame_number, id)?);
        }
        frames.push(CompiledFrame { commands });
    }
    Ok(CompiledAnimation {
        still_frame: 0,
        frames,
    })
}

// 【補足】テーマの各操作を、動きを抑えた状態（ReducedMotion::On = 静止フレーム）で 128x128 の
// 画像に描き、`<操作名>.png` として出力ディレクトリに保存する。描画は実行時と同じ
// cursor_overlay::paint_compiled_theme を使うので、実際の見た目を確認できる（キャンバス中心を基準点、
// 進行方向 heading = π/4、backing_scale = 128/48、不透明度 1.0 で描く）。
fn preview(theme: &CompiledTheme, output: &Path) -> Result<()> {
    fs::create_dir_all(output).with_context(|| format!("create {}", output.display()))?;
    for name in theme.actions.keys() {
        let mut visual = CursorVisualState {
            reduced_motion: ReducedMotion::On,
            ..CursorVisualState::default()
        };
        if let Some(action) = CursorAction::ALL
            .into_iter()
            .find(|action| action.as_str() == name)
        {
            visual.requested_action = action;
            visual.resolved_action = action;
        } else {
            bail!("unknown compiled action `{name}`");
        }
        let mut pixmap = tiny_skia::Pixmap::new(CANVAS, CANVAS)
            .ok_or_else(|| anyhow!("create preview pixmap"))?;
        cursor_overlay::paint_compiled_theme(
            &mut pixmap,
            theme,
            &visual,
            CANVAS as f32 * 0.5,
            CANVAS as f32 * 0.5,
            std::f32::consts::FRAC_PI_4,
            CANVAS as f32 / 48.0,
            1.0,
        );
        // tiny-skia stores premultiplied pixels; PNG expects straight RGBA.
        // tiny-skia はアルファ乗算済みピクセルを保持するが、PNG はアルファ乗算していない RGBA を必要とする。
        let pixels = unpremultiply_rgba(pixmap.data().to_vec());
        let path = output.join(format!("{name}.png"));
        image::save_buffer_with_format(
            &path,
            &pixels,
            CANVAS,
            CANVAS,
            image::ColorType::Rgba8,
            image::ImageFormat::Png,
        )
        .with_context(|| format!("write {}", path.display()))?;
    }
    Ok(())
}

// 【補足】アルファ乗算済み（premultiplied）RGBA を通常の RGBA に戻す。各色を 255/alpha 倍し、
// `+ alpha / 2` で四捨五入する。alpha=0 は色情報がないので 0 にする。u16 で計算して桁あふれを防ぐ。
fn unpremultiply_rgba(mut pixels: Vec<u8>) -> Vec<u8> {
    for pixel in pixels.chunks_exact_mut(4) {
        let alpha = u16::from(pixel[3]);
        if alpha == 0 {
            pixel[0] = 0;
            pixel[1] = 0;
            pixel[2] = 0;
            continue;
        }
        pixel[0] = ((u16::from(pixel[0]) * 255 + alpha / 2) / alpha).min(255) as u8;
        pixel[1] = ((u16::from(pixel[1]) * 255 + alpha / 2) / alpha).min(255) as u8;
        pixel[2] = ((u16::from(pixel[2]) * 255 + alpha / 2) / alpha).min(255) as u8;
    }
    pixels
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};

    // 【補足】半透明（alpha=128）の色がほぼ 2 倍に戻り、alpha=0 は全 0 になること。
    #[test]
    fn preview_unpremultiplication_is_bounded() {
        let straight = unpremultiply_rgba(vec![100, 50, 25, 128, 0, 0, 0, 0]);
        assert!(straight[0].abs_diff(199) <= 1);
        assert!(straight[1].abs_diff(100) <= 1);
        assert!(straight[2].abs_diff(50) <= 1);
        assert_eq!(&straight[4..], &[0, 0, 0, 0]);
    }

    // 【補足】ヘルプ文に全サブコマンドが載っていること（追加時の記載漏れ防止）。
    #[test]
    fn usage_lists_every_management_command() {
        for command in [
            "validate",
            "build",
            "inspect",
            "preview",
            "install",
            "list",
            "uninstall",
        ] {
            assert!(usage().contains(command));
        }
    }

    fn source_archive(standard_id: &str, variants: &str) -> tempfile::NamedTempFile {
        source_archive_with_schema(standard_id, variants, "cua.cursor-theme/2")
    }

    // 【補足】最小構成の .lottie（ZIP）を一時ファイルに作るテスト用ヘルパー。標準マニフェストの ID、
    // variants、スキーマ版を差し替えて異常系を作れる。v1 指定時は旧仕様の modifiers も付ける。
    fn source_archive_with_schema(
        standard_id: &str,
        variants: &str,
        schema: &str,
    ) -> tempfile::NamedTempFile {
        let file = tempfile::Builder::new()
            .suffix(".lottie")
            .tempfile()
            .unwrap();
        let mut archive = ZipWriter::new(file.reopen().unwrap());
        let options = SimpleFileOptions::default();
        let standard = format!(r#"{{"version":"2","animations":[{{"id":"{standard_id}"}}]}}"#);
        let legacy = schema == "cua.cursor-theme/1";
        let profile = if legacy {
            "cua-driver-full-v1"
        } else {
            "cua-driver-development-v2"
        };
        let semantics = if legacy { 1 } else { 2 };
        let modifiers = if legacy { r#","modifiers":{}"# } else { "" };
        let semantic = format!(
            r#"{{
                "schema":"{schema}",
                "id":"com.example.test",
                "name":"Test",
                "version":"1.0.0",
                "author":"Example Author",
                "license":"MIT",
                "compatibility":{{"profile":"{profile}","semantics":{semantics}}},
                "canvas":{{"width":128,"height":128,"fps":30}},
                "hotspot":{{"x":55,"y":30}},
                "actions":{{
                    "idle":{{"animation":"base","still_frame":0}},
                    "click":{{"animation":"base","still_frame":0}}
                }}{modifiers},
                "variants":{variants}
            }}"#
        );
        let animation = r#"{"v":"5.12.2","fr":30,"ip":0,"op":1,"w":128,"h":128,"nm":"base","ddd":0,"assets":[],"layers":[]}"#;
        for (name, contents) in [
            ("manifest.json", standard.as_str()),
            ("cua/theme.json", semantic.as_str()),
            ("a/base.json", animation),
        ] {
            archive.start_file(name, options).unwrap();
            archive.write_all(contents.as_bytes()).unwrap();
        }
        archive.finish().unwrap();
        file
    }

    // 【補足】任意の名前・中身のエントリを持つ ZIP を作る（不正パスや巨大エントリのテスト用）。
    fn archive_with_entries(entries: &[(&str, &[u8])]) -> tempfile::NamedTempFile {
        let file = tempfile::Builder::new()
            .suffix(".lottie")
            .tempfile()
            .unwrap();
        let mut archive = ZipWriter::new(file.reopen().unwrap());
        let options = SimpleFileOptions::default();
        for (name, contents) in entries {
            archive.start_file(*name, options).unwrap();
            archive.write_all(contents).unwrap();
        }
        archive.finish().unwrap();
        file
    }

    // 【補足】楕円 1 つと塗り 1 つを持つ 1 フレームのアニメーション JSON を作る。
    // extra_layer_fields で禁止フィールドを足したり、ellipse_animated=1 で禁止されたサイズアニメーションにできる。
    fn vector_animation(extra_layer_fields: &str, ellipse_animated: u8) -> String {
        format!(
            r#"{{
                "v":"5.12.2",
                "fr":30,
                "ip":0,
                "op":1,
                "w":128,
                "h":128,
                "nm":"base",
                "ddd":0,
                "assets":[],
                "layers":[{{
                    "ty":4,
                    "ddd":0,
                    "ip":0,
                    "op":1,
                    "ks":{{
                        "a":{{"a":0,"k":[0,0]}},
                        "p":{{"a":0,"k":[0,0]}},
                        "s":{{"a":0,"k":[100,100]}},
                        "r":{{"a":0,"k":0}},
                        "o":{{"a":0,"k":100}}
                    }},
                    "shapes":[
                        {{
                            "ty":"el",
                            "p":{{"a":0,"k":[64,64]}},
                            "s":{{"a":{ellipse_animated},"k":[20,20]}}
                        }},
                        {{
                            "ty":"fl",
                            "c":{{"a":0,"k":[0.3686,0.7529,0.9098,1]}},
                            "o":{{"a":0,"k":100}}
                        }}
                    ]
                    {extra_layer_fields}
                }}]
            }}"#
        )
    }

    // 【補足】正常系: 開発用プロファイルのテーマがコンパイル・エンコードできること。
    #[test]
    fn compiles_a_bounded_development_theme() {
        let source = source_archive("base", "{}");
        let theme = compile_source(source.path(), false).unwrap();
        assert_eq!(theme.id, "com.example.test");
        assert_eq!(theme.author, "Example Author");
        assert_eq!(theme.license, "MIT");
        assert_eq!(theme.actions.len(), 2);
        assert!(encode_theme(&theme).is_ok());
    }

    // 【補足】楕円＋塗りが 1 フレーム・1 描画命令・楕円形状に変換されること。
    #[test]
    fn compiles_supported_geometry_into_vector_commands() {
        let animation = vector_animation("", 0);
        let compiled = compile_animation(animation.as_bytes(), "base").unwrap();
        assert_eq!(compiled.frames.len(), 1);
        assert_eq!(compiled.frames[0].commands.len(), 1);
        assert!(matches!(
            compiled.frames[0].commands[0].geometries[0],
            CompiledGeometry::Ellipse { .. }
        ));
    }

    // 【補足】形状のアニメーションとマスク付きレイヤーは、プロファイル外として拒否されること。
    #[test]
    fn rejects_animated_geometry_and_masked_layers() {
        let animated = vector_animation("", 1);
        assert!(compile_animation(animated.as_bytes(), "base")
            .unwrap_err()
            .to_string()
            .contains("geometry animation is not supported"));

        let masked = vector_animation(r#","masksProperties":[] "#, 0);
        assert!(compile_animation(masked.as_bytes(), "base")
            .unwrap_err()
            .to_string()
            .contains("outside the bounded vector profile"));
    }

    // 【補足】cua/theme.json が参照する ID が標準 manifest.json に無ければ拒否されること（2 つのマニフェストの整合性）。
    #[test]
    fn rejects_semantic_references_missing_from_standard_manifest() {
        let source = source_archive("different", "{}");
        assert!(compile_source(source.path(), false)
            .unwrap_err()
            .to_string()
            .contains("absent from manifest.json"));
    }

    // 【補足】v2 では効果のない variants 指定を、黙って無視せず拒否すること。
    #[test]
    fn rejects_noop_variants_in_profile_v2() {
        let source = source_archive("base", r#"{"dark":"dark"}"#);
        assert!(compile_source(source.path(), false)
            .unwrap_err()
            .to_string()
            .contains("variants are not supported"));
    }

    // 【補足】旧 v1 ソースは、移行方法（modifiers 削除・v2 で再ビルド）を含むメッセージで拒否されること。
    #[test]
    fn rejects_v1_sources_with_rebuild_guidance() {
        let source = source_archive_with_schema("base", "{}", "cua.cursor-theme/1");
        let message = compile_source(source.path(), false)
            .unwrap_err()
            .to_string();
        assert!(message.contains("retired v1 contract"));
        assert!(message.contains("remove `modifiers`"));
        assert!(message.contains("cua.cursor-theme/2"));
    }

    // 【補足】"../" を含むエントリ（パストラバーサル攻撃）を拒否すること。
    #[test]
    fn rejects_parent_paths() {
        let traversal = archive_with_entries(&[("../theme.json", b"{}")]);
        assert!(read_source_archive(traversal.path())
            .unwrap_err()
            .to_string()
            .contains("absolute or parent path"));
    }

    // 【補足】許可リスト外のファイルと、1 エントリの上限を 1 バイト超えるファイルを拒否すること。
    #[test]
    fn rejects_unsupported_and_oversized_entries() {
        let unsupported = archive_with_entries(&[("images/pointer.png", b"not-an-image")]);
        assert!(read_source_archive(unsupported.path())
            .unwrap_err()
            .to_string()
            .contains("unsupported archive entry"));

        let oversized = vec![0_u8; MAX_ENTRY_BYTES + 1];
        let oversized = archive_with_entries(&[("a/huge.json", oversized.as_slice())]);
        assert!(read_source_archive(oversized.path())
            .unwrap_err()
            .to_string()
            .contains("per-entry limit"));
    }
}
