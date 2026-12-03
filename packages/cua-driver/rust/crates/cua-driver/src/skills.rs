//! `qwen-cua-driver skills {install|update|uninstall|status|path}` —
//! agent skill-pack management.
//!
//! The install scripts intentionally do NOT touch the user's
//! `~/.claude/skills/` (etc.) directories — too invasive for an
//! `irm | iex` / `curl | sh` one-liner that the user might be running
//! just to try the binary. This verb is the opt-in path: fetch the
//! versioned skill pack from a matching GitHub release and symlink it
//! into each detected agent's skills dir.
//!
//! ## Subcommands
//!
//! - `install` — fetch + place + symlink (idempotent: re-run is a no-op).
//! - `update` — same as `install --force`: re-fetch even if local copy
//!   already exists, refreshes content.
//! - `uninstall [--all]` — remove the agent symlinks. With `--all`, also
//!   delete the local copy under `<HomeDir>/skills/cua-driver/` (and the
//!   pre-rename `cua-driver-rs/` location if present).
//! - `status` — print local install state + per-agent link state.
//! - `path` — print `<HomeDir>/skills/cua-driver` (the local copy).
//!
//! Default install drops only the host platform's deep-dive .md
//! (WINDOWS.md / MACOS.md / LINUX.md — whichever matches). Pass
//! `--all-platforms` to keep all three (useful when assisting users
//! across OSes from one machine).
//!
//! ## Fetch source
//!
//! The default fetch URL is the versioned release asset matched to the
//! binary's own version: `cua-driver-rs-v<v>-skills.tar.gz` from the
//! matching stable or nightly Qwen GitHub release tag. This pins the skill
//! content to the binary release so an agent loading the doc knows
//! every example matches the daemon it'll talk to.
//!
//! `--from main` fetches the latest from the `main` branch via the
//! `Skills/cua-driver/` directory (one HTTP call per file — used
//! for bleeding-edge dev validation; not the default).
//!
//! ## Agent detection
//!
//! Same agent dirs as the upstream Swift Cua Driver installer detects:
//!
//! - Claude Code: `~/.claude/skills/`
//! - Codex:       `~/.agents/skills/`
//! - Prime Agent: `~/.prime/agent/skills/`
//! - OpenClaw:    `~/.openclaw/skills/`
//! - OpenCode: `~/.config/opencode/skills/` (macOS / Linux),
//!   `%APPDATA%\opencode\skills\` (Windows)
//! - Antigravity: `~/.gemini/skills/` — shared between Antigravity CLI
//!   (`agy`) and Antigravity IDE; same dir Google Gemini CLI used before the
//!   May-2026 transition, so existing installs migrate forward unchanged.
//! - Hermes: `~/.hermes/skills/` — NousResearch/hermes-agent. The user-level
//!   skill space Hermes resolves at agent load time (separate from the
//!   repo-bundled `hermes-agent/skills/` tree, which is read-only and
//!   version-controlled). Hermes' own `computer-use` skill teaches its wrapper
//!   vocabulary; the qwen-cua-driver pack provides the platform deep dives.
//!
//! Only acts on a given agent when its parent skills dir already
//! exists (i.e. the agent itself is installed). Never clobbers an
//! existing `<agent_skills>/cua-driver` link — preserves dev users'
//! hand-rolled symlinks.
//!
//! qwen-cua-driver の skills コマンドで、エージェント用スキルパックの
//! インストール、更新、削除、状態確認、配置先の表示を行う。
//!
//! バイナリを試すためだけにインストールスクリプトを実行する人もいるので、
//! インストーラーは ~/.claude/skills/ などユーザーのスキルディレクトリを変更しない。
//! このコマンドは、スキルが必要なときに明示的に実行する。
//! 対応する GitHub リリースからバージョン付きのパックを取得し、検出した
//! エージェントごとのスキルディレクトリにシンボリックリンクを作成する。
//!
//! ## サブコマンド
//!
//! - install はパックを取得して配置し、シンボリックリンクを作る。
//!   冪等なので、同じ状態で再実行しても何も変わらない。
//! - update は install --force と同じ。
//!   ローカルにコピーがあってもパックを取り直し、内容を更新する。
//! - uninstall は各エージェントのシンボリックリンクを削除する。
//!   --all を指定すると、ホームディレクトリの skills/cua-driver/ に
//!   あるローカルコピーと、存在すれば改名前の cua-driver-rs/ のコピーも削除する。
//! - status はローカルのインストール状態と各エージェントのリンク状態を表示する。
//! - path はホームディレクトリ配下のローカルコピー、skills/cua-driver のパスを表示する。
//!
//! 既定では、Windows、macOS、Linux の詳しい解説を収録した Markdown
//! ファイルのうち、使用中の OS に対応するものだけを配置する。
//! --all-platforms を指定すると3ファイルとも残す。
//! 1台のマシンから複数の OS のユーザーを支援する場合に使える。
//!
//! ## 取得元
//!
//! 既定では、バイナリ自身のバージョンに対応する、Qwen の安定版またはナイトリー版の GitHub
//! リリースタグから、スキルアーカイブ `cua-driver-rs-v<v>-skills.tar.gz` を取得する。
//! スキルの内容がバイナリのリリースに固定され、ドキュメントを
//! 読み込んだエージェントはどの例も接続先のデーモンと一致する前提で使える。
//!
//! --from main は main ブランチの Skills/cua-driver/ ディレクトリから最新版を取得する。
//! ファイルごとに1回の HTTP リクエストを行う。
//! 開発中の最新版を検証するための指定で、既定では使わない。
//!
//! ## エージェントの検出
//!
//! 上流の Swift 版 Cua Driver インストーラーと同じエージェントディレクトリを検出する。
//!
//! - OpenCode は macOS と Linux では ~/.config/opencode/skills/、
//!   Windows では APPDATA 配下の opencode のスキルディレクトリを使う。
//! - Antigravity CLI（agy）と Antigravity IDE は ~/.gemini/skills/ を共有する。
//!   2026年5月の移行前に Google Gemini CLI が使っていたディレクトリと
//!   同じなので、既存のインストールをそのまま引き継げる。
//! - Hermes（NousResearch/hermes-agent）は起動時に ~/.hermes/skills/ からユーザーのスキルを読み込む。
//!   リポジトリに同梱され、バージョン管理されている読み取り専用の hermes-agent/skills/ とは別の場所。
//!   Hermes 自身の computer-use スキルがラッパーの操作名を説明し、
//!   qwen-cua-driver のパックが各 OS の詳しい解説を提供する。
//!
//! エージェントの親スキルディレクトリがすでに存在する場合、
//! つまりそのエージェントがインストールされている場合にだけ処理する。
//! 開発者が自分で用意したリンクを保つため、エージェント側にある既存の cua-driver リンクを上書きしない。

// 【補足】このファイルの役割:
// - CUA（Computer Use Agent、画面操作エージェント）ドライバーの CLI サブコマンド
//   `qwen-cua-driver skills ...` の実装。エントリーポイントは公開関数 run() だけで、
//   main.rs の `cli::Command::Skills { subcommand, flags }` 分岐から呼ばれる。
// - 「スキルパック」とは、AI エージェント（Claude Code など）が読み込む Markdown 群
//   （SKILL.md、OS 別解説など）。エージェントはこれを読んで cua-driver の使い方を学ぶ。
// - 全体の流れ: ① GitHub リリースから tar.gz を取得 → ② `<HomeDir>/skills/cua-driver/` に展開
//   → ③ 各エージェントのスキルディレクトリにシンボリックリンク（Windows はジャンクション）を張る。
//   実体は 1 か所だけに置き、各エージェントからはリンクで参照するので、更新は 1 回で全エージェントに反映される。
// - 旧名 cua-driver-rs / 旧ホーム ~/.cua-driver-rs からの移行処理（sweep_legacy_skill_pack）も含む。
// - Rust の `Result<T>` は anyhow クレートの型で、Java のチェック例外の代わりに戻り値でエラーを返す。
//   `?` 演算子は「エラーなら即 return」の糖衣構文。

use anyhow::{anyhow, bail, Context, Result};
use std::fs;
use std::path::{Path, PathBuf};

// 【補足】SKILL_PACK_NAME はローカル配置先とエージェント側リンクのディレクトリ名。
// 2 つの *_RELEASE_TAG_PREFIX は GitHub リリースタグの接頭辞で、skill_release_url() が
// バージョン文字列と連結してダウンロード URL を組み立てる（安定版とナイトリー版でタグ名が異なる）。
const SKILL_PACK_NAME: &str = "cua-driver";
const STABLE_RELEASE_TAG_PREFIX: &str = "cua-driver-rs-v";
const NIGHTLY_RELEASE_TAG_PREFIX: &str = "nightly-cua-driver-rs-v";
/// Pre-rename name. The skill pack used to install as `cua-driver-rs`
/// (when the Rust port lived at `packages/cua-driver-rs/`). On install /
/// uninstall we sweep this name out of every agent skills dir and the
/// local stage so a user who had the old skill installed ends up with
/// exactly one pack, named consistently with the rest of the binary.
///
/// 改名前のパック名。
/// Rust 移植版が packages/cua-driver-rs/ にあった頃は cua-driver-rs としてインストールしていた。
/// インストールまたはアンインストール時には、各エージェントの
/// スキルディレクトリとローカルの配置先からこの名前を取り除く。
/// 旧版を使っていたユーザーにも、現在のバイナリと同じ命名のパックが一つだけ残るようにする。
const LEGACY_SKILL_PACK_NAME: &str = "cua-driver-rs";
// 【補足】スキルパックを構成する Markdown ファイルの一覧。
// `--from main` 指定時に fetch_into() がこの一覧どおりに 1 ファイルずつ取得する。
// リポジトリの Skills/cua-driver/ に .md を追加したらここにも足す必要があり、
// テスト from_main_manifest_matches_canonical_markdown_files が漏れを検出する。
const SKILL_FILES: &[&str] = &[
    "README.md",
    "SKILL.md",
    "WINDOWS.md",
    "MACOS.md",
    "LINUX.md",
    "BROWSER.md",
    "RECORDING.md",
    "EMBEDDING.md",
];

/// Per-host filter: returns the platform-specific docs that should NOT
/// land in the local stage. The skill pack ships docs for all three
/// platforms in the same tarball, but a Windows user has no need for
/// LINUX.md / MACOS.md and vice-versa. SKILL.md still references the
/// matching platform doc by name, so the LLM sees one specific deep
/// dive without two extra files of unused noise.
///
/// Override with `qwen-cua-driver skills install --all-platforms` to keep
/// the full set (useful when assisting users across OSes from one
/// machine).
///
/// ホスト OS に応じて、ローカルの配置先に含めない OS 固有ドキュメントを返す。
/// 配布アーカイブには3種類すべてを含むが、たとえば Windows で使うだけなら LINUX.md と MACOS.md は不要。
/// SKILL.md は該当する OS の文書をファイル名で参照するため、LLM は
/// 使わない2ファイルに紛れることなく、対象 OS に絞った詳しい解説を読める。
///
/// skills install に --all-platforms を付けると、どの OS の解説も残せる。
/// 1台のマシンで異なる OS のユーザーを支援するときに使える。
///
/// 【補足】`#[cfg(target_os = "...")]` はコンパイル時の条件分岐で、ビルド対象 OS に
/// 一致するブロックだけがバイナリに残る（Java の実行時 if とは違い、他 OS 分はコンパイルされない）。
/// 各ブロックが関数の戻り値式になるので、OS ごとに返す配列が変わる。
fn excluded_platform_docs(all_platforms: bool) -> &'static [&'static str] {
    if all_platforms {
        return &[];
    }
    #[cfg(target_os = "windows")]
    {
        &["LINUX.md", "MACOS.md"]
    }
    #[cfg(target_os = "linux")]
    {
        &["WINDOWS.md", "MACOS.md"]
    }
    #[cfg(target_os = "macos")]
    {
        &["WINDOWS.md", "LINUX.md"]
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        &[]
    }
}

/// True when the basename matches one of the excluded platform docs.
///
/// ファイル名が除外対象の OS 別ドキュメントのいずれかに一致すれば true。
fn is_excluded_platform_doc(basename: &str, all_platforms: bool) -> bool {
    let excluded = excluded_platform_docs(all_platforms);
    excluded.iter().any(|f| basename.eq_ignore_ascii_case(f))
}

/// Legacy subdir name. `sweep_legacy_skill_pack` removes any skill-pack
/// artifacts that landed here before the rename.
///
/// 旧サブディレクトリ名。
/// 改名前にここへ配置したスキルパックのファイルは sweep_legacy_skill_pack が取り除く。
const LEGACY_HOME_SUBDIRECTORY: &str = ".cua-driver-rs";

/// Local install path for the skill pack: `<HomeDir>/skills/cua-driver`.
///
/// スキルパックのローカル配置先。
/// ホームディレクトリの下の skills/cua-driver。
fn local_skill_dir() -> Result<PathBuf> {
    let home = home_dir()?;
    Ok(home.join("skills").join(SKILL_PACK_NAME))
}

/// `<HomeDir>` resolved from the same env override `serve.rs` uses,
/// falling back to platform conventions.
///
/// ホームディレクトリの決定には serve.rs と同じ環境変数による上書きを
/// 使い、指定がなければ各プラットフォームの慣例に従う。
///
/// 【補足】解決順: ① 環境変数 CUA_DRIVER_RS_HOME → ② HOME（Windows は USERPROFILE）配下の
/// サブディレクトリ。サブディレクトリ名は bundle.rs の user_home_subdirectory() が決め、
/// 通常は `.cua-driver`、リポジトリ内のローカルビルドから実行した場合は `.qwen-cua-driver-local`。
fn home_dir() -> Result<PathBuf> {
    if let Ok(h) = std::env::var("CUA_DRIVER_RS_HOME") {
        return Ok(PathBuf::from(h));
    }
    #[cfg(windows)]
    {
        let userprofile =
            std::env::var("USERPROFILE").map_err(|_| anyhow!("USERPROFILE not set"))?;
        return Ok(PathBuf::from(userprofile).join(crate::bundle::user_home_subdirectory()));
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME").map_err(|_| anyhow!("HOME not set"))?;
        Ok(PathBuf::from(home).join(crate::bundle::user_home_subdirectory()))
    }
}

/// The pre-rename home (`~/.cua-driver-rs/`) if it exists on disk.
/// `None` when CUA_DRIVER_RS_HOME is set (the env var overrides both
/// the new and legacy defaults — caller is on their own).
///
/// ディスクに存在すれば改名前のホームディレクトリ ~/.cua-driver-rs/ を返す。
/// CUA_DRIVER_RS_HOME が設定されている場合は None。
/// その環境変数が新旧両方の既定値に優先するため、配置先の管理は呼び出し側に委ねる。
///
/// 【補足】ローカルビルド（bundle::is_local_installation() が true）のときも None を返し、
/// 開発用の実行がユーザー本来の旧ホームを削除しないようにしている。
/// 戻り値の Option は Java の Optional に相当し、`.ok()?` は「取得できなければ None を返して終了」の意味。
fn legacy_home_dir() -> Option<PathBuf> {
    if std::env::var("CUA_DRIVER_RS_HOME").is_ok() || crate::bundle::is_local_installation() {
        return None;
    }
    #[cfg(windows)]
    let base = std::env::var("USERPROFILE").ok()?;
    #[cfg(not(windows))]
    let base = std::env::var("HOME").ok()?;
    let p = PathBuf::from(base).join(LEGACY_HOME_SUBDIRECTORY);
    if p.exists() {
        Some(p)
    } else {
        None
    }
}

// 【補足】スキルをリンクする対象の AI エージェント 1 件分の定義。
// label は表示名、parent はそのエージェントがスキルを探す親ディレクトリ。
// Copy を derive しているので値渡しで気軽に複製できる（Java の不変値オブジェクトに近い）。
#[derive(Debug, Clone, Copy)]
struct Agent {
    label: &'static str,
    /// User-relative parent skills dir, expanded at runtime per OS.
    ///
    /// ユーザーディレクトリを基準とするスキルの親ディレクトリ。
    /// 実行時に OS に合わせて展開する。
    parent: AgentParent,
}

// 【補足】親ディレクトリの基準位置を表す列挙型。Rust の enum はバリアントごとに値を持てる
// （ここではパス文字列）ため、Java の enum より「型付きユニオン」に近い。
#[derive(Debug, Clone, Copy)]
enum AgentParent {
    /// `<HOME or USERPROFILE>/<segment>`.
    ///
    /// HOME または USERPROFILE の下に指定されたパス部分をつなぐ。
    Home(&'static str),
    /// `<APPDATA>/<segment>` (Windows roaming app config).
    ///
    /// `#[allow(dead_code)]`: constructed only inside `#[cfg(windows)]`
    /// AGENTS entries (OpenCode on Windows reads from `%APPDATA%`) and
    /// matched only inside `#[cfg(windows)]` arms of `parent_path`. The
    /// enum variant itself sits in cross-platform code so rustc's
    /// post-cfg-strip dead-code pass flags it on macOS/Linux even though
    /// the Windows build uses it.
    ///
    /// Windows のローミング設定では、APPDATA の下に指定されたパス部分をつなぐ。
    ///
    /// allow(dead_code) を付ける理由。
    /// このバリアントは Windows 用の AGENTS の項目でだけ
    /// 生成し、parent_path の Windows 用の分岐でだけ照合する。
    /// Windows の OpenCode が APPDATA から設定を読むため。
    /// 列挙型のバリアント自体はプラットフォーム共通のコードにあるので、Windows ビルドでは
    /// 使われていても、条件付きコンパイル後の rustc の検査では macOS と Linux で未使用と判定される。
    #[allow(dead_code)]
    AppData(&'static str),
}

// 【補足】対応エージェントの一覧。install / uninstall / status / sweep_legacy_skill_pack が
// すべてこの配列を順に走査する。対応エージェントを増やすときはここに 1 件追加するだけでよい。
// OpenCode だけは OS によって置き場所が違うため、`#[cfg]` で要素ごとに切り替えている。
const AGENTS: &[Agent] = &[
    Agent {
        label: "Claude Code",
        parent: AgentParent::Home(".claude/skills"),
    },
    Agent {
        label: "Codex",
        parent: AgentParent::Home(".agents/skills"),
    },
    Agent {
        label: "Prime Agent",
        parent: AgentParent::Home(".prime/agent/skills"),
    },
    Agent {
        label: "OpenClaw",
        parent: AgentParent::Home(".openclaw/skills"),
    },
    #[cfg(windows)]
    Agent {
        label: "OpenCode",
        parent: AgentParent::AppData("opencode/skills"),
    },
    #[cfg(not(windows))]
    Agent {
        label: "OpenCode",
        parent: AgentParent::Home(".config/opencode/skills"),
    },
    // Antigravity CLI + Antigravity IDE share the `.gemini/skills/` dir
    // (the same path Gemini CLI used pre-May-2026). Registering the
    // single shared path means both surfaces pick up the same symlink.
    // Antigravity CLI と Antigravity IDE は .gemini/skills/ を共有する。
    // 2026年5月より前の Gemini CLI と同じパス。
    // この共有パスを一度登録すると、どちらも同じシンボリックリンクを読み込める。
    Agent {
        label: "Antigravity",
        parent: AgentParent::Home(".gemini/skills"),
    },
    // Hermes (NousResearch/hermes-agent) resolves user skills from
    // `~/.hermes/skills/` at agent load time — the same directory its
    // `/skills install …` slash command and `hermes skills install`
    // CLI write to. Hermes' bundled `skills/computer-use/SKILL.md`
    // teaches the Hermes `computer_use` action vocabulary; the
    // qwen-cua-driver pack symlinked here adds the platform-specific deep
    // dives (MACOS.md / WINDOWS.md / LINUX.md / RECORDING.md /
    // BROWSER.md) that Hermes deliberately doesn't clone.
    // Hermes（NousResearch/hermes-agent）は起動時に ~/.hermes/skills/ からユーザーのスキルを読み込む。
    // スラッシュコマンドの /skills install と CLI の hermes skills install の書き込み先も同じ。
    // Hermes に同梱された skills/computer-use/SKILL.md が computer_use の操作名を
    // 説明し、ここにリンクする qwen-cua-driver のパックは、Hermes があえて複製し
    // ていない MACOS.md、WINDOWS.md、LINUX.md、RECORDING.md、BROWSER.md の詳しい解説を補う。
    Agent {
        label: "Hermes",
        parent: AgentParent::Home(".hermes/skills"),
    },
];

// 【補足】parent_path() はエージェントのスキル親ディレクトリの絶対パスを返し、
// link_path() はその下の `cua-driver`（実際に作る/消すリンクのパス）を返す。
// 定義中の '/' は OS の区切り文字（Windows なら '\'）に置き換えてから結合する。
// AppData バリアントは Windows 以外では生成されないが、match を網羅させるため HOME で代用している。
impl Agent {
    fn parent_path(&self) -> Result<PathBuf> {
        match self.parent {
            AgentParent::Home(seg) => {
                #[cfg(windows)]
                let base =
                    std::env::var("USERPROFILE").map_err(|_| anyhow!("USERPROFILE not set"))?;
                #[cfg(not(windows))]
                let base = std::env::var("HOME").map_err(|_| anyhow!("HOME not set"))?;
                Ok(PathBuf::from(base).join(seg.replace('/', std::path::MAIN_SEPARATOR_STR)))
            }
            AgentParent::AppData(seg) => {
                #[cfg(windows)]
                let base = std::env::var("APPDATA").map_err(|_| anyhow!("APPDATA not set"))?;
                #[cfg(not(windows))]
                let base = std::env::var("HOME").map_err(|_| anyhow!("HOME not set"))?;
                Ok(PathBuf::from(base).join(seg.replace('/', std::path::MAIN_SEPARATOR_STR)))
            }
        }
    }
    fn link_path(&self) -> Result<PathBuf> {
        Ok(self.parent_path()?.join(SKILL_PACK_NAME))
    }
}

// ── Public dispatcher ─────────────────────────────────────────────────────
// 公開サブコマンドの振り分け。

// 【補足】skills サブコマンドの入口。main.rs の `cli::Command::Skills` 分岐から
// サブコマンド名と残りのフラグ列を受け取り、各処理関数に振り分ける。
// 戻り値は返さず、失敗時はここでメッセージを出してプロセスを終了する。
// 終了コード 64 は Unix 慣例の EX_USAGE（使い方の誤り）、1 は一般的な実行時エラー。
pub fn run(subcommand: &str, flags: &[String]) {
    let result = match subcommand {
        "install" => install(flags, false),
        "update" => install(flags, true),
        "uninstall" => uninstall(flags),
        "status" => status(),
        "path" => print_path(),
        other => {
            eprintln!("Unknown skills subcommand: {other:?}");
            eprintln!("Usage: qwen-cua-driver skills {{install|update|uninstall|status|path}}");
            std::process::exit(64);
        }
    };
    match result {
        Ok(()) => {}
        Err(e) => {
            // `anyhow::Error`'s default Display only prints the outermost
            // context. Use alternate Display so failures include the source
            // URL and the underlying HTTP, extraction, or filesystem error.
            // anyhow::Error の通常の Display は一番外側の文脈しか表示しない。
            // 失敗時に取得元 URL と、原因となった HTTP、展開、ファイルシステムの
            // エラーも示すため、詳細を出力する形式の Display を使う。
            eprintln!("qwen-cua-driver skills {subcommand}: {e:#}");
            std::process::exit(1);
        }
    }
}

// ── install / update ──────────────────────────────────────────────────────
// インストールと更新。

// 【補足】install / update の本体（update は force=true で呼ばれる）。処理手順:
// 1. フラグ解析: `--from=main` と `--from main`（2 トークン）の両形式を受け付ける。
//    zip(skip(1)) で「隣り合う 2 要素の組」を作り、("--from", "main") の並びを探している。
// 2. 旧名パックの掃除（sweep_legacy_skill_pack）。
// 3. ローカルに SKILL.md が無い、または force 指定なら fetch_into() で取得・展開する。
//    既にあれば取得を省略する（これが「冪等」の理由）。
// 4. AGENTS の各エージェントに link_agent() でリンクを張る。1 件の失敗は警告だけで続行する。
fn install(flags: &[String], force: bool) -> Result<()> {
    let from_main = flags.iter().any(|f| f == "--from=main")
        || (flags.iter().any(|f| f == "--from")
            && flags
                .iter()
                .zip(flags.iter().skip(1))
                .any(|(a, b)| a == "--from" && b == "main"));
    let force = force || flags.iter().any(|f| f == "--force");
    // `--all-platforms` opts INTO keeping LINUX.md / MACOS.md / WINDOWS.md
    // for every host. Default is host-only — only the matching platform's
    // doc is kept, the other two are skipped during fetch.
    // --all-platforms は、どのホストでも LINUX.md、MACOS.md、WINDOWS.md のすべてを残すための明示的な指定。
    // 既定ではホストに対応した文書だけを残し、残り二つは取得時に省く。
    let all_platforms = flags.iter().any(|f| f == "--all-platforms");

    // Sweep the legacy `cua-driver-rs`-named pack out FIRST so the
    // post-install state has exactly one skill pack at the new name.
    // Done before fetch so a fresh install on a previously-installed
    // machine doesn't leave orphan links pointing at a stale local dir.
    // インストール後に新しい名前のパックが一つだけ存在するよう、まず旧名 cua-driver-rs のパックを取り除く。
    // 取得より先に行うのは、旧版を使っていたマシンへ改めてインストールしたとき、
    // 古いローカルディレクトリへのリンクが取り残されないようにするため。
    sweep_legacy_skill_pack();

    let local = local_skill_dir()?;
    let already_present = local.join("SKILL.md").exists();

    if !already_present || force {
        fetch_into(&local, from_main, all_platforms)
            .with_context(|| format!("failed to fetch skill pack to {}", local.display()))?;
        println!("✅ Skill pack at {}", local.display());
    } else {
        println!(
            "✅ Skill pack already at {} (use `qwen-cua-driver skills update` to refresh)",
            local.display()
        );
    }

    let mut linked_any = false;
    for agent in AGENTS {
        match link_agent(*agent, &local) {
            Ok(true) => linked_any = true,
            Ok(false) => {}
            Err(e) => eprintln!("  warning: failed to link {}: {e}", agent.label),
        }
    }
    if !linked_any {
        println!("(No agent skills dirs present yet — install Claude Code / Codex / Prime Agent / OpenClaw / OpenCode / Antigravity / Hermes then re-run.)");
    }
    Ok(())
}

/// Best-effort removal of any pre-rename skill pack. Three legacy
/// locations are swept:
/// 1. `<HomeDir>/skills/cua-driver-rs/`       — old pack NAME under new home dir
/// 2. `<LegacyHomeDir>/skills/cua-driver/`    — new pack NAME under old home dir
/// 3. `<LegacyHomeDir>/skills/cua-driver-rs/` — old pack NAME under old home dir
///
/// Plus every `<agent_skills>/cua-driver-rs` symlink/junction.
///
/// Then attempts to remove the empty `<LegacyHomeDir>/skills/` and
/// `<LegacyHomeDir>/` themselves so the dot-folder doesn't linger.
/// Only when those dirs are actually empty — never blows away a
/// legacy install that still has packages/ alongside.
///
/// Runs at the start of `install` / `update` so a user who had any
/// flavour of the legacy layout installed gets cleanly migrated
/// without having to run `skills uninstall` first.
///
/// Silent on failure — this is a UX nicety, not a correctness boundary.
/// The new pack still installs even if a stale junction can't be cleaned.
///
/// 改名前のスキルパックを可能な範囲で削除する。
/// 調べる旧配置先は次の3か所。
/// 1. 新しいホームディレクトリにある旧パック名の配置先。
/// 2. 以前のホームディレクトリにある新パック名の配置先。
/// 3. 以前のホームディレクトリにある旧パック名の配置先。
///
/// 各エージェントのスキルディレクトリにある cua-driver-rs
/// という名前のシンボリックリンクとジャンクションも対象とする。
///
/// 続いて、隠しディレクトリが残らないよう、旧ホーム内の
/// skills ディレクトリと旧ホーム自体も空なら削除を試みる。
/// 実際に空になった場合だけが対象で、packages/ が並んで残っている旧インストールを削除することはない。
///
/// install と update の開始時に実行する。
/// どの旧配置を使っていたユーザーも、事前に skills uninstall を実行せずに新しい配置へ移行できる。
///
/// 削除に失敗してもエラーを表示しない。
/// 使い勝手のための処理であり、新しいパックを正しくインストールするための必須条件ではない。
/// 古いジャンクションを片付けられなくても、新しいパックはインストールできる。
fn sweep_legacy_skill_pack() {
    // (1) Old pack NAME under new home dir.
    // 1番目は、新しいホームディレクトリ内の旧パック名。
    if let Ok(home) = home_dir() {
        let legacy_local = home.join("skills").join(LEGACY_SKILL_PACK_NAME);
        if legacy_local.exists() {
            if let Err(e) = fs::remove_dir_all(&legacy_local) {
                eprintln!(
                    "  warning: could not remove legacy local pack at {}: {e}",
                    legacy_local.display()
                );
            } else {
                println!(
                    "  cleaned up legacy local pack at {}",
                    legacy_local.display()
                );
            }
        }
    }
    // (2) + (3) Any pack name under the pre-rename home dir, then try
    // to remove the empty skills/ + home/ dirs themselves.
    // 2番目と3番目は、改名前のホームディレクトリ内の新旧どちらのパック名も対象とする。
    // その後、空になった skills ディレクトリとホーム自体の削除を試みる。
    if let Some(legacy_home) = legacy_home_dir() {
        let legacy_skills_dir = legacy_home.join("skills");
        for name in [SKILL_PACK_NAME, LEGACY_SKILL_PACK_NAME] {
            let dir = legacy_skills_dir.join(name);
            if dir.exists() {
                if let Err(e) = fs::remove_dir_all(&dir) {
                    eprintln!(
                        "  warning: could not remove legacy pack at {}: {e}",
                        dir.display()
                    );
                } else {
                    println!("  cleaned up legacy local pack at {}", dir.display());
                }
            }
        }
        // remove_dir refuses to delete non-empty dirs — safe to ignore
        // errors here, and intentional: a legacy install that still has
        // packages/ alongside the (now-emptied) skills/ keeps its
        // dot-folder.
        // remove_dir は空でないディレクトリの削除を拒むため、ここでのエラーは意図的に無視する。
        // 旧インストールの skills/ が空になっても、その
        // 隣に packages/ が残っていれば、隠しディレクトリを保持する。
        let _ = fs::remove_dir(&legacy_skills_dir);
        let _ = fs::remove_dir(&legacy_home);
    }
    // Agent links named `<parent>/cua-driver-rs`.
    // 親ディレクトリの下で cua-driver-rs という名前のエージェント用リンク。
    for agent in AGENTS {
        let parent = match agent.parent_path() {
            Ok(p) => p,
            Err(_) => continue,
        };
        let legacy_link = parent.join(LEGACY_SKILL_PACK_NAME);
        if !parent.exists() || legacy_link.symlink_metadata().is_err() {
            continue;
        }
        if !is_symlink_or_junction(&legacy_link) {
            // Real directory — don't clobber user-managed content.
            // 実体のあるディレクトリはユーザーの管理下にあるため、その内容に手を加えない。
            continue;
        }
        if let Err(e) = remove_link(&legacy_link) {
            eprintln!(
                "  warning: could not remove legacy {} link at {}: {e}",
                agent.label,
                legacy_link.display()
            );
        } else {
            println!(
                "  cleaned up legacy {} link at {}",
                agent.label,
                legacy_link.display()
            );
        }
    }
}

/// Returns `Ok(true)` when a new link was created, `Ok(false)` when
/// skipped (parent dir missing, link already there, etc.).
///
/// 新しいリンクを作成したら Ok(true) を返す。
/// 親ディレクトリがない、すでにリンクがあるなどの理由で省略した場合は Ok(false) を返す。
///
/// 【補足】install() から AGENTS の各要素について呼ばれる。親ディレクトリが無い
/// ＝そのエージェントが未インストールとみなし、勝手にディレクトリを作らない。
/// 戻り値の true/false は install() が「1 件もリンクできなかった」案内を出すかの判定に使う。
fn link_agent(agent: Agent, local_skill_dir: &Path) -> Result<bool> {
    let parent = agent.parent_path()?;
    if !parent.exists() {
        return Ok(false);
    }
    let link = agent.link_path()?;
    // Four states for `link`:
    //   1. doesn't exist at all                 → create
    //   2. exists + resolves                    → already linked (skip)
    //   3. exists as link/junction but target dangling → remove + recreate
    //   4. exists as a real directory           → user-managed, leave alone
    //
    // `Path::exists()` follows symlinks, so it returns false for a
    // dangling link even though `symlink_metadata` succeeds — that's
    // the signature of case 3. We then check `is_symlink_or_junction`
    // before deleting, so we never touch a real user directory.
    // link の状態を次の4通りに分ける。
    // 1. 何も存在しなければ作成する。
    // 2. 存在してリンク先を解決できれば、リンク済みとして処理を省略する。
    // 3. リンクまたはジャンクションはあるがリンク先が消えていれば、取り除いて作り直す。
    // 4. リンクでない実際のディレクトリがあれば、ユーザーが管理しているのでそのままにする。
    //
    // Path::exists() はシンボリックリンクをたどるので、リンク先が
    // 消えていると symlink_metadata が成功しても false を返す。
    // これが3番目の状態の判断材料になる。
    // 削除前には is_symlink_or_junction も確認し、ユーザーが所有する実際のディレクトリに手を加えない。
    let has_metadata = link.symlink_metadata().is_ok();
    let resolves = link.exists();
    if has_metadata && resolves {
        println!(
            "  {} skill link already exists at {} (skipping)",
            agent.label,
            link.display()
        );
        return Ok(false);
    }
    if has_metadata && !resolves && is_symlink_or_junction(&link) {
        // Dangling link/junction — target was removed (typical after
        // sweep_legacy_skill_pack cleaned a pre-rename pack out from
        // under it). Remove + recreate pointing at the new target.
        // リンクまたはジャンクションの参照先が削除されている。
        // sweep_legacy_skill_pack が改名前のパックを片付けた後によく起こる。
        // 参照先が新しい場所になるよう取り除いて作り直す。
        if let Err(e) = remove_link(&link) {
            eprintln!(
                "  warning: could not remove stale {} link at {}: {e}",
                agent.label,
                link.display()
            );
            return Ok(false);
        }
        println!(
            "  cleaned up stale {} link at {}",
            agent.label,
            link.display()
        );
    }
    make_dir_symlink(local_skill_dir, &link).with_context(|| {
        format!(
            "symlink {} -> {}",
            link.display(),
            local_skill_dir.display()
        )
    })?;
    println!("  ✅ linked {} skill at {}", agent.label, link.display());
    Ok(true)
}

// 【補足】ディレクトリへのリンクを作る関数を OS 別に 2 つ定義し、`#[cfg]` でどちらか一方だけを
// コンパイルする（同名関数が両方存在するわけではない）。Unix は通常のシンボリックリンク、
// Windows は権限不要なジャンクション（junction）を使う。
#[cfg(windows)]
fn make_dir_symlink(target: &Path, link: &Path) -> Result<()> {
    // NTFS directory junction: works without admin/Developer Mode,
    // unlike `std::os::windows::fs::symlink_dir`. Shell out to cmd's
    // `mklink /J` — the canonical way to create a junction from a
    // standard user token.
    // NTFS のディレクトリジャンクションは、std::os::windows::fs::symlink_dir と
    // 違い、管理者権限や開発者モードを必要としない。
    // 標準ユーザーのトークンでジャンクションを作る標準的な方法として、cmd の mklink /J を呼び出す。
    let status = std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdout(std::process::Stdio::null())
        .status()?;
    if !status.success() {
        bail!("mklink /J exited with {:?}", status.code());
    }
    Ok(())
}

#[cfg(not(windows))]
fn make_dir_symlink(target: &Path, link: &Path) -> Result<()> {
    std::os::unix::fs::symlink(target, link)?;
    Ok(())
}

// ── fetch ──────────────────────────────────────────────────────────────────
// パックの取得。

// 【補足】スキルパックを dest（通常は local_skill_dir()）に取得する。install() から呼ばれる。
// - from_main=true: main ブランチの raw ファイルを SKILL_FILES の一覧どおり 1 つずつ取得する。
// - from_main=false（既定）: このバイナリのバージョン（ビルド時に埋め込まれる CARGO_PKG_VERSION）
//   に対応するリリースの tar.gz を 1 回で取得し、extract_tar_gz() で展開する。
// 取得前に dest を丸ごと削除するため、途中で失敗すると空または不完全な状態が残る点に注意
// （次回 install 時に SKILL.md が無ければ再取得されるので自己修復はされる）。
fn fetch_into(dest: &Path, from_main: bool, all_platforms: bool) -> Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    // Wipe stale content so an update is a clean replace, not a merge.
    // 更新時は既存の内容と混ぜずに置き換えるため、古い内容を消しておく。
    if dest.exists() {
        fs::remove_dir_all(dest)?;
    }
    fs::create_dir_all(dest)?;

    if from_main {
        // Per-file raw GitHub fetch — used for bleeding-edge dev validation.
        // 開発中の最新版を検証するため、GitHub から個別に各ファイルの内容を取得する。
        let base = "https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/rust/Skills/cua-driver";
        for f in SKILL_FILES {
            if is_excluded_platform_doc(f, all_platforms) {
                continue;
            }
            let url = format!("{base}/{f}");
            let body = http_get_text(&url).with_context(|| format!("GET {url}"))?;
            fs::write(dest.join(f), body)?;
        }
        return Ok(());
    }

    // Versioned release asset.
    // バージョン付きのリリース配布物。
    let version = env!("CARGO_PKG_VERSION");
    let url = skill_release_url(version);
    let bytes = http_get_bytes(&url).with_context(|| format!("GET {url}"))?;
    extract_tar_gz(&bytes, dest, all_platforms)?;
    Ok(())
}

// 【補足】リリース配布物の URL を組み立てる。具体例:
// - "0.19.3" → タグ `cua-driver-rs-v0.19.3`、ファイル `cua-driver-rs-v0.19.3-skills.tar.gz`
// - "0.19.4-nightly.20260812.3097" → タグ `nightly-cua-driver-rs-v0.19.4-...`
// ファイル名側は常に安定版の接頭辞を使う（ナイトリーでも配布物の命名は共通）。
// 文字列末尾の `\` は Rust の行継続で、改行と次行の先頭空白を取り除いて 1 行の文字列にする。
fn skill_release_url(version: &str) -> String {
    let tag_prefix = if is_nightly_version(version) {
        NIGHTLY_RELEASE_TAG_PREFIX
    } else {
        STABLE_RELEASE_TAG_PREFIX
    };
    format!(
        "https://github.com/QwenLM/qwen-code/releases/download/{tag_prefix}{version}/\
         {STABLE_RELEASE_TAG_PREFIX}{version}-skills.tar.gz"
    )
}

// 【補足】バージョン文字列がナイトリー版の形式かを判定する。条件:
// semver として解釈でき、ビルドメタデータ（`+...`）が無く、プレリリース部が
// `nightly.<8 桁の日付>.<先頭 0 でない数字の実行番号>` の 3 要素であること。
// matches! と `if` ガードで、スライスの形と各要素の条件を一度に検査している。
fn is_nightly_version(version: &str) -> bool {
    let Ok(version) = semver::Version::parse(version) else {
        return false;
    };
    if !version.build.is_empty() {
        return false;
    }
    let parts = version.pre.as_str().split('.').collect::<Vec<_>>();
    matches!(parts.as_slice(), ["nightly", date, run]
        if date.len() == 8
            && date.bytes().all(|byte| byte.is_ascii_digit())
            && !run.is_empty()
            && !run.starts_with('0')
            && run.bytes().all(|byte| byte.is_ascii_digit()))
}

// 【補足】http_get_text / http_get_bytes は ureq（同期 HTTP クライアント）で GET し、
// ステータス 200 以外はエラーにする。前者は Markdown 本文の取得、後者は tar.gz の取得に使う。
// 非同期ランタイムは使わず、呼び出し元のスレッドで完了までブロックする。
fn http_get_text(url: &str) -> Result<String> {
    let resp = ureq::get(url)
        .call()
        .map_err(|e| anyhow!("HTTP error fetching {url}: {e}"))?;
    if resp.status() != 200 {
        bail!("HTTP {} fetching {url}", resp.status());
    }
    Ok(resp.into_body().read_to_string()?)
}

fn http_get_bytes(url: &str) -> Result<Vec<u8>> {
    let resp = ureq::get(url)
        .call()
        .map_err(|e| anyhow!("HTTP error fetching {url}: {e}"))?;
    if resp.status() != 200 {
        bail!("HTTP {} fetching {url}", resp.status());
    }
    let mut body = resp.into_body();
    let mut buf = Vec::new();
    body.as_reader().read_to_end(&mut buf)?;
    Ok(buf)
}

// 【補足】メモリ上の tar.gz（bytes）を dest に展開する。fetch_into() とテストから呼ばれる。
// 各エントリについて: ① 先頭の外側ディレクトリを除去 → ② 2 段目が旧ラッパー名なら除去
// → ③ 他 OS の解説ファイルなら省略 → ④ 親ディレクトリを作って書き出す。
// 例: `cua-driver-rs-v0.2.18-skills/cua-driver-rs/SKILL.md` → `dest/SKILL.md`。
fn extract_tar_gz(bytes: &[u8], dest: &Path, all_platforms: bool) -> Result<()> {
    let gz = flate2::read::GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(gz);
    // Tarball shape across versions:
    //   v0.2.18 and earlier: cua-driver-rs-v<v>-skills/cua-driver-rs/<file>
    //   v0.2.19 (briefly):   cua-driver-rs-v<v>-skills/cua-driver/<file>
    //   v0.2.20+:            cua-driver-rs-v<v>-skills/<file>     (CD workflow now flattens)
    //
    // Strip the outer staging dir always; additionally strip a SECOND
    // wrapping dir IF it's named `cua-driver` or `cua-driver-rs` — that
    // covers the legacy double-wrap without losing files in the
    // (now-canonical) single-wrap shape.
    // 配布アーカイブの構成はバージョンによって異なる。
    // v0.2.18 以前は外側のディレクトリ内に cua-driver-rs があり、
    // 短期間の v0.2.19 ではそれが cua-driver に変わった。
    // v0.2.20 以降は継続的デリバリーのワークフローで構成を
    // 一段浅くし、外側のディレクトリの直下にファイルを置く。
    //
    // 最も外側の配置用ディレクトリは常に取り除く。
    // 2段目が cua-driver または cua-driver-rs というラッパーの場合にだけ、その階層も除く。
    // 現在の1段構成のファイルを失わず、旧来の2段構成も扱える。
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let mut components = path.components();
        if components.next().is_none() {
            continue; // empty entry
                      // 空の項目。
        }
        // Peek the next component; if it's an unambiguous skill-pack
        // wrapper, drop it too.
        // 次のパス要素を先読みし、スキルパックのラッパーだと明確に分かる場合はそれも除く。
        // 【補足】イテレーターを clone して先読みし、元の components は進めない。
        // ラッパー名だった場合だけ components.next() で 1 段読み飛ばす。
        let mut peek = components.clone();
        if let Some(next) = peek.next() {
            let name = next.as_os_str();
            if name == "cua-driver" || name == "cua-driver-rs" {
                components.next();
            }
        }
        let stripped: PathBuf = components.collect();
        if stripped.as_os_str().is_empty() {
            continue;
        }
        // Per-host filter: skip the other platforms' .md files unless
        // the user opted into the full set with --all-platforms.
        // ホスト OS に応じたフィルター。
        // --all-platforms で全 OS を明示的に選んだ場合を除き、他の OS の Markdown ファイルを省く。
        if let Some(basename) = stripped.file_name().and_then(|s| s.to_str()) {
            if is_excluded_platform_doc(basename, all_platforms) {
                continue;
            }
        }
        let out = dest.join(&stripped);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)?;
        }
        entry.unpack(&out)?;
    }
    Ok(())
}

// 【補足】http_get_bytes() の read_to_end() を使うためのトレイト（Java のインターフェースに近い）の import。
// Rust ではトレイトのメソッドを呼ぶにはトレイトがスコープ内にある必要がある。
use std::io::Read;

// ── uninstall ──────────────────────────────────────────────────────────────
// アンインストール。

// 【補足】uninstall の本体。安全のため 3 段階で確認してからリンクを消す:
// ① パスが存在する → ② 実ディレクトリではなくリンク/ジャンクションである
// → ③ そのリンク先がこのインストーラーの管理下（link_points_to_managed_skill）である。
// 上流 Cua の同名スキル（`cua-driver`）を別途入れているユーザーのリンクを誤って消さないための設計。
// `--all` 指定時のみローカルのパック実体（新旧ホーム両方）も削除する。
fn uninstall(flags: &[String]) -> Result<()> {
    let remove_local = flags.iter().any(|f| f == "--all");
    let mut removed_any = false;
    // Try BOTH the current name and the legacy `cua-driver-rs` name so a
    // user who installed under the old name and then `skills uninstall`s
    // ends up clean. Same symlink/junction safety check applies to each.
    // 現在の名前と旧名 cua-driver-rs の両方を試す。
    // 旧名でインストールしたユーザーも skills uninstall で片付けられるようにする。
    // どちらの名前でも、シンボリックリンクまたはジャンクションかどうかを同様に確かめる。
    for name in [SKILL_PACK_NAME, LEGACY_SKILL_PACK_NAME] {
        for agent in AGENTS {
            let parent = match agent.parent_path() {
                Ok(p) => p,
                Err(_) => continue,
            };
            let link = parent.join(name);
            if link.symlink_metadata().is_ok() {
                // The public skill name is shared with upstream Cua. Remove
                // only a link that still resolves into this Qwen install.
                // 公開するスキルの名前は上流の Cua と共通。
                // この Qwen のインストール先を今も参照しているリンクだけを削除する。
                if is_symlink_or_junction(&link) {
                    if link_points_to_managed_skill(&link) {
                        remove_link(&link)?;
                        println!("  ✅ removed {} link at {}", agent.label, link.display());
                        removed_any = true;
                    } else {
                        println!(
                            "  {} link at {} is not owned by this Qwen install; leaving alone",
                            agent.label,
                            link.display()
                        );
                    }
                } else {
                    println!(
                        "  {} link at {} is not a symlink/junction; leaving alone",
                        agent.label,
                        link.display()
                    );
                }
            }
        }
    }
    if remove_local {
        // Local stage at the current name + any legacy stage from before
        // the rename. Both are owned by the installer; safe to delete.
        // 現在の名前のローカル配置先と、改名前から残っている配置先。
        // どちらもインストーラーが管理するので削除できる。
        if let Ok(home) = home_dir() {
            for name in [SKILL_PACK_NAME, LEGACY_SKILL_PACK_NAME] {
                let local = home.join("skills").join(name);
                if local.exists() {
                    fs::remove_dir_all(&local)?;
                    println!("  ✅ removed local skill pack at {}", local.display());
                }
            }
        }
        // Also clean up any pre-rename home (`~/.cua-driver-rs/`) that
        // might still hold a skill pack from before the
        // `.cua-driver-rs/` → `.cua-driver/` migration. Remove the empty
        // skills/ and home/ dirs only if nothing else lives under them.
        // 改名前のホーム ~/.cua-driver-rs/ にも、.cua-driver-rs/
        // から .cua-driver/ への移行前のパックが残っていれば片付ける。
        // skills ディレクトリとホーム自体は、他に何も残っていない場合にだけ削除する。
        if let Some(legacy_home) = legacy_home_dir() {
            let legacy_skills_dir = legacy_home.join("skills");
            for name in [SKILL_PACK_NAME, LEGACY_SKILL_PACK_NAME] {
                let local = legacy_skills_dir.join(name);
                if local.exists() {
                    fs::remove_dir_all(&local)?;
                    println!(
                        "  ✅ removed legacy local skill pack at {}",
                        local.display()
                    );
                }
            }
            let _ = fs::remove_dir(&legacy_skills_dir);
            let _ = fs::remove_dir(&legacy_home);
        }
    }
    if !removed_any {
        println!("(no agent skill links found)");
    }
    Ok(())
}

// 【補足】リンクがこのインストーラーの管理するパック（新旧ホーム × 新旧パック名の最大 4 か所）
// のいずれかを指しているかを判定する。uninstall() から呼ばれる。
fn link_points_to_managed_skill(link: &Path) -> bool {
    let mut candidates = Vec::new();
    if let Ok(home) = home_dir() {
        for name in [SKILL_PACK_NAME, LEGACY_SKILL_PACK_NAME] {
            candidates.push(home.join("skills").join(name));
        }
    }
    if let Some(home) = legacy_home_dir() {
        for name in [SKILL_PACK_NAME, LEGACY_SKILL_PACK_NAME] {
            candidates.push(home.join("skills").join(name));
        }
    }
    link_points_to_any(link, &candidates)
}

// 【補足】リンクと候補パスをどちらも canonicalize（リンク解決済みの絶対パス化）してから比較する。
// 文字列比較では相対パスや経由リンクの違いで誤判定するため。リンク先が存在しない
// （canonicalize が失敗する）場合は false＝管理外として扱い、削除しない側に倒している。
fn link_points_to_any(link: &Path, candidates: &[PathBuf]) -> bool {
    let Ok(actual) = fs::canonicalize(link) else {
        return false;
    };
    candidates.iter().any(|candidate| {
        fs::canonicalize(candidate)
            .map(|expected| expected == actual)
            .unwrap_or(false)
    })
}

// 【補足】is_symlink_or_junction / remove_link も OS 別実装。リンクだけを対象にし、
// ユーザーの実ディレクトリを誤って消さないための判定・削除に使う。
// symlink_metadata() はリンクをたどらずリンク自体の情報を返す（Java の NOFOLLOW_LINKS に相当）。
#[cfg(windows)]
fn is_symlink_or_junction(p: &Path) -> bool {
    if let Ok(md) = p.symlink_metadata() {
        // Both symlinks and junctions have the reparse-point attribute.
        // シンボリックリンクとジャンクションには、どちらも再解析ポイント属性がある。
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        return md.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    }
    false
}

#[cfg(not(windows))]
fn is_symlink_or_junction(p: &Path) -> bool {
    p.symlink_metadata()
        .map(|md| md.file_type().is_symlink())
        .unwrap_or(false)
}

#[cfg(windows)]
fn remove_link(p: &Path) -> Result<()> {
    // For a junction (which appears as a directory) we use rmdir;
    // for a file symlink std::fs::remove_file would work, but
    // junctions are dir-shaped so std::fs::remove_dir is correct.
    // ジャンクションはディレクトリとして見えるため、rmdir を使う。
    // ファイルへのシンボリックリンクなら std::fs::remove_file でも削除できるが、
    // ディレクトリとして扱うジャンクションには std::fs::remove_dir が適切。
    fs::remove_dir(p).map_err(Into::into)
}

#[cfg(not(windows))]
fn remove_link(p: &Path) -> Result<()> {
    fs::remove_file(p).map_err(Into::into)
}

// ── status ─────────────────────────────────────────────────────────────────
// インストール状態の表示。

// 【補足】status の本体。ローカルのパック有無（SKILL.md の存在で判定）と、
// エージェントごとのリンク状態（親ディレクトリ無し / 未リンク / リンク済み / リンクでない実体）を表示する。
// 読み取りのみで、ファイルを変更しない。
fn status() -> Result<()> {
    let local = local_skill_dir()?;
    if local.exists() && local.join("SKILL.md").exists() {
        println!("Local skill pack: {} ✅", local.display());
    } else {
        println!("Local skill pack: not installed (`qwen-cua-driver skills install` to fetch)");
    }
    println!();
    println!("Agent links:");
    for agent in AGENTS {
        let parent = match agent.parent_path() {
            Ok(p) => p,
            Err(_) => continue,
        };
        let link = parent.join(SKILL_PACK_NAME);
        let parent_exists = parent.exists();
        if !parent_exists {
            println!(
                "  {} — agent dir not present ({})",
                agent.label,
                parent.display()
            );
            continue;
        }
        if !link.exists() && link.symlink_metadata().is_err() {
            println!("  {} — not linked ({})", agent.label, link.display());
        } else if is_symlink_or_junction(&link) {
            let target = fs::read_link(&link).ok();
            match target {
                Some(t) => println!(
                    "  {} — ✅ linked: {} → {}",
                    agent.label,
                    link.display(),
                    t.display()
                ),
                None => println!("  {} — ✅ linked: {}", agent.label, link.display()),
            }
        } else {
            println!(
                "  {} — non-symlink path at {} (left alone)",
                agent.label,
                link.display()
            );
        }
    }
    Ok(())
}

fn print_path() -> Result<()> {
    let local = local_skill_dir()?;
    println!("{}", local.display());
    Ok(())
}

// 【補足】単体テスト。`#[cfg(test)]` によりテストビルド（cargo test）でのみコンパイルされる。
// 検証対象は大きく 3 種類:
// - エージェント定義とリリース URL の組み立て
// - tar.gz 展開時のラッパー除去と OS 別フィルター（tempdir で一時ディレクトリに実際に展開して確認）
// - リポジトリ内の正規スキル文書（Skills/cua-driver/*.md）に必須の文言が残っているか
//   （文書の改稿でエージェント向けの重要な指示が消える回帰を防ぐ）
#[cfg(test)]
mod tests {
    use super::{
        extract_tar_gz, link_points_to_any, skill_release_url, AgentParent, AGENTS, SKILL_FILES,
    };
    use std::path::PathBuf;
    use tempfile::tempdir;

    // 【補足】Prime Agent のリンク先が公式のグローバルスキルディレクトリ（~/.prime/agent/skills）
    // のままであることを確認する。AGENTS の誤編集で対象が消えたりパスが変わったりするのを防ぐ。
    #[test]
    fn prime_agent_target_matches_its_native_global_skill_directory() {
        let target = AGENTS
            .iter()
            .find(|agent| agent.label == "Prime Agent")
            .expect("Prime Agent must remain a supported skill target");

        assert!(matches!(
            target.parent,
            AgentParent::Home(".prime/agent/skills")
        ));
    }

    // 【補足】次の 2 テストは skill_release_url() の URL 組み立てを検証する。
    // 安定版は安定版タグ、ナイトリー版はナイトリータグを使い、ファイル名はどちらも
    // `cua-driver-rs-v<v>-skills.tar.gz` になること（リリースワークフローの命名と一致させる必要がある）。
    #[test]
    fn stable_skill_pack_uses_the_stable_release_tag() {
        assert_eq!(
            skill_release_url("0.19.3"),
            "https://github.com/QwenLM/qwen-code/releases/download/\
             cua-driver-rs-v0.19.3/cua-driver-rs-v0.19.3-skills.tar.gz"
        );
    }

    #[test]
    fn nightly_skill_pack_uses_the_nightly_tag_and_compatible_asset_name() {
        assert_eq!(
            skill_release_url("0.19.4-nightly.20260812.3097"),
            "https://github.com/QwenLM/qwen-code/releases/download/\
             nightly-cua-driver-rs-v0.19.4-nightly.20260812.3097/\
             cua-driver-rs-v0.19.4-nightly.20260812.3097-skills.tar.gz"
        );
    }

    /// Build a gzipped tarball with the entries given as
    /// `(path, contents)` pairs. Returns the raw `.tar.gz` bytes.
    ///
    /// パスと内容の組で指定した項目から gzip 圧縮の tar アーカイブを作り、.tar.gz のバイト列をそのまま返す。
    ///
    /// 【補足】ネットワークを使わずに extract_tar_gz() をテストするためのヘルパー。
    /// 各バージョンの配布アーカイブ構成をメモリ上で再現するのに使う。
    fn build_tarball(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut gz_buf = Vec::new();
        {
            let gz = flate2::write::GzEncoder::new(&mut gz_buf, flate2::Compression::default());
            let mut tar = tar::Builder::new(gz);
            for (path, contents) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_size(contents.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                tar.append_data(&mut header, path, &contents[..]).unwrap();
            }
            tar.finish().unwrap();
        }
        gz_buf
    }

    // 【補足】uninstall の所有判定（link_points_to_any）の検証。同じ `cua-driver` という名前でも
    // 管理外（上流 Cua など）のディレクトリを指すリンクは false、管理下を指すリンクだけ true になること。
    // シンボリックリンクを実際に作るので Unix でのみ実行する。
    #[cfg(unix)]
    #[test]
    fn skill_link_ownership_requires_an_exact_managed_target() {
        use std::os::unix::fs::symlink;

        let root = tempdir().unwrap();
        let managed = root.path().join("qwen-skills/cua-driver");
        let foreign = root.path().join("upstream-skills/cua-driver");
        std::fs::create_dir_all(&managed).unwrap();
        std::fs::create_dir_all(&foreign).unwrap();
        let link = root.path().join("cua-driver");

        symlink(&foreign, &link).unwrap();
        assert!(!link_points_to_any(&link, std::slice::from_ref(&managed)));
        std::fs::remove_file(&link).unwrap();

        symlink(&managed, &link).unwrap();
        assert!(link_points_to_any(&link, &[managed]));
    }

    // 【補足】リポジトリの Skills/cua-driver/ にある .md の一覧と SKILL_FILES が完全一致することを確認する。
    // 新しい文書を追加して SKILL_FILES の更新を忘れると、`--from main` で取得されない不具合になるため。
    #[test]
    fn from_main_manifest_matches_canonical_markdown_files() {
        let skill_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../Skills/cua-driver");
        let mut canonical = std::fs::read_dir(&skill_dir)
            .unwrap_or_else(|error| panic!("failed to read {}: {error}", skill_dir.display()))
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().and_then(|extension| extension.to_str()) == Some("md"))
            .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        canonical.sort();

        let mut manifest = SKILL_FILES
            .iter()
            .map(|file| (*file).to_owned())
            .collect::<Vec<_>>();
        manifest.sort();

        assert_eq!(
            manifest, canonical,
            "SKILL_FILES must include every canonical Markdown file"
        );
    }

    // 【補足】ここから 4 つのテストは、スキル文書（エージェントに渡すプロンプト的な文書）の内容検査。
    // 文書の改稿で重要な指示文が消えないよう、必須フレーズの存在（と一部は禁止フレーズの不在）を確認する。
    // このテストは macOS 用文書に、権限ダイアログを出さずに使うための指針
    // （アクセシビリティ（AX）操作のみ、スクリーンショット無効など）が残っていることを確認する。
    #[test]
    fn macos_skill_keeps_ax_only_and_non_prompting_permission_guidance() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let macos = std::fs::read_to_string(crate_dir.join("../../Skills/cua-driver/MACOS.md"))
            .expect("canonical macOS skill must be readable");

        for required in [
            "screen_recording_capturable` is `null",
            "direct_capture_status` is `\"not_checked\"",
            "include_screenshot:false",
            "element-indexed AX actions",
        ] {
            assert!(
                macos.contains(required),
                "macOS skill lost required permission guidance: {required}"
            );
        }
    }

    // 【補足】SKILL.md に、ファイル操作の結果確認の手順（GUI 操作より先にファイルシステムで確認する等）
    // の記述が残っていることを確認する。
    #[test]
    fn bundled_skill_keeps_filesystem_outcome_ladder_and_gui_proof_boundaries() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let skill = std::fs::read_to_string(crate_dir.join("../../Skills/cua-driver/SKILL.md"))
            .expect("canonical skill must be readable");

        for required in [
            "headless filesystem or command capability",
            "perform one batch-safe operation",
            "filesystem rename committed",
            "issue that modified click with",
            "every intended item is selected",
            "source reflects copy-versus-move semantics",
        ] {
            assert!(
                skill.contains(required),
                "skill lost required filesystem outcome guidance: {required}"
            );
        }
    }

    // 【補足】SKILL.md と BROWSER.md に、クリップボード操作の結果確認の指針
    // （clipboard_write / clipboard_read ツールの利用など）が残っていることを確認する。
    #[test]
    fn bundled_skill_keeps_semantic_clipboard_outcome_ladder() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let skill = std::fs::read_to_string(crate_dir.join("../../Skills/cua-driver/SKILL.md"))
            .expect("canonical skill must be readable");
        let browser = std::fs::read_to_string(crate_dir.join("../../Skills/cua-driver/BROWSER.md"))
            .expect("canonical browser skill must be readable");

        for required in [
            "exact value on the system clipboard",
            "`clipboard_write`",
            "`clipboard_read`",
            "passive page-text ref",
        ] {
            assert!(
                skill.contains(required),
                "skill lost required clipboard outcome guidance: {required}"
            );
        }
        for required in [
            "exact page content on the system clipboard",
            "passive headings and text nodes are evidence sources",
            "foreground escalation rules in `SKILL.md`",
        ] {
            assert!(
                browser.contains(required),
                "browser skill lost required clipboard outcome guidance: {required}"
            );
        }
    }

    // 【補足】セッション（操作の文脈を束ねるラベル）と権限（authorization）が別概念として説明されていることを確認する。
    // 必須フレーズの存在に加え、forbidden 配列で「旧仕様の誤った説明」が復活していないことも検査する。
    #[test]
    fn bundled_skill_keeps_sessions_and_authorization_as_separate_concepts() {
        let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let skill = std::fs::read_to_string(crate_dir.join("../../Skills/cua-driver/SKILL.md"))
            .expect("canonical skill must be readable");
        let browser = std::fs::read_to_string(crate_dir.join("../../Skills/cua-driver/BROWSER.md"))
            .expect("canonical browser skill must be readable");

        for required in [
            "Choose the target on each action",
            "transport's implicit session",
            "prefer a short public",
            "pass the same label on every call that accepts it",
            "Passing it once is not sticky",
            "revive a name after",
            "There is no `deescalate_session`",
            "--capability-manifest",
            "--approve-capability-manifest",
            "It can remove tools or typed resources",
            "permission authority. A public session",
        ] {
            assert!(
                skill.contains(required),
                "skill lost required lifecycle/authorization guidance: {required}"
            );
        }
        for forbidden in [
            "one-way session phase",
            "if session policy allows",
            "Pass `session` on the first action",
        ] {
            assert!(
                !skill.contains(forbidden),
                "skill restored stale session-state guidance: {forbidden}"
            );
        }
        for required in [
            "start_session(session?)",
            "optional; can name before acting",
            "prefer a short `session` label",
            "Passing it once is not sticky",
            "one-shot CLI calls use disposable transports",
        ] {
            assert!(
                browser.contains(required),
                "browser skill lost required session guidance: {required}"
            );
        }
    }

    #[test]
    fn extract_flat_tarball_v_0_2_20_plus() {
        // Post-fix shape: one wrapper dir, files directly under it.
        //   cua-driver-rs-v0.2.20-skills/SKILL.md
        //   cua-driver-rs-v0.2.20-skills/WINDOWS.md
        // 修正後は外側のディレクトリが一つで、その直下に SKILL.md や WINDOWS.md を置く。
        // v0.2.20 の例でこの構成を確認する。
        let bytes = build_tarball(&[
            ("cua-driver-rs-v0.2.20-skills/SKILL.md", b"flat-skill"),
            ("cua-driver-rs-v0.2.20-skills/WINDOWS.md", b"flat-win"),
        ]);
        let dest = tempdir().unwrap();
        extract_tar_gz(&bytes, dest.path(), true).unwrap();

        let s = std::fs::read_to_string(dest.path().join("SKILL.md")).unwrap();
        assert_eq!(s, "flat-skill");
        let w = std::fs::read_to_string(dest.path().join("WINDOWS.md")).unwrap();
        assert_eq!(w, "flat-win");
        // No nested wrapper dir created.
        // 余分に入れ子になった外側のディレクトリが作られていないことを確認する。
        assert!(!dest.path().join("cua-driver").exists());
        assert!(!dest.path().join("cua-driver-rs").exists());
    }

    #[test]
    fn extract_legacy_tarball_v_0_2_18_double_wrap_old_name() {
        // v0.2.18 and earlier shape:
        //   cua-driver-rs-v0.2.18-skills/cua-driver-rs/SKILL.md
        // Both wrappers must be stripped or the user ends up with a
        // nested cua-driver-rs/ dir (the bug this fixes).
        // v0.2.18 以前の構成では、バージョン付きのディレクトリ内に
        // さらに cua-driver-rs があり、その下に SKILL.md がある。
        // 両方の階層を外さないと、余分な cua-driver-rs ディレクトリが利用側に残る。
        // ここで修正するのはその問題。
        let bytes = build_tarball(&[
            (
                "cua-driver-rs-v0.2.18-skills/cua-driver-rs/SKILL.md",
                b"legacy-skill",
            ),
            (
                "cua-driver-rs-v0.2.18-skills/cua-driver-rs/WINDOWS.md",
                b"legacy-win",
            ),
        ]);
        let dest = tempdir().unwrap();
        extract_tar_gz(&bytes, dest.path(), true).unwrap();

        let s = std::fs::read_to_string(dest.path().join("SKILL.md")).unwrap();
        assert_eq!(s, "legacy-skill");
        let w = std::fs::read_to_string(dest.path().join("WINDOWS.md")).unwrap();
        assert_eq!(w, "legacy-win");
        assert!(
            !dest.path().join("cua-driver-rs").exists(),
            "nested cua-driver-rs/ dir should have been stripped"
        );
    }

    #[test]
    fn extract_double_wrap_new_name_also_strips() {
        // Interim shape (v0.2.19, briefly): inner dir is `cua-driver/`.
        // 短期間だけ使われた v0.2.19 の構成では、内側のディレクトリ名は cua-driver。
        let bytes = build_tarball(&[(
            "cua-driver-rs-v0.2.19-skills/cua-driver/SKILL.md",
            b"interim-skill",
        )]);
        let dest = tempdir().unwrap();
        extract_tar_gz(&bytes, dest.path(), true).unwrap();
        let s = std::fs::read_to_string(dest.path().join("SKILL.md")).unwrap();
        assert_eq!(s, "interim-skill");
        assert!(!dest.path().join("cua-driver").exists());
    }

    #[test]
    fn extract_preserves_subdirs_inside_pack() {
        // If a future skill pack adds a real subdir (e.g. `examples/`),
        // it must NOT be stripped — only the unambiguous pack-name
        // wrappers are.
        // 将来のスキルパックで examples/ のような本来の
        // サブディレクトリを追加しても、その階層は除いてはならない。
        // 明らかにパック名のラッパーと分かるものだけを除く。
        let bytes = build_tarball(&[("cua-driver-rs-v0.2.20-skills/examples/click.md", b"sample")]);
        let dest = tempdir().unwrap();
        extract_tar_gz(&bytes, dest.path(), true).unwrap();
        let s = std::fs::read_to_string(dest.path().join("examples/click.md")).unwrap();
        assert_eq!(s, "sample");
    }

    #[test]
    fn extract_per_host_filter_drops_other_platform_docs() {
        // The skill pack ships docs for all three platforms but a given
        // host only needs one. all_platforms=false means the other two
        // platform docs get skipped during extraction. README + SKILL +
        // platform-agnostic docs are always kept.
        // スキルパックには3種類の OS の文書を同梱するが、各ホストが必要とするのは対応する1種類だけ。
        // all_platforms が false のときは、展開時に残り二つを省く。
        // README、SKILL、プラットフォーム共通の文書は常に残す。
        let bytes = build_tarball(&[
            ("cua-driver-rs-v0.2.20-skills/README.md", b"r"),
            ("cua-driver-rs-v0.2.20-skills/SKILL.md", b"s"),
            ("cua-driver-rs-v0.2.20-skills/WINDOWS.md", b"w"),
            ("cua-driver-rs-v0.2.20-skills/MACOS.md", b"m"),
            ("cua-driver-rs-v0.2.20-skills/LINUX.md", b"l"),
            ("cua-driver-rs-v0.2.20-skills/RECORDING.md", b"R"),
            ("cua-driver-rs-v0.2.20-skills/BROWSER.md", b"B"),
            ("cua-driver-rs-v0.2.20-skills/EMBEDDING.md", b"E"),
        ]);
        let dest = tempdir().unwrap();
        extract_tar_gz(&bytes, dest.path(), /*all_platforms=*/ false).unwrap();
        // README + SKILL + cross-platform docs ALWAYS present.
        // README、SKILL、プラットフォーム共通の文書は常に含まれる。
        for f in [
            "README.md",
            "SKILL.md",
            "RECORDING.md",
            "BROWSER.md",
            "EMBEDDING.md",
        ] {
            assert!(
                dest.path().join(f).exists(),
                "{f} should be present after per-host extraction"
            );
        }
        // Exactly one platform doc should land — whichever matches this
        // test's compile target. The other two must be absent.
        // 配置する OS 別文書は、このテストのコンパイル対象に対応する一つだけ。
        // 他の二つが存在しないことも確認する。
        #[cfg(target_os = "windows")]
        let expected_present = "WINDOWS.md";
        #[cfg(target_os = "linux")]
        let expected_present = "LINUX.md";
        #[cfg(target_os = "macos")]
        let expected_present = "MACOS.md";
        #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
        let expected_present = "";
        for f in ["WINDOWS.md", "MACOS.md", "LINUX.md"] {
            let exists = dest.path().join(f).exists();
            if f == expected_present {
                assert!(exists, "{f} (host doc) should be present");
            } else if !expected_present.is_empty() {
                assert!(!exists, "{f} (non-host doc) should NOT be present");
            }
        }
    }

    // 【補足】all_platforms=true のときは 3 OS 分の文書がすべて展開されることを確認する
    // （--all-platforms フラグの挙動の検証）。
    #[test]
    fn extract_all_platforms_flag_keeps_every_platform_doc() {
        let bytes = build_tarball(&[
            ("cua-driver-rs-v0.2.20-skills/WINDOWS.md", b"w"),
            ("cua-driver-rs-v0.2.20-skills/MACOS.md", b"m"),
            ("cua-driver-rs-v0.2.20-skills/LINUX.md", b"l"),
        ]);
        let dest = tempdir().unwrap();
        extract_tar_gz(&bytes, dest.path(), /*all_platforms=*/ true).unwrap();
        for f in ["WINDOWS.md", "MACOS.md", "LINUX.md"] {
            assert!(
                dest.path().join(f).exists(),
                "--all-platforms should keep {f}"
            );
        }
    }
}
