#!/usr/bin/env python3
# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0
"""Standard `qwen` CLI guest workload for NIC-less `/verify-pr` microVMs.

Launched inside the microVM by `verify-pr-vm-guest-runner.py` after the
manifest, bundle, entropy, isolation checks, git workspace materialization,
and loopback `model-bridge` have already succeeded.

Responsibilities (all fail-closed):
  1. Read manifest + environment, validate loopback model coordinates and CLI.
  2. Write read-only `$QWEN_VERIFY_CONTEXT` (`pr.json` + optional
     `previous-report.md`) from whitelisted `manifest.prContext`.
  3. Base-pin `.qwen/` inside the workspace from `baseRefOid` via hardened
     `git archive` (removing any PR-branch `.qwen/` even when base has none).
  4. Prepare fresh `agent-home/.qwen/settings.json` + `scratch/` and drop guest
     root privileges to `node` when running as UID 0 (keeping `inputs/`,
     `artifacts/`, `verify-context/`, and `.qwen/` protected from PR code).
  5. Run the released `qwen` CLI against the loopback model proxy in a stripped
     credential-free environment under a bounded process-group timeout.
  6. Filter and sanitize produced artifacts against the bounded host collector
     allowlist (`report.md`, `verdict.txt`, `assertions.json`, `mutations.json`,
     `comment.md`, valid PNG `evidence/<NN>-<kebab>.png`, `logs/<flat>.*`),
     validate triad invariants, and fall back to a `verify-pr-check`-compliant
     `inconclusive` report on agent failure or malformed output.
"""
# 日本語（上の docstring の訳）
# NIC（ネットワークカード）を持たない `/verify-pr` 用 microVM のための、標準 `qwen` CLI を
# 使うゲストワークロード。
#
# manifest・bundle・entropy の取得、隔離チェック、git ワークスペースの展開、ループバックの
# `model-bridge` 起動がすべて成功した後に、microVM 内で `verify-pr-vm-guest-runner.py` から起動される。
#
# 責務（いずれも失敗時は安全側に倒す fail-closed）:
#   1. manifest と環境変数を読み、ループバックのモデル接続情報と CLI を検証する。
#   2. 許可リストで絞った `manifest.prContext` から、読み取り専用の `$QWEN_VERIFY_CONTEXT`
#      （`pr.json` と任意の `previous-report.md`）を書き出す。
#   3. ワークスペース内の `.qwen/` を、堅牢化した `git archive` で `baseRefOid` 時点の内容に
#      固定する（base 側に `.qwen/` が無くても、PR ブランチ側の `.qwen/` は必ず削除する）。
#   4. 新しい `agent-home/.qwen/settings.json` と `scratch/` を用意し、UID 0 で動いている場合は
#      ゲストの root 権限を捨てて `node` ユーザーになる（`inputs/`、`artifacts/`、
#      `verify-context/`、`.qwen/` は PR のコードから保護したまま）。
#   5. 認証情報を取り除いた環境で、リリース版の `qwen` CLI をループバックのモデルプロキシに向けて
#      実行する。プロセスグループ単位のタイムアウトで実行時間を制限する。
#   6. 生成された成果物を、ホスト側コレクターの許可リスト（`report.md`、`verdict.txt`、
#      `assertions.json`、`mutations.json`、`comment.md`、正しい PNG の
#      `evidence/<NN>-<kebab>.png`、`logs/<flat>.*`）で絞り込み・無害化し、3 点セット（triad）の
#      整合性を検証する。エージェントが失敗した場合や出力が不正な場合は、`verify-pr-check` に
#      準拠した `inconclusive`（判定不能）レポートで代替する。
#
# 【補足】このファイルの役割:
#   VM 内で実際に「AI エージェント（qwen CLI）に PR を検証させる」部分。前段の
#   scripts/verify-pr-vm-guest-runner.py が入力取得と隔離チェックを済ませた後、本スクリプトを
#   子プロセスとして起動し、終了コードと artifacts ディレクトリを受け取ってホストへアップロードする。
#   ホスト側では scripts/verify-pr-vm-collector.mjs が成果物を受け取り、
#   scripts/verify-pr-check.mjs がレポートの構造を検証する。本スクリプトの各チェックはそれらと
#   同じ規則に合わせてあり、ここで弾かないとホスト側でラウンド全体が失敗扱いになる。
#   設計上の重要点は「PR のコードは信用しない」こと。PR が .qwen/ のスキルやフックを差し替えたり、
#   成果物にトークンを埋め込んで持ち出したりできないよう、多重の防御を入れている。
#   テスト: scripts/tests/verify-pr-vm-guest-workload.test.js

import hashlib
import io
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tarfile
import time
import urllib.parse
import zlib

# 【補足】workload-summary.json に書くスキーマ識別子と、モデル ID・コミット ID の形式チェック用正規表現。
SCHEMA_VERSION = "verify-pr-guest-workload-v1"
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$")
OID_RE = re.compile(r"^[0-9a-f]{40}$")
# 【補足】エージェントが出力してよい最上位ファイル名（コレクターの許可リストと一致させる）。
TOP_LEVEL_CONTRACTED = (
    "verdict.txt",
    "assertions.json",
    "report.md",
    "comment.md",
    "mutations.json",
)
TOP_LEVEL_ALLOWED = frozenset(TOP_LEVEL_CONTRACTED)
# 【補足】成果物中に見つかったラウンド用トークンを置き換える伏せ字。
REDACTED_TOKEN_PLACEHOLDER = "<redacted-round-token>"
# 【補足】境界（隔離の証明）を表すファイル名。これらはホスト側が VM 終了後に自ら記録するもので、
# VM 内のエージェントが書いたものは偽装の恐れがあるため収集しない。
AUTHORITY_FILENAMES = frozenset(
    {"boundary.json", "boundary-gate.json", "execution-record.json"}
)
# 【補足】証拠画像は "01-login-page.png" のような連番+ケバブケース名、ログは
# サブディレクトリを持たない平坦な名前で拡張子 .log/.txt/.json のみ許可する。
EVIDENCE_PNG_RE = re.compile(r"^[0-9]{2}-[a-z0-9][a-z0-9-]{0,61}\.png$")
LOG_FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}\.(?:log|txt|json)$")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
# Only pixel/rendering chunks are preserved in evidence PNGs; text/metadata
# ancillary chunks (tEXt, zTXt, iTXt, iCCP, private chunks) and post-IEND
# trailing bytes are stripped so per-round tokens cannot leak via screenshots.
# 証拠用の PNG に残すのは画素と描画に必要なチャンクだけとする。テキストやメタデータの補助
# チャンク（tEXt、zTXt、iTXt、iCCP、非公開チャンク）と IEND 後の余分なバイトを取り除き、
# スクリーンショット経由で各ラウンドのトークンが漏れるのを防ぐ。
PNG_SAFE_CHUNKS = frozenset(
    {
        b"IHDR",
        b"PLTE",
        b"IDAT",
        b"IEND",
        b"tRNS",
        b"gAMA",
        b"cHRM",
        b"sRGB",
        b"sBIT",
        b"bKGD",
        b"pHYs",
    }
)
# 【補足】verdict.txt に書ける判定値と、失敗の帰属先（PR 自体／環境／検証ハーネス）。
VALID_VERDICTS = frozenset({"merge-ready", "findings", "blocked", "inconclusive"})
VALID_ATTRIBUTIONS = frozenset({"pr", "environment", "harness"})

# 【補足】既定の上限値。エージェント実行は 540 秒、収集ファイルは最大 32 個・1 ファイル 2MiB・
# 合計 20MiB、エージェントのログは末尾 256KiB まで。ホスト側コレクターの上限に合わせている。
DEFAULT_AGENT_TIMEOUT_SECONDS = 540
DEFAULT_MAX_COLLECTOR_FILES = 32
DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024
DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024
DEFAULT_MAX_AGENT_LOG_BYTES = 256 * 1024

# 【補足】ANSI エスケープシーケンス（端末の色付けやカーソル移動）を除去する正規表現。
# OSC（\x1b]...）、CSI（\x1b[...）、単発の ESC シーケンスの 3 種類。
ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
ANSI_CSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
ANSI_SINGLE_RE = re.compile(r"\x1b[@-Z\\-_]")
# 【補足】PR のコードが用意したリポジトリ設定で任意コマンドを実行されないよう、git 実行時に
# 付ける設定上書き。フック・fsmonitor・認証ヘルパー・LFS フィルターなど、git が外部コマンドを
# 起動しうる設定をすべて無効化する。
HARDENED_GIT_FLAGS = (
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "credential.helper=",
    "-c",
    "core.excludesFile=",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "filter.lfs.process=",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.clean=",
)


def sanitize_collector_text(text):
    """Strips ANSI escape sequences and collector-disallowed control bytes.

    Matches `hasDisallowedControlByte` in `scripts/verify-pr-vm-collector.mjs`:
    keeps TAB (9), LF (10), CR (13), and printable/UTF-8 bytes >= 32 excluding
    DEL (127).
    """
    # 日本語（上の docstring の訳）
    # ANSI エスケープシーケンスと、コレクターが許可しない制御バイトを取り除く。
    # `scripts/verify-pr-vm-collector.mjs` の `hasDisallowedControlByte` と同じ規則で、
    # TAB（9）、LF（10）、CR（13）と、DEL（127）を除く 32 以上の印字可能文字／UTF-8 を残す。
    # 【補足】戻り値は (除去後の文字列, 変更があったか) のタプル。
    cleaned = ANSI_OSC_RE.sub("", text)
    cleaned = ANSI_CSI_RE.sub("", cleaned)
    cleaned = ANSI_SINGLE_RE.sub("", cleaned)
    chars = []
    for ch in cleaned:
        code = ord(ch)
        if code == 127 or (code < 32 and code not in (9, 10, 13)):
            continue
        chars.append(ch)
    result = "".join(chars)
    return result, (result != text)


# 【補足】git を実行するための最小限の環境変数。システム／グローバルの git 設定を読まない
# （GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL=/dev/null）ようにし、対話プロンプトも無効にする。
def _git_env(home_dir):
    return {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(home_dir),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }


def _safe_remove_path(path):
    """Removes a file, symlink, or directory tree without following symlinks."""
    # 日本語: ファイル・シンボリックリンク・ディレクトリツリーを、リンクをたどらずに削除する。
    # 【補足】lstat で判定するので、リンクは「リンク自体」だけが消え、リンク先は消えない。
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
        shutil.rmtree(path)
    else:
        os.unlink(path)


def pin_base_qwen_dir(repo_dir, base_oid, home_dir):
    """Replaces `<repo>/.qwen` with the `base_oid` copy via `git archive`.

    If `base_oid` has no `.qwen` tree, any PR-branch `.qwen` is still removed
    so a PR cannot inject custom skills or hooks.
    """
    # 日本語（上の docstring の訳）
    # `<repo>/.qwen` を `git archive` で取り出した `base_oid` 時点のものに置き換える。
    # `base_oid` に `.qwen` ツリーが無い場合でも、PR ブランチ側の `.qwen` は削除する。
    # こうして PR が独自のスキルやフックを注入できないようにする。
    # 【補足】処理の流れ:
    #   1. 既存の .qwen を削除する（PR 側の内容を残さない）。
    #   2. `git cat-file -e <base>:.qwen` で base に .qwen があるか確認。無ければ終了。
    #   3. `git archive` で .qwen を tar として取得し、メモリ上で 1 エントリずつ検証しながら展開する。
    #      パスが .qwen の外へ出る（".." や絶対パス、外を指すシンボリックリンク）エントリは拒否する
    #      （いわゆる tar のパストラバーサル対策）。
    #   4. verify-pr スキル（SKILL.md）の SHA-256 先頭 12 桁を記録する（レポートのフッターに使う）。
    if not OID_RE.fullmatch(base_oid):
        raise RuntimeError("base_oid must be a 40-char lowercase hex commit OID")
    repo_path = Path(repo_dir).resolve()
    qwen_target = repo_path / ".qwen"
    _safe_remove_path(qwen_target)

    env = _git_env(home_dir)
    probe = subprocess.run(
        ["git", *HARDENED_GIT_FLAGS, "-C", str(repo_path), "cat-file", "-e", f"{base_oid}:.qwen"],
        env=env,
        capture_output=True,
        timeout=30,
    )
    if probe.returncode != 0:
        return {"pinned": False, "baseQwenPresent": False, "skillSha256": None}

    archive = subprocess.run(
        [
            "git",
            *HARDENED_GIT_FLAGS,
            "-C",
            str(repo_path),
            "archive",
            "--format=tar",
            base_oid,
            "--",
            ".qwen",
        ],
        env=env,
        capture_output=True,
        timeout=60,
    )
    if archive.returncode != 0:
        raise RuntimeError(
            f"git archive base .qwen failed (rc={archive.returncode}): "
            f"{archive.stderr.decode('utf-8', errors='replace').strip()}"
        )

    qwen_root_resolved = (repo_path / ".qwen").resolve()
    with tarfile.open(fileobj=io.BytesIO(archive.stdout), mode="r:") as tf:
        for member in tf.getmembers():
            raw_name = member.name
            while raw_name.startswith("./"):
                raw_name = raw_name[2:]
            if raw_name == "":
                continue
            parts = Path(raw_name).parts
            if (
                not parts
                or parts[0] != ".qwen"
                or any(p in ("", ".", "..") for p in parts)
                or raw_name.startswith("/")
            ):
                raise RuntimeError(f"unsafe path in base .qwen archive: {member.name!r}")
            dest = (repo_path / Path(*parts)).resolve()
            if dest != qwen_root_resolved and qwen_root_resolved not in dest.parents:
                raise RuntimeError(f"archive member escaped .qwen root: {member.name!r}")
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                extracted = tf.extractfile(member)
                if extracted is None:
                    raise RuntimeError(f"failed to extract file {member.name!r}")
                with extracted:
                    data = extracted.read()
                dest.write_bytes(data)
                os.chmod(dest, 0o755 if (member.mode & 0o111) else 0o644)
            elif member.issym():
                link_target = member.linkname
                if os.path.isabs(link_target):
                    raise RuntimeError(f"absolute symlink rejected in .qwen: {member.name!r}")
                resolved_link = (dest.parent / link_target).resolve()
                if (
                    resolved_link != qwen_root_resolved
                    and qwen_root_resolved not in resolved_link.parents
                ):
                    raise RuntimeError(f"escaping symlink rejected in .qwen: {member.name!r}")
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.symlink(link_target, dest)
            else:
                raise RuntimeError(
                    f"unsupported tar entry type in base .qwen archive: {member.name!r}"
                )

    skill_sha = None
    skill_path = repo_path / ".qwen" / "skills" / "verify-pr" / "SKILL.md"
    try:
        st = os.lstat(skill_path)
        if stat.S_ISREG(st.st_mode):
            skill_sha = hashlib.sha256(skill_path.read_bytes()).hexdigest()[:12]
    except FileNotFoundError:
        skill_sha = None

    return {"pinned": True, "baseQwenPresent": True, "skillSha256": skill_sha}


# 【補足】エージェントが読む PR メタデータを context_dir に書き出す。pr.json には
# repo・番号・base/head の OID と、prContext のうち許可されたキー（title/body/author/commits）だけを入れる。
# 前回の検証レポートがあれば previous-report.md として保存し、再検証ラウンドの材料にする。
def write_verify_context_files(context_dir, manifest):
    """Writes read-only `pr.json` and optional `previous-report.md`."""
    # 日本語: 読み取り専用の `pr.json` と、任意の `previous-report.md` を書き出す。
    ctx_dir = Path(context_dir)
    ctx_dir.mkdir(parents=True, exist_ok=True)
    pr_ctx = manifest.get("prContext")
    if not isinstance(pr_ctx, dict):
        pr_ctx = {}

    payload = {
        "repo": manifest.get("repo") or "",
        "number": pr_ctx.get("number", manifest.get("prNumber")),
        "baseRefOid": manifest["baseRefOid"],
        "headRefOid": manifest["headRefOid"],
    }
    for key in ("title", "body", "author", "commits"):
        if key in pr_ctx:
            payload[key] = pr_ctx[key]

    pr_json_path = ctx_dir / "pr.json"
    pr_json_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    prev_path = None
    prev_report = pr_ctx.get("previousReport")
    if isinstance(prev_report, str) and prev_report.strip():
        prev_path = ctx_dir / "previous-report.md"
        prev_path.write_text(prev_report, encoding="utf-8")

    return pr_json_path, prev_path


# 【補足】エージェント専用の設定ファイルを作る。OpenAI 互換の認証方式で、モデルの接続先
# （baseUrl）をループバックのモデルプロキシ（127.0.0.1）に向ける。API キーは設定ファイルに
# 書かず、envKey で指定した環境変数 OPENAI_API_KEY から読ませる。
def write_agent_settings(agent_home, *, model, base_url):
    """Writes isolated `$QWEN_HOME/settings.json` pointing at the loopback proxy."""
    # 日本語: 隔離された `$QWEN_HOME/settings.json` を、ループバックのプロキシを指すように書き出す。
    qwen_home = Path(agent_home) / ".qwen"
    qwen_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    settings = {
        "security": {"auth": {"selectedType": "openai"}},
        "model": {"name": model},
        "modelProviders": {
            "openai": [
                {
                    "id": model,
                    "envKey": "OPENAI_API_KEY",
                    "baseUrl": base_url,
                }
            ]
        },
    }
    settings_path = qwen_home / "settings.json"
    settings_path.write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
    return qwen_home, settings_path


# 【補足】ツリー全体の所有者を変更する（lchown なのでリンク自体の所有者を変え、リンク先は触らない）。
# skip_paths に含まれるディレクトリ（.qwen など）は所有者を変えず、配下にも降りない。
# os.walk の dirnames を書き換えると、走査対象のサブディレクトリを絞り込める（Python の慣用句）。
def _chown_tree(root_path, uid, gid, *, skip_paths=()):
    skip_real = {os.path.realpath(str(p)) for p in skip_paths}
    root_str = str(root_path)
    if os.path.realpath(root_str) in skip_real:
        return
    os.lchown(root_str, uid, gid)
    for dirpath, dirnames, filenames in os.walk(root_str, followlinks=False):
        kept_dirs = []
        for d in dirnames:
            full = os.path.join(dirpath, d)
            if os.path.realpath(full) in skip_real:
                continue
            os.lchown(full, uid, gid)
            kept_dirs.append(d)
        dirnames[:] = kept_dirs
        for f in filenames:
            os.lchown(os.path.join(dirpath, f), uid, gid)


# 【補足】ツリーを読み取り専用にする（ディレクトリは 0555、ファイルは実行ビットの有無で 0555/0444）。
# root 権限を捨てたエージェントに PR メタデータや .qwen を書き換えさせないため。
def _chmod_readonly_tree(root_path):
    try:
        root_st = os.lstat(root_path)
    except FileNotFoundError:
        return
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        return
    for dirpath, dirnames, filenames in os.walk(str(root_path), followlinks=False):
        os.chmod(dirpath, 0o555)
        for f in filenames:
            full = os.path.join(dirpath, f)
            st = os.lstat(full)
            if stat.S_ISREG(st.st_mode):
                os.chmod(full, 0o555 if (st.st_mode & 0o111) else 0o444)


def ensure_traverse_ancestors(target_dir):
    """Adds execute-only (`o+x`, never read/write) on `target_dir` and any
    restrictive ancestor directories up to `/` so a dropped-privilege non-root
    agent can traverse into its chowned subdirectories under `0700 /work`.
    """
    # 日本語（上の docstring の訳）
    # `target_dir` とその上位の制限の厳しいディレクトリ（`/` まで）に、実行権限だけ（`o+x`。
    # 読み書きは決して付けない）を追加する。これにより、権限を落とした root 以外のエージェントが、
    # `0700 /work` の下にある自分用に chown されたサブディレクトリまでたどり着けるようになる。
    cur = Path(target_dir).resolve()
    while True:
        try:
            st = os.stat(cur)
        except OSError:
            break
        if (st.st_mode & 0o001) == 0:
            os.chmod(cur, stat.S_IMODE(st.st_mode) | 0o001)
        if cur.parent == cur:
            break
        cur = cur.parent


def resolve_drop_user():
    """Returns `(pw_name, uid, gid)` when running as guest root with a non-root user."""
    # 日本語: ゲスト内で root として動作中で、root 以外の切り替え先ユーザーがある場合に
    # `(pw_name, uid, gid)` を返す。
    # 【補足】None を返す（権限を落とさない）条件: 既に root でない / QWEN_VERIFY_KEEP_ROOT=1 /
    # ユーザーが存在しない / そのユーザーの UID が 0。
    if os.geteuid() != 0:
        return None
    if os.environ.get("QWEN_VERIFY_KEEP_ROOT") == "1":
        return None
    username = os.environ.get("QWEN_VERIFY_AGENT_USER", "node").strip()
    if not username:
        return None
    try:
        pw = pwd.getpwnam(username)
    except KeyError:
        return None
    if pw.pw_uid == 0:
        return None
    return (pw.pw_name, pw.pw_uid, pw.pw_gid)


def _is_regular_file_nofollow(path):
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode)


# 【補足】リンクをたどらず（O_NOFOLLOW）、ブロックせず（O_NONBLOCK。FIFO などで固まらないため）
# 通常ファイルを開き、max_bytes までだけ読む。戻り値は (データ, None) または (None, エラー理由)。
# サイズ確認後にファイルが伸びても、max_bytes+1 まで読んで超過を検出する。
def _read_regular_bytes_nofollow(path, max_bytes):
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    fd = os.open(str(path), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None, "non-regular"
        if st.st_size > max_bytes:
            return None, f"too-large:{st.st_size}>{max_bytes}"
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            data = fp.read(max_bytes + 1)
            if len(data) > max_bytes:
                return None, f"too-large:>{max_bytes}"
            return data, None
    finally:
        if fd >= 0:
            os.close(fd)


def find_agent_round_dir(repo_dir, output_dir=None):
    """Finds the newest non-symlink `<repo>/tmp/*-verify-*` dir carrying results."""
    # 日本語: `<repo>/tmp/*-verify-*` のうち、結果を含む最新の（シンボリックリンクでない）ディレクトリを探す。
    # 【補足】verify-pr スキルは成果物を `<workspace>/tmp/pr<番号>-verify-<時刻>/` に書く約束になっている。
    # verdict.txt か report.md を含む候補を更新時刻の新しい順に選び、無ければ output_dir
    # （QWEN_VERIFY_OUTPUT_DIR として渡した場所）を見る。どちらも無ければ None。
    candidates = []
    tmp_dir = Path(repo_dir) / "tmp"
    try:
        tmp_st = os.lstat(tmp_dir)
    except FileNotFoundError:
        tmp_st = None
    if tmp_st is not None and stat.S_ISDIR(tmp_st.st_mode) and not stat.S_ISLNK(tmp_st.st_mode):
        tmp_entries, _ = _bounded_scandir(tmp_dir)
        for entry in tmp_entries:
            if "-verify-" not in entry.name:
                continue
            try:
                est = os.lstat(entry.path)
            except OSError:
                continue
            if not stat.S_ISDIR(est.st_mode) or stat.S_ISLNK(est.st_mode):
                continue
            p = Path(entry.path)
            if _is_regular_file_nofollow(p / "verdict.txt") or _is_regular_file_nofollow(
                p / "report.md"
            ):
                candidates.append((est.st_mtime_ns, p))
    if candidates:
        candidates.sort(key=lambda item: item[0], reverse=True)
        return candidates[0][1]

    if output_dir is not None:
        out_p = Path(output_dir)
        try:
            ost = os.lstat(out_p)
        except OSError:
            ost = None
        if ost is not None and stat.S_ISDIR(ost.st_mode) and not stat.S_ISLNK(ost.st_mode):
            if _is_regular_file_nofollow(out_p / "verdict.txt") or _is_regular_file_nofollow(
                out_p / "report.md"
            ):
                return out_p
    return None


def validate_collected_triad(artifacts_dir):
    """Validates `report.md`, `verdict.txt`, and `assertions.json` against
    `scripts/verify-pr-check.mjs` structural invariants.
    """
    # 日本語: `report.md`、`verdict.txt`、`assertions.json` を、`scripts/verify-pr-check.mjs` の
    # 構造上の不変条件に照らして検証する。
    # 【補足】検証内容（エラーメッセージのリストを返し、空なら合格）:
    #   - 3 ファイルが存在し空でないこと、verdict が VALID_VERDICTS のいずれかであること。
    #   - assertions.json の pass/fail/total が非負整数で total = pass + fail かつ total > 0。
    #   - merge-ready なのに fail > 0 は矛盾。failures の件数は fail と一致し、各要素に id と attribution が必要。
    #   - findings/blocked の判定なら、少なくとも 1 つは PR 起因（attribution="pr"）の失敗が必要。
    #   - mutations.json があれば coverageClaim 文字列と rows 配列を持つこと。
    art = Path(artifacts_dir)
    errors = []

    report_path = art / "report.md"
    verdict_path = art / "verdict.txt"
    assertions_path = art / "assertions.json"

    for name, path in (
        ("report.md", report_path),
        ("verdict.txt", verdict_path),
        ("assertions.json", assertions_path),
    ):
        if not _is_regular_file_nofollow(path):
            errors.append(f"{name} is missing")
        elif path.read_text(encoding="utf-8", errors="replace").strip() == "":
            errors.append(f"{name} is empty")

    verdict = None
    if _is_regular_file_nofollow(verdict_path):
        raw_v = verdict_path.read_text(encoding="utf-8", errors="replace").strip()
        if raw_v in VALID_VERDICTS:
            verdict = raw_v
        elif raw_v:
            errors.append(f"invalid verdict.txt value: {raw_v!r}")

    if _is_regular_file_nofollow(assertions_path):
        raw_a = assertions_path.read_text(encoding="utf-8", errors="replace").strip()
        if raw_a:
            try:
                parsed = json.loads(raw_a)
            except json.JSONDecodeError:
                errors.append("assertions.json is not valid JSON")
                parsed = None
            if parsed is not None:
                if not isinstance(parsed, dict):
                    errors.append("assertions.json must be a JSON object")
                else:
                    # 【補足】Python では bool が int のサブクラスなので、True/False を数値として通さないよう明示的に除外する。
                    def is_nonneg_int(val):
                        return isinstance(val, int) and not isinstance(val, bool) and val >= 0

                    p_val = parsed.get("pass")
                    f_val = parsed.get("fail")
                    t_val = parsed.get("total")
                    if not (
                        is_nonneg_int(p_val)
                        and is_nonneg_int(f_val)
                        and is_nonneg_int(t_val)
                    ):
                        errors.append(
                            "assertions.json pass/fail/total must be non-negative integers"
                        )
                    elif t_val == 0:
                        errors.append("assertions.json total must be > 0")
                    elif t_val != p_val + f_val:
                        errors.append(
                            f"assertions.json total {t_val} != pass {p_val} + fail {f_val}"
                        )
                    else:
                        if verdict == "merge-ready" and f_val > 0:
                            errors.append(
                                f"merge-ready contradicts fail={f_val}"
                            )
                        failures = parsed.get("failures")
                        if failures is not None:
                            if not isinstance(failures, list):
                                errors.append("assertions.json failures must be a list")
                            elif len(failures) != f_val:
                                errors.append(
                                    f"assertions.json failures len {len(failures)} != fail {f_val}"
                                )
                            else:
                                attrs = []
                                for entry in failures:
                                    if (
                                        not isinstance(entry, dict)
                                        or not isinstance(entry.get("id"), str)
                                        or not entry["id"].strip()
                                        or entry.get("attribution") not in VALID_ATTRIBUTIONS
                                    ):
                                        errors.append(
                                            "assertions.json failures entry missing valid id/attribution"
                                        )
                                        attrs = None
                                        break
                                    attrs.append(entry["attribution"])
                                if (
                                    attrs is not None
                                    and f_val > 0
                                    and verdict in ("findings", "blocked")
                                    and "pr" not in attrs
                                ):
                                    errors.append(
                                        f"{verdict} has no PR-attributed failure"
                                    )
    mutations_path = art / "mutations.json"
    if _is_regular_file_nofollow(mutations_path):
        raw_m = mutations_path.read_text(encoding="utf-8", errors="replace").strip()
        if not raw_m:
            errors.append("mutations.json is empty")
        else:
            try:
                parsed_m = json.loads(raw_m)
            except json.JSONDecodeError:
                errors.append("mutations.json is not valid JSON")
                parsed_m = None
            if parsed_m is not None:
                if not isinstance(parsed_m, dict):
                    errors.append("mutations.json must be a JSON object")
                else:
                    claim = parsed_m.get("coverageClaim")
                    rows = parsed_m.get("rows")
                    if not isinstance(claim, str) or not claim.strip():
                        errors.append(
                            "mutations.json must include a non-empty coverageClaim string"
                        )
                    if not isinstance(rows, list):
                        errors.append("mutations.json must include a rows array")
    return errors


def collect_round_tokens(manifest, env=None):
    """Collects per-round bearer/path tokens that must never appear in collected artifacts."""
    # 日本語: 収集する成果物に決して含まれてはならない、ラウンドごとの bearer トークン／パス内トークンを集める。
    # 【補足】対象は manifest の modelProxy/depGateway のトークン、環境変数 OPENAI_API_KEY、
    # 依存ゲートウェイ URL の "/t/<token>" 部分。4 文字未満の値は誤爆（無関係な文字列の伏せ字化）を
    # 避けるため対象外。長い順に並べるのは、短いトークンが長いトークンの一部だった場合に先に長い方を
    # 置換して取りこぼしを防ぐため。
    tokens = []
    if isinstance(manifest, dict):
        for section in ("modelProxy", "depGateway"):
            sub = manifest.get(section)
            if isinstance(sub, dict):
                tok = sub.get("token")
                if isinstance(tok, str) and tok.strip():
                    tokens.append(tok.strip())
    source_env = env if env is not None else os.environ
    api_key = (source_env.get("OPENAI_API_KEY") or "").strip()
    if api_key:
        tokens.append(api_key)
    dep_url = (source_env.get("QWEN_VERIFY_DEP_GATEWAY_URL") or "").strip()
    m = re.search(r"/t/([^/\s?#]+)", dep_url)
    if m and m.group(1):
        tokens.append(m.group(1))
    # Deduplicate and include URL-encoded forms, sorted longest-first.
    # 重複を除き、URL エンコードした表記も含めて長い順に並べる。
    expanded = set()
    for tok in tokens:
        if len(tok) >= 4:
            expanded.add(tok)
            encoded = urllib.parse.quote(tok, safe="")
            if encoded:
                expanded.add(encoded)
    return tuple(sorted(expanded, key=len, reverse=True))


def sanitize_png_evidence(data, redact_tokens=()):
    """Validates PNG structure/CRC32, strips ancillary metadata chunks (tEXt,
    zTXt, iTXt, iCCP, private chunks) and post-IEND trailing bytes, and refuses
    any PNG whose remaining bytes still contain a per-round token.
    """
    # 日本語（上の docstring の訳）
    # PNG の構造と CRC32 を検証し、補助的なメタデータチャンク（tEXt、zTXt、iTXt、iCCP、非公開チャンク）
    # と IEND 以降の余分なバイトを取り除く。残ったバイト列にラウンドごとのトークンがまだ含まれる
    # PNG は拒否する。
    # 【補足】PNG はシグネチャの後に「長さ 4B + 種別 4B + データ + CRC 4B」のチャンクが並ぶ形式。
    # 先頭が IHDR、IDAT が 1 つ以上、IEND で終わることを確認する。
    # 戻り値: (無害化後のバイト列 または None, エラー理由 または None, 変更があったか)
    if not data.startswith(PNG_MAGIC):
        return None, "invalid-png-magic", False
    pos = len(PNG_MAGIC)
    total = len(data)
    kept = []
    changed = False
    saw_ihdr = False
    saw_idat = False
    saw_iend = False

    while pos < total:
        if pos + 12 > total:
            return None, "invalid-png-truncated", False
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        chunk_end = pos + 12 + length
        if chunk_end > total:
            return None, "invalid-png-chunk-overflow", False
        cdata = data[pos + 8 : pos + 8 + length]
        declared_crc = struct.unpack(">I", data[pos + 8 + length : chunk_end])[0]
        computed_crc = zlib.crc32(ctype + cdata) & 0xFFFFFFFF
        if declared_crc != computed_crc:
            return None, "invalid-png-crc", False

        if not saw_ihdr:
            if ctype != b"IHDR":
                return None, "invalid-png-missing-ihdr", False
            if length != 13:
                return None, "invalid-png-bad-ihdr", False
            saw_ihdr = True
        elif ctype == b"IHDR":
            return None, "invalid-png-duplicate-ihdr", False
        if ctype == b"IDAT":
            saw_idat = True
        if ctype == b"IEND":
            if length != 0:
                return None, "invalid-png-bad-iend", False
            kept.append(data[pos:chunk_end])
            saw_iend = True
            if chunk_end < total:
                changed = True
            break
        if ctype in PNG_SAFE_CHUNKS:
            kept.append(data[pos:chunk_end])
        else:
            changed = True
        pos = chunk_end

    if not (saw_ihdr and saw_idat and saw_iend):
        return None, "invalid-png-structure", False

    out_bytes = PNG_MAGIC + b"".join(kept)
    for tok in redact_tokens:
        if tok and tok.encode("utf-8") in out_bytes:
            return None, "token-in-png-refused", False
    return out_bytes, None, changed


def redact_round_tokens(text, redact_tokens=()):
    """Scrubs all per-round model/dependency tokens from collected text/logs."""
    # 日本語: 収集したテキスト／ログから、ラウンドごとのモデル／依存ゲートウェイ用トークンをすべて伏せ字にする。
    if not text or not redact_tokens:
        return text, False
    out = text
    for tok in redact_tokens:
        if tok and tok in out:
            out = out.replace(tok, REDACTED_TOKEN_PLACEHOLDER)
    return out, (out != text)


# 【補足】ログファイルの末尾 max_bytes を読み、ANSI/制御文字除去とトークン伏せ字化をしたうえで返す。
# 切り詰めた場合は先頭に "[truncated to last ...]" の注記を付け、全体が max_bytes に収まるようにする。
def _read_tail_sanitized(file_path, max_bytes, redact_tokens=()):
    if not file_path or not _is_regular_file_nofollow(file_path):
        return None
    size = os.lstat(file_path).st_size
    if size == 0:
        return None
    # Read an extra 256-byte overlap before redacting so a per-round token
    # straddling the truncation boundary is still redacted cleanly.
    # 出力を伏せ字にする前に、切り詰める境界の先まで 256 バイト余分に読む。
    # ラウンドのトークンがその境界をまたいでも全体を伏せられるようにする。
    overlap = 256
    with open(file_path, "rb") as fp:
        truncated = size > max_bytes
        if truncated:
            seek_pos = max(0, size - (max_bytes + overlap))
            fp.seek(seek_pos)
            raw = fp.read(max_bytes + overlap)
        else:
            raw = fp.read(max_bytes)
    text = raw.decode("utf-8", errors="replace")
    cleaned, _ = sanitize_collector_text(text)
    cleaned, _ = redact_round_tokens(cleaned, redact_tokens)
    if truncated:
        prefix = f"[truncated to last {max_bytes} bytes of {size} bytes]\n"
        budget = max_bytes - len(prefix.encode("utf-8"))
        encoded = cleaned.encode("utf-8")
        if len(encoded) > budget:
            cleaned = encoded[-budget:].decode("utf-8", errors="ignore")
        cleaned = prefix + cleaned
    return cleaned


# 【補足】1 ディレクトリから読むエントリ数の上限と、ログに残す破棄ファイル名の上限。
# PR が大量のファイルを作って収集処理を遅らせる（DoS）ことを防ぐ。
MAX_SCANDIR_ENTRIES = 512
MAX_LOGGED_DROPPED = 128


# 【補足】上限付きの scandir。MAX_SCANDIR_ENTRIES 件で打ち切り、名前順に並べて返す。
# 戻り値の truncated は打ち切ったかどうか。
def _bounded_scandir(dir_path):
    entries = []
    truncated = False
    with os.scandir(dir_path) as it:
        for entry in it:
            if len(entries) >= MAX_SCANDIR_ENTRIES:
                truncated = True
                break
            entries.append(entry)
    entries.sort(key=lambda e: e.name)
    return entries, truncated


def collect_and_sanitize_artifacts(
    source_dir,
    artifacts_dir,
    *,
    reserved_log_slots=2,
    max_files=DEFAULT_MAX_COLLECTOR_FILES,
    max_file_bytes=DEFAULT_MAX_FILE_BYTES,
    max_total_bytes=DEFAULT_MAX_TOTAL_BYTES,
    redact_tokens=(),
):
    """Copies collector-allowed regular files from `source_dir` into
    `artifacts_dir`, stripping ANSI/control bytes, scrubbing per-round tokens,
    and refusing symlinks or host authority filenames.
    """
    # 日本語（上の docstring の訳）
    # コレクターが許可する通常ファイルを `source_dir` から `artifacts_dir` へコピーする。その際、
    # ANSI／制御バイトを除去し、ラウンドごとのトークンを伏せ字にし、シンボリックリンクとホストの
    # 権威ファイル名（boundary.json など）を拒否する。
    # 【補足】ファイル数・総バイト数の予算（budget）を持ち、既に artifacts_dir にあるファイルと
    # reserved_log_slots（後で書くサマリーやログ用の枠）を差し引いて残りを割り当てる。
    # 収集できなかったものは record_drop() で理由付きで記録する（workload-summary.json に残る）。
    # 戻り値: collected（収集済み）, dropped（破棄理由、最大 128 件）, droppedCount, sanitized（内容を書き換えたもの）
    art = Path(artifacts_dir)
    art.mkdir(mode=0o700, parents=True, exist_ok=True)
    collected = []
    dropped = []
    dropped_total = 0
    sanitized = []

    def record_drop(raw_entry):
        nonlocal dropped_total
        dropped_total += 1
        if len(dropped) < MAX_LOGGED_DROPPED:
            safe_entry, _ = sanitize_collector_text(str(raw_entry))
            safe_entry, _ = redact_round_tokens(safe_entry, redact_tokens)
            dropped.append(safe_entry[:256])

    if source_dir is None:
        return {
            "collected": collected,
            "dropped": dropped,
            "droppedCount": dropped_total,
            "sanitized": sanitized,
        }

    src = Path(source_dir)
    existing_count = 0
    existing_bytes = 0
    for root, _, fnames in os.walk(art, followlinks=False):
        for fn in fnames:
            fp = Path(root) / fn
            try:
                st = os.lstat(fp)
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                existing_count += 1
                existing_bytes += st.st_size

    file_budget = max(0, max_files - existing_count - reserved_log_slots)
    byte_budget = max(0, max_total_bytes - existing_bytes)

    # 【補足】1 ファイルを読み込み・無害化して artifacts_dir に配置する内部関数。画像は PNG 無害化、
    # それ以外はテキストとして制御文字除去とトークン伏せ字化を行う。予算を超えるものは捨てる。
    # nonlocal は外側関数のローカル変数を書き換えるための宣言（Java のラムダでは不可能な操作）。
    def try_stage(rel_name, src_file, kind):
        nonlocal file_budget, byte_budget
        if file_budget <= 0:
            record_drop(f"{rel_name}:file-budget-exceeded")
            return
        data, err = _read_regular_bytes_nofollow(src_file, max_file_bytes)
        if err is not None:
            record_drop(f"{rel_name}:{err}")
            return
        assert data is not None
        if kind == "image":
            out_bytes, png_err, png_changed = sanitize_png_evidence(
                data, redact_tokens=redact_tokens
            )
            if png_err is not None:
                record_drop(f"{rel_name}:{png_err}")
                return
            assert out_bytes is not None
            if png_changed:
                sanitized.append(rel_name)
        else:
            text = data.decode("utf-8", errors="replace")
            cleaned, ctrl_changed = sanitize_collector_text(text)
            cleaned, tok_changed = redact_round_tokens(cleaned, redact_tokens)
            if ctrl_changed or tok_changed:
                sanitized.append(rel_name)
            out_bytes = cleaned.encode("utf-8")
            if len(out_bytes) > max_file_bytes:
                record_drop(f"{rel_name}:too-large-after-sanitize")
                return
        if len(out_bytes) > byte_budget:
            record_drop(f"{rel_name}:total-byte-budget-exceeded")
            return
        dest = art / rel_name
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        dest.write_bytes(out_bytes)
        file_budget -= 1
        byte_budget -= len(out_bytes)
        collected.append(rel_name)

    # 1a. Probe the 5 contracted top-level files directly by name first so a
    # spam-filled directory (> MAX_SCANDIR_ENTRIES) can never push report.md /
    # verdict.txt / assertions.json / mutations.json out of the scandir window.
    # 日本語: 手順 1a。契約で決められた 5 つの最上位ファイルは、まず名前で直接調べる。こうすれば、
    # 大量のファイルで埋め尽くされたディレクトリ（MAX_SCANDIR_ENTRIES 超）であっても、report.md /
    # verdict.txt / assertions.json / mutations.json が scandir の読み取り範囲から押し出されることはない。
    probed_top = set()
    for name in TOP_LEVEL_CONTRACTED:
        candidate = src / name
        try:
            st = os.lstat(candidate)
        except FileNotFoundError:
            continue
        except OSError:
            probed_top.add(name)
            record_drop(f"{name}:stat-failed")
            continue
        probed_top.add(name)
        if stat.S_ISLNK(st.st_mode):
            record_drop(f"{name}:symlink")
            continue
        if not stat.S_ISREG(st.st_mode):
            record_drop(f"{name}:non-regular")
            continue
        try_stage(name, candidate, "text")

    # 1b. Scan remaining top-level entries up to the DoS cap for audit diagnostics
    # 手順 1b。監査時の診断に使うため、残りの最上位項目をサービス妨害対策の上限まで走査
    # する。
    top_entries, top_trunc = _bounded_scandir(src)
    if top_trunc:
        record_drop(f".:directory-scan-truncated-at-{MAX_SCANDIR_ENTRIES}")
    for entry in top_entries:
        name = entry.name
        if name in probed_top:
            continue
        try:
            st = os.lstat(entry.path)
        except OSError:
            record_drop(f"{name}:stat-failed")
            continue
        if stat.S_ISLNK(st.st_mode):
            record_drop(f"{name}:symlink")
            continue
        if stat.S_ISDIR(st.st_mode):
            if name not in ("evidence", "logs"):
                record_drop(f"{name}/:disallowed-dir")
            continue
        if not stat.S_ISREG(st.st_mode):
            record_drop(f"{name}:non-regular")
            continue
        if name.lower() in AUTHORITY_FILENAMES:
            record_drop(f"{name}:authority-file")
            continue
        record_drop(f"{name}:disallowed-filename")

    # 2. evidence/<NN>-<kebab>.png
    # 手順 2。evidence 内で連番とケバブケースの名前を持つ PNG を扱う。
    ev_dir = src / "evidence"
    try:
        ev_st = os.lstat(ev_dir)
    except FileNotFoundError:
        ev_st = None
    if ev_st is not None and stat.S_ISDIR(ev_st.st_mode) and not stat.S_ISLNK(ev_st.st_mode):
        ev_entries, ev_trunc = _bounded_scandir(ev_dir)
        if ev_trunc:
            record_drop(f"evidence/:directory-scan-truncated-at-{MAX_SCANDIR_ENTRIES}")
        for entry in ev_entries:
            rel = f"evidence/{entry.name}"
            try:
                est = os.lstat(entry.path)
            except OSError:
                record_drop(f"{rel}:stat-failed")
                continue
            if stat.S_ISLNK(est.st_mode) or not stat.S_ISREG(est.st_mode):
                record_drop(f"{rel}:non-regular")
                continue
            if EVIDENCE_PNG_RE.fullmatch(entry.name) is None:
                record_drop(f"{rel}:invalid-evidence-name")
                continue
            try_stage(rel, Path(entry.path), "image")

    # 3. logs/<flat>.{log,txt,json}
    # 手順 3。logs の直下にある .log、.txt、.json ファイルを扱う。
    logs_dir = src / "logs"
    try:
        logs_st = os.lstat(logs_dir)
    except FileNotFoundError:
        logs_st = None
    if logs_st is not None and stat.S_ISDIR(logs_st.st_mode) and not stat.S_ISLNK(logs_st.st_mode):
        log_entries, log_trunc = _bounded_scandir(logs_dir)
        if log_trunc:
            record_drop(f"logs/:directory-scan-truncated-at-{MAX_SCANDIR_ENTRIES}")
        for entry in log_entries:
            rel = f"logs/{entry.name}"
            try:
                lst = os.lstat(entry.path)
            except OSError:
                record_drop(f"{rel}:stat-failed")
                continue
            if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
                record_drop(f"{rel}:non-regular")
                continue
            if entry.name.lower() in AUTHORITY_FILENAMES:
                record_drop(f"{rel}:authority-file")
                continue
            if entry.name in ("guest-runtime.json", "workload-summary.json"):
                record_drop(f"{rel}:reserved-runtime-log")
                continue
            if LOG_FILE_RE.fullmatch(entry.name) is None:
                record_drop(f"{rel}:invalid-log-name")
                continue
            try_stage(rel, Path(entry.path), "log")

    return {
        "collected": collected,
        "dropped": dropped,
        "droppedCount": dropped_total,
        "sanitized": sanitized,
    }


def write_fallback_inconclusive(
    artifacts_dir,
    *,
    manifest,
    reason,
    cli_version="unknown",
    skill_sha="000000000000",
    model="",
    redact_tokens=(),
):
    """Writes a `verify-pr-check`-compliant `inconclusive` fallback triad.

    Clears any previously staged agent files (while preserving host-runner
    `logs/guest-runtime.json`) so malformed agent outputs (such as an invalid
    `mutations.json` or quota-filling evidence files) cannot break collector
    limits or `verify-pr-check.mjs`.
    """
    # 日本語（上の docstring の訳）
    # `verify-pr-check` に準拠した `inconclusive`（判定不能）の代替 3 点セットを書き出す。
    # 先にステージ済みのエージェント出力を消す（ホストランナーの `logs/guest-runtime.json` は残す）。
    # これにより、不正な `mutations.json` や上限を埋め尽くす証拠ファイルのような壊れた出力が、
    # コレクターの上限や `verify-pr-check.mjs` の検証を壊すことを防ぐ。
    # 【補足】失敗理由は制御文字除去・トークン伏せ字化・バッククォート置換をして 500 文字に収める
    # （Markdown のコード表記を壊さないため）。assertions.json は fail=1 で帰属を "harness" とし、
    # PR の問題ではなく検証基盤側の失敗であることを示す。
    art = Path(artifacts_dir)
    art.mkdir(mode=0o700, parents=True, exist_ok=True)
    for entry in list(os.scandir(art)):
        if entry.name == "logs":
            logs_path = Path(entry.path)
            if logs_path.is_dir() and not logs_path.is_symlink():
                for log_entry in list(os.scandir(logs_path)):
                    if log_entry.name != "guest-runtime.json":
                        _safe_remove_path(log_entry.path)
            else:
                _safe_remove_path(entry.path)
        else:
            _safe_remove_path(entry.path)
    clean_reason, _ = sanitize_collector_text(str(reason))
    clean_reason, _ = redact_round_tokens(clean_reason, redact_tokens)
    clean_reason = " ".join(clean_reason.replace("`", "'").split())[:500] or "unknown"
    head_oid = manifest["headRefOid"]
    base_oid = manifest["baseRefOid"]
    run_id = manifest["runId"]

    (art / "verdict.txt").write_text("inconclusive\n", encoding="utf-8")
    (art / "assertions.json").write_text(
        json.dumps(
            {
                "pass": 0,
                "fail": 1,
                "total": 1,
                "failures": [
                    {
                        "id": "guest-workload-execution",
                        "attribution": "harness",
                        "reason": clean_reason,
                    }
                ],
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    report_lines = [
        f"inconclusive · 0 passed · 1 failed · 1 total · {head_oid}",
        "",
        "## Methodology",
        "",
        "**Boundary.** Hardware-isolated microVM executed by verify-pr-vm-guest-workload (no host credentials, loopback model proxy over vsock).",
        "",
        f"- Run ID: `{run_id}`",
        f"- Base OID: `{base_oid}`",
        f"- Head OID: `{head_oid}`",
        f"- Model: `{model or 'unset'}`",
        f"- Reason: `{clean_reason}`",
        "",
    ]
    (art / "report.md").write_text("\n".join(report_lines), encoding="utf-8")
    clean_ver, _ = sanitize_collector_text(cli_version or "unknown")
    clean_ver = clean_ver.strip() or "0.0.0"
    ver_match = re.search(r"(\d+\.\d+\.\d+[A-Za-z0-9.-]*)", clean_ver)
    ver_tag = f"v{ver_match.group(1)}" if ver_match else (
        clean_ver if clean_ver.startswith("v") else f"v{clean_ver}"
    )
    skill_tag = skill_sha or "000000000000"
    comment = (
        f"inconclusive · 0 passed · 1 failed · 1 total · `{head_oid}`\n\n"
        "## Methodology\n\n"
        "**Boundary.** Hardware-isolated microVM executed by verify-pr-vm-guest-workload "
        "(no host credentials, loopback model proxy over vsock).\n\n"
        f"- Reason: `{clean_reason}`\n\n"
        f"_— {model or 'verify-pr-guest-workload'} via Qwen Code /verify-pr ({ver_tag}; skill {skill_tag})_\n"
    )
    (art / "comment.md").write_text(comment, encoding="utf-8")


# 【補足】qwen CLI に渡すプロンプトを組み立てる。戻り値は (ユーザープロンプト, 追加システムプロンプト)。
#   - ユーザープロンプト: PR 番号があれば "/verify-pr <番号> --repo <repo>" というスラッシュ
#     コマンドにし、無ければ base/head の差分を検証するよう自然文で指示する。
#   - 追加システムプロンプト（--append-system-prompt）: VM 内の制約（ネットワーク・トークンなし）、
#     作業ディレクトリ、成果物の書き出し先とファイル名規則、書いてはいけないファイル、
#     依存ゲートウェイの有無などを英語で伝える。ここで伝える規則はコレクターの許可リストと一致させる。
def build_agent_prompts(
    *,
    manifest,
    workspace_dir,
    scratch_dir,
    output_dir,
    prev_report_path,
    dep_gateway_routes=None,
):
    pr_number = manifest.get("prNumber")
    repo = manifest.get("repo") or ""
    base_oid = manifest["baseRefOid"]
    head_oid = manifest["headRefOid"]

    if pr_number and repo:
        prompt = f"/verify-pr {pr_number} --repo {repo}"
    elif pr_number:
        prompt = f"/verify-pr {pr_number}"
    else:
        prompt = (
            f"Deeply verify the changes between base {base_oid} and head {head_oid} "
            f"in {workspace_dir} following .qwen/skills/verify-pr/SKILL.md."
        )

    guidance_parts = [
        "You are running inside a NIC-less hardware-isolated microVM with no GitHub token or direct internet access.",
        f"The workspace {workspace_dir} is checked out at headRefOid {head_oid}, and baseRefOid {base_oid} is present in the local git object store.",
        "PR metadata is provided read-only at $QWEN_VERIFY_CONTEXT.",
        f"Store all temporary verification clones, A/B worktrees, and scratch files under TMPDIR={scratch_dir}.",
        f"Write final verification artifacts (report.md, verdict.txt, assertions.json, optional mutations.json, comment.md, evidence/<NN>-<kebab>.png, logs/<flat>.log|txt|json) into {workspace_dir}/tmp/pr{pr_number or '0'}-verify-<ts>/ (or {output_dir}).",
        "Do NOT write boundary.json, boundary-gate.json, or execution-record.json; the host launcher records boundary authority after VM teardown and the collector rejects them.",
        "Keep report.md, verdict.txt, assertions.json, comment.md, and logs free of ANSI escape sequences and control characters.",
        "In report.md under ## Methodology, document **Boundary.** as a hardware-isolated microVM with host-mediated vsock model proxy and no host credentials.",
    ]
    if dep_gateway_routes:
        guidance_parts.append(
            f"A host-mediated read-only allowlist dependency gateway is active at $QWEN_VERIFY_DEP_GATEWAY_URL (routes: {', '.join(dep_gateway_routes)}); approved package mirrors are pre-configured via npm_config_registry / PLAYWRIGHT_DOWNLOAD_HOST, and any unapproved external host is blocked outside the VM and must be reported under Not covered."
        )
    if prev_report_path is not None:
        guidance_parts.append(
            f"A prior verification report is available at {prev_report_path}; treat this as a follow-up verification round."
        )
    return prompt, " ".join(guidance_parts)


# 【補足】`qwen --version` を実行して CLI のバージョン文字列を得る（レポートのフッター用）。
# 失敗しても処理は止めず "unknown" を返す。権限を落とした場合は同じユーザーで実行する。
def detect_cli_version(cli_bin, env, popen_user_kwargs=None):
    try:
        res = subprocess.run(
            [cli_bin, "--version"],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            **(popen_user_kwargs or {}),
        )
        raw = (res.stdout or res.stderr or "").strip().splitlines()
        if raw:
            cleaned, _ = sanitize_collector_text(raw[0].strip())
            return cleaned[:128] or "unknown"
    except Exception:
        pass
    return "unknown"


# 【補足】logs/workload-summary.json（実行の要約）を書き、続けてエージェントの stderr/stdout の
# 末尾を logs/agent-stderr.log / agent-stdout.log として追加する。ファイル数・総バイト数の
# 上限を超える場合はログの追加を諦める（要約は必ず書く）。
def _write_summary_and_logs(
    artifacts_dir,
    *,
    summary,
    stdout_log_path=None,
    stderr_log_path=None,
    max_files=DEFAULT_MAX_COLLECTOR_FILES,
    max_total_bytes=DEFAULT_MAX_TOTAL_BYTES,
    redact_tokens=(),
):
    art = Path(artifacts_dir)
    logs_dir = art / "logs"
    logs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    raw_summary = json.dumps(summary, indent=2) + "\n"
    clean_summary, _ = sanitize_collector_text(raw_summary)
    clean_summary, _ = redact_round_tokens(clean_summary, redact_tokens)
    summary_bytes = clean_summary.encode("utf-8")
    (logs_dir / "workload-summary.json").write_bytes(summary_bytes)

    def current_usage():
        count = 0
        total = 0
        for root, _, fnames in os.walk(art, followlinks=False):
            for fn in fnames:
                try:
                    st = os.lstat(os.path.join(root, fn))
                except OSError:
                    continue
                if stat.S_ISREG(st.st_mode):
                    count += 1
                    total += st.st_size
        return count, total

    for dest_name, src_path in (
        ("agent-stderr.log", stderr_log_path),
        ("agent-stdout.log", stdout_log_path),
    ):
        text = _read_tail_sanitized(
            src_path, DEFAULT_MAX_AGENT_LOG_BYTES, redact_tokens=redact_tokens
        )
        if not text:
            continue
        encoded = text.encode("utf-8")
        cur_count, cur_bytes = current_usage()
        if cur_count >= max_files:
            continue
        if cur_bytes + len(encoded) > max_total_bytes:
            continue
        (logs_dir / dest_name).write_bytes(encoded)


# 【補足】ワークロード全体の本体。主な入力は guest-runner が設定する環境変数:
#   QWEN_VERIFY_WORKSPACE（検証対象のリポジトリ）、QWEN_VERIFY_INPUTS_DIR（manifest.json 等）、
#   QWEN_VERIFY_ARTIFACTS_DIR（アップロードする成果物の置き場）、OPENAI_BASE_URL/OPENAI_API_KEY
#   （model-bridge が開いたループバックのモデル接続先）。
# 以下の手順 1〜6 を順に実行し、途中で問題があれば fail_closed() で判定不能レポートを書いて 0 を返す。
# summary は最終的に logs/workload-summary.json として出力される実行記録。
def run_workload():
    workspace_env = os.environ.get("QWEN_VERIFY_WORKSPACE")
    inputs_env = os.environ.get("QWEN_VERIFY_INPUTS_DIR")
    artifacts_env = os.environ.get("QWEN_VERIFY_ARTIFACTS_DIR")
    if not workspace_env or not inputs_env or not artifacts_env:
        sys.stderr.write(
            "verify-pr guest-workload: QWEN_VERIFY_WORKSPACE, QWEN_VERIFY_INPUTS_DIR, "
            "and QWEN_VERIFY_ARTIFACTS_DIR are required\n"
        )
        return 1

    workspace_dir = Path(workspace_env).resolve()
    inputs_dir = Path(inputs_env).resolve()
    artifacts_dir = Path(artifacts_env).resolve()
    work_root = Path(os.environ.get("HOME") or workspace_dir.parent).resolve()

    manifest = json.loads((inputs_dir / "manifest.json").read_text(encoding="utf-8"))
    proxy = manifest.get("modelProxy") if isinstance(manifest.get("modelProxy"), dict) else {}
    round_tokens = collect_round_tokens(manifest, os.environ)

    model = (
        proxy.get("model")
        or os.environ.get("OPENAI_MODEL")
        or os.environ.get("QWEN_VERIFY_MODEL")
        or ""
    ).strip()
    base_url = (os.environ.get("OPENAI_BASE_URL") or "").strip()
    api_key = (os.environ.get("OPENAI_API_KEY") or "").strip()

    cli_bin = os.environ.get("QWEN_VERIFY_CLI_BIN") or shutil.which("qwen") or ""
    raw_timeout = os.environ.get(
        "QWEN_VERIFY_AGENT_TIMEOUT", str(DEFAULT_AGENT_TIMEOUT_SECONDS)
    ).strip()
    try:
        agent_timeout = int(raw_timeout)
        if agent_timeout <= 0:
            raise ValueError("must be positive")
    except ValueError:
        agent_timeout = DEFAULT_AGENT_TIMEOUT_SECONDS

    summary = {
        "schemaVersion": SCHEMA_VERSION,
        "runId": manifest["runId"],
        "repo": manifest.get("repo") or "",
        "prNumber": manifest.get("prNumber"),
        "baseRefOid": manifest["baseRefOid"],
        "headRefOid": manifest["headRefOid"],
        "model": model,
        "cliBin": cli_bin,
        "cliVersion": "unknown",
        "baseQwenPinned": False,
        "skillSha256": None,
        "droppedRootToUser": None,
        "agentExitCode": None,
        "agentTimedOut": False,
        "elapsedSec": 0.0,
        "sourceArtifactDir": None,
        "usedFallback": False,
        "fallbackReason": None,
        "collectedFiles": [],
        "droppedFiles": [],
        "sanitizedFiles": [],
    }

    # 【補足】失敗時の共通処理。判定不能レポートとサマリー・ログを書き出す。理由文字列は
    # トークンを伏せ字にしてから使う。スキルのハッシュは pin 結果 → 環境変数 → ゼロ埋めの順で決める。
    def fail_closed(reason, *, stdout_log=None, stderr_log=None):
        redacted_reason, _ = redact_round_tokens(str(reason), round_tokens)
        summary["usedFallback"] = True
        summary["fallbackReason"] = redacted_reason
        env_skill = (os.environ.get("QWEN_VERIFY_SKILL_DIGEST") or "").strip()
        fallback_skill = (
            summary["skillSha256"]
            or (env_skill if re.fullmatch(r"[0-9a-f]{12}", env_skill) else None)
            or "000000000000"
        )
        write_fallback_inconclusive(
            artifacts_dir,
            manifest=manifest,
            reason=redacted_reason,
            cli_version=summary["cliVersion"],
            skill_sha=fallback_skill,
            model=model,
            redact_tokens=round_tokens,
        )
        _write_summary_and_logs(
            artifacts_dir,
            summary=summary,
            stdout_log_path=stdout_log,
            stderr_log_path=stderr_log,
            redact_tokens=round_tokens,
        )
        # Return 0 so guest-runner uploads our trusted inconclusive fallback and
        # agent diagnostic logs instead of discarding artifacts_dir on rc != 0;
        # unhandled workload crashes still exit 1 and hit guest-runner's in-memory demotion.
        # 0 を返して、guest-runner が信頼できる「判定不能」の代替結果とエージェントの診断ログ
        # をアップロードできるようにする。ゼロ以外を返して artifacts_dir 全体が破棄されるのを
        # 防ぐ。未処理のワークロードクラッシュ時には従来どおり 1 で終了し、guest-runner
        # がメモリー内で判定を引き下げる。
        return 0

    # 【補足】事前チェック。モデル接続先が 127.0.0.1 でない（= VM 外へ直接出ようとしている）、
    # API キーやモデル名が無い・不正、qwen CLI が実行可能でない、のいずれかなら即 fail_closed。
    if not base_url.startswith("http://127.0.0.1:") or not api_key:
        return fail_closed(
            "missing or non-loopback model proxy coordinates (OPENAI_BASE_URL/OPENAI_API_KEY)"
        )
    if not model or MODEL_ID_RE.fullmatch(model) is None:
        return fail_closed(
            "missing or invalid model identifier (set manifest.modelProxy.model or OPENAI_MODEL)"
        )
    if not cli_bin or not os.path.isfile(cli_bin) or not os.access(cli_bin, os.X_OK):
        return fail_closed(f"qwen CLI executable not found: {cli_bin or 'qwen'}")

    # 【補足】作業ディレクトリ群。verify-context（PR メタデータ、読み取り専用）、agent-home
    # （エージェントの HOME）、agent-logs（stdout/stderr の保存先。エージェントからは書けない）、
    # scratch（一時ファイル置き場 TMPDIR）、scratch/round-output（成果物の代替出力先）。
    context_dir = work_root / "verify-context"
    agent_home = work_root / "agent-home"
    agent_logs_dir = work_root / "agent-logs"
    scratch_dir = work_root / "scratch"
    output_dir = scratch_dir / "round-output"
    agent_logs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    scratch_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    output_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    # 1. Render read-only PR metadata context
    # 手順 1。読み取り専用の PR メタデータをコンテキストとして出力する。
    pr_json_path, prev_report_path = write_verify_context_files(context_dir, manifest)

    # 2. Base-pin `.qwen/` from baseRefOid
    # 手順 2。baseRefOid を基準に .qwen/ を固定する。
    try:
        pin_info = pin_base_qwen_dir(workspace_dir, manifest["baseRefOid"], work_root)
    except Exception as exc:
        return fail_closed(f"failed to pin base .qwen: {exc}")
    summary["baseQwenPinned"] = pin_info["pinned"]
    summary["skillSha256"] = pin_info["skillSha256"]

    # 3. Write clean agent-home settings.json and drop guest root when available
    # 手順 3。初期状態のエージェント用ホームに settings.json を書き、可能な環境ではゲストの
    # root 権限を手放す。
    qwen_home, _ = write_agent_settings(agent_home, model=model, base_url=base_url)
    drop_user = resolve_drop_user()
    popen_user_kwargs = {}
    agent_user_name = os.environ.get("USER", "root")
    if drop_user is not None:
        uname, uid, gid = drop_user
        summary["droppedRootToUser"] = uname
        agent_user_name = uname
        # Allow the non-root agent to traverse work_root (and its 0700 /work
        # parent) without listing or writing them, while keeping inputs/ and
        # artifacts/ strictly 0700 root:root and context/.qwen read-only.
        # root 以外のエージェントに、work_root とアクセスモード 0700 の親 /work の通過だけを
        # 許可し、一覧の取得と書き込みは許可しない。inputs/ と artifacts/ は root:root
        # 所有で厳密に 0700 のまま、context/.qwen は読み取り専用に保つ。
        ensure_traverse_ancestors(work_root)
        os.chmod(inputs_dir, 0o700)
        os.chmod(artifacts_dir, 0o700)
        os.chmod(agent_logs_dir, 0o700)
        _chmod_readonly_tree(context_dir)
        qwen_dir = workspace_dir / ".qwen"
        if qwen_dir.exists():
            _chmod_readonly_tree(qwen_dir)
        _chown_tree(agent_home, uid, gid)
        _chown_tree(scratch_dir, uid, gid)
        _chown_tree(workspace_dir, uid, gid, skip_paths=[qwen_dir])
        popen_user_kwargs = {"user": uid, "group": gid, "extra_groups": []}

    # 4. Build stripped agent environment and detect CLI version
    # 手順 4。不要な値を取り除いたエージェント環境を構築し、CLI のバージョンを確認する。
    # 【補足】エージェントには os.environ を引き継がず、ここで列挙した変数だけを渡す（許可リスト方式）。
    # GITHUB_TOKEN/GH_TOKEN は空文字で上書きし、認証情報が紛れ込まないようにする。
    # 依存ゲートウェイがあれば npm のレジストリや Playwright のダウンロード先をゲートウェイに向ける。
    agent_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(agent_home),
        "QWEN_HOME": str(qwen_home),
        "USER": agent_user_name,
        "TMPDIR": str(scratch_dir),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "CI": "true",
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
        "GITHUB_TOKEN": "",
        "GH_TOKEN": "",
        "OPENAI_API_KEY": api_key,
        "OPENAI_BASE_URL": base_url,
        "OPENAI_MODEL": model,
        "QWEN_VERIFY_CONTEXT": str(pr_json_path),
        "QWEN_VERIFY_RUN_ID": manifest["runId"],
        "QWEN_VERIFY_REPO": manifest.get("repo") or "",
        "QWEN_VERIFY_BASE_OID": manifest["baseRefOid"],
        "QWEN_VERIFY_HEAD_OID": manifest["headRefOid"],
        "QWEN_VERIFY_WORKSPACE": str(workspace_dir),
        "QWEN_VERIFY_OUTPUT_DIR": str(output_dir),
    }
    if manifest.get("prNumber") is not None:
        agent_env["QWEN_VERIFY_PR_NUMBER"] = str(manifest["prNumber"])
    dep_gw_url = (os.environ.get("QWEN_VERIFY_DEP_GATEWAY_URL") or "").strip()
    dep_gw_routes = [
        r.strip()
        for r in (os.environ.get("QWEN_VERIFY_DEP_GATEWAY_ROUTES") or "").split(",")
        if r.strip()
    ]
    if dep_gw_url.startswith("http://127.0.0.1:"):
        base_dep = dep_gw_url.rstrip("/")
        agent_env["QWEN_VERIFY_DEP_GATEWAY_URL"] = base_dep
        agent_env["QWEN_VERIFY_DEP_GATEWAY_ROUTES"] = ",".join(dep_gw_routes)
        if "npm" in dep_gw_routes:
            agent_env["npm_config_registry"] = f"{base_dep}/npm"
            agent_env["npm_config_replace_registry_host"] = "always"
        elif "npmmirror" in dep_gw_routes:
            agent_env["npm_config_registry"] = f"{base_dep}/npmmirror"
            agent_env["npm_config_replace_registry_host"] = "always"
        if "browser" in dep_gw_routes:
            agent_env["PLAYWRIGHT_DOWNLOAD_HOST"] = f"{base_dep}/browser"
    if os.environ.get("LD_LIBRARY_PATH"):
        agent_env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]

    summary["cliVersion"] = detect_cli_version(
        cli_bin, agent_env, popen_user_kwargs=popen_user_kwargs
    )

    # 5. Launch released qwen CLI in its own session under bounded timeout
    # 手順 5。リリース済みの qwen CLI を独立したセッションで起動し、実行時間に上限を設ける。
    prompt, system_prompt = build_agent_prompts(
        manifest=manifest,
        workspace_dir=workspace_dir,
        scratch_dir=scratch_dir,
        output_dir=output_dir,
        prev_report_path=prev_report_path,
        dep_gateway_routes=dep_gw_routes if dep_gw_url.startswith("http://127.0.0.1:") else None,
    )
    # 【補足】qwen CLI の起動引数。--approval-mode yolo はツール実行の承認確認を全部スキップする
    # （無人実行のため。安全性は VM の隔離で担保する）。--output-format stream-json で
    # 実行ログを JSON Lines として stdout に出す。
    cmd = [
        cli_bin,
        "--auth-type",
        "openai",
        "--approval-mode",
        "yolo",
        "--model",
        model,
        "--prompt",
        prompt,
        "--append-system-prompt",
        system_prompt,
        "--output-format",
        "stream-json",
    ]
    stdout_log_path = agent_logs_dir / "agent-stdout.jsonl"
    stderr_log_path = agent_logs_dir / "agent-stderr.log"

    started = time.monotonic()
    timed_out = False
    agent_rc = -1
    with open(stdout_log_path, "wb") as out_fp, open(stderr_log_path, "wb") as err_fp:
        # 【補足】start_new_session=True で新しいプロセスグループ（セッション）として起動する。
        # これにより、タイムアウト時や終了後に os.killpg() でエージェントが生んだ子孫プロセスまで
        # まとめて強制終了できる。タイムアウト時の終了コード 124 は timeout コマンドの慣習に合わせたもの。
        proc = subprocess.Popen(
            cmd,
            cwd=str(workspace_dir),
            env=agent_env,
            stdin=subprocess.DEVNULL,
            stdout=out_fp,
            stderr=err_fp,
            start_new_session=True,
            **popen_user_kwargs,
        )
        try:
            agent_rc = proc.wait(timeout=agent_timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            agent_rc = 124
        finally:
            # Always reap the entire agent process group (even after exit 0)
            # so background PR subprocesses cannot race artifact collection.
            # 終了コードが 0 でもエージェントのプロセスグループ全体を必ず回収し、
            # バックグラウンドの PR サブプロセスが成果物の収集と競合するのを防ぐ。
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                try:
                    proc.kill()
                except OSError:
                    pass
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                pass

    summary["elapsedSec"] = round(time.monotonic() - started, 3)
    summary["agentExitCode"] = agent_rc
    summary["agentTimedOut"] = timed_out

    # 6. Collect, sanitize, and validate artifacts fail-closed
    # 手順 6。成果物を収集して不要な内容を除去し、検証に失敗した場合は受け入れない。
    source_dir = find_agent_round_dir(workspace_dir, output_dir=output_dir)
    if source_dir is not None:
        summary["sourceArtifactDir"] = str(source_dir)

    stage_info = collect_and_sanitize_artifacts(
        source_dir,
        artifacts_dir,
        reserved_log_slots=3,  # workload-summary.json + stdout + stderr
        # workload-summary.json と標準出力、標準エラー出力。
        redact_tokens=round_tokens,
    )
    summary["collectedFiles"] = stage_info["collected"]
    summary["droppedFiles"] = stage_info["dropped"]
    summary["droppedCount"] = stage_info["droppedCount"]
    summary["sanitizedFiles"] = stage_info["sanitized"]

    # 【補足】成否の判定順: タイムアウト → 3 点セットの不備 → 非 0 終了。いずれかに当たれば
    # エージェントの出力を捨てて判定不能レポートに置き換える。すべて通ればサマリーとログを書いて成功。
    triad_errors = validate_collected_triad(artifacts_dir)
    if timed_out:
        return fail_closed(
            f"qwen agent timed out after {agent_timeout}s",
            stdout_log=stdout_log_path,
            stderr_log=stderr_log_path,
        )
    if triad_errors:
        return fail_closed(
            f"agent exited {agent_rc} without valid triad: {'; '.join(triad_errors)}",
            stdout_log=stdout_log_path,
            stderr_log=stderr_log_path,
        )
    if agent_rc != 0:
        return fail_closed(
            f"qwen agent exited non-zero ({agent_rc})",
            stdout_log=stdout_log_path,
            stderr_log=stderr_log_path,
        )

    _write_summary_and_logs(
        artifacts_dir,
        summary=summary,
        stdout_log_path=stdout_log_path,
        stderr_log_path=stderr_log_path,
        redact_tokens=round_tokens,
    )
    return 0


# 【補足】エントリポイント。fail_closed() で処理済みの失敗は 0、想定外の例外は 1 を返す。
# 1 の場合、guest-runner はアップロードせずに判定を引き下げる（run_workload 内のコメント参照）。
def main():
    try:
        return run_workload()
    except Exception as exc:
        sys.stderr.write(f"verify-pr guest-workload: fatal error: {exc}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
