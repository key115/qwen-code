#!/usr/bin/env python3
# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0
"""Standard zero-dependency guest lifecycle orchestrator for NIC-less
`/verify-pr` microVMs.

Drives the 7-step guest contract end-to-end using `verify-pr-vm-guest-vsock.py`:
  1. Fetch `manifest.json` (shape-validated) and `round.bundle` (verified
     against manifest `bundleBytes`/`bundleSha256`) via port 53, and write
     `entropy.hex` from `manifest.entropyHex`.
  2. Mix host-supplied entropy into /dev/urandom (or configured urandom target)
     and require the write to succeed fail-closed.
  3. Inspect guest isolation invariants (loopback-only NICs, no virtiofs/9p);
     unreadable sysfs/procfs paths fail closed.
  4. Materialize an isolated git workspace from round.bundle and assert exact
     baseRefOid / headRefOid presence (or verify the bundle header when
     `--skip-materialize` is explicitly passed for git-less minimal images).
  5. When manifest.modelProxy is present, launch loopback model-bridge using
     the negotiated `manifest.modelProxy.port` and verify GET /__health raw
     nonce equality before starting the workload.
  6. Execute either a configured workload script or the built-in self-test in a
     credential-stripped environment under a bounded timeout; any isolation or
     entropy breach refuses workload launch and emits an `inconclusive` report.
  7. In `finally`, always stop model-bridge and stream artifacts to the host
     collector (port 52).

Supports both real AF_VSOCK (CID/ports, optionally parsed from `/proc/cmdline`)
and Unix sockets (`--unix-input`/`--unix-model`/`--unix-collector`) for offline
host-side integration testing.
"""
# 日本語（上のモジュール docstring の訳）
# NIC を持たない `/verify-pr` 用 microVM の中で動く、外部依存なしの標準ゲストライフサイクル制御スクリプト。
#
# `verify-pr-vm-guest-vsock.py` を使い、ゲスト側の 7 段階の契約を最初から最後まで実行する:
#   1. ポート 53 から `manifest.json`（形を検証）と `round.bundle`（マニフェストの
#      `bundleBytes`/`bundleSha256` と照合）を取得し、`manifest.entropyHex` から `entropy.hex` を書く。
#   2. ホストから渡されたエントロピーを /dev/urandom（または設定された書き込み先）に混ぜる。
#      書き込みに失敗したら fail-closed（先に進まない）。
#   3. ゲストの分離に関する不変条件（NIC はループバックのみ、virtiofs/9p の共有なし）を確認する。
#      sysfs/procfs が読めない場合も fail-closed。
#   4. round.bundle から隔離された git ワークスペースを展開し、baseRefOid / headRefOid が
#      正確に存在することを確認する（git のない最小イメージ向けに `--skip-materialize` が明示された
#      場合は bundle ヘッダーの検証だけを行う）。
#   5. manifest.modelProxy があれば、取り決めた `manifest.modelProxy.port` でループバックの
#      model-bridge を起動し、ワークロード開始前に GET /__health が返す nonce が一致するか確認する。
#   6. 設定されたワークロードスクリプト、または組み込みの自己テストを、認証情報を取り除いた環境で
#      時間制限付きで実行する。分離やエントロピーの違反があればワークロードを起動せず、
#      `inconclusive`（判定不能）レポートを出す。
#   7. `finally` で必ず model-bridge を止め、成果物をホストのコレクター（ポート 52）へストリーム送信する。
#
# 本物の AF_VSOCK（CID とポート。`/proc/cmdline` から読むことも可）と、オフラインのホスト側結合テスト用の
# Unix ソケット（`--unix-input`/`--unix-model`/`--unix-collector`）の両方に対応する。
#
# 【補足】このファイルの役割:
# ゲスト VM の起動後に実行される「ゲスト側の司令塔」。ホスト側の対になる実装は
# scripts/verify-pr-vm-channel.mjs（入力配信, port 53）、scripts/verify-pr-model-proxy.mjs（port 54）、
# scripts/verify-pr-vm-dep-gateway.mjs（port 55）、scripts/verify-pr-vm-collector.mjs（成果物回収, port 52）。
# 実際のソケット通信は同じディレクトリの guest-vsock スクリプト（verify-pr-vm-guest-vsock.py）を
# モジュールとして動的ロードして使う。ワークロード本体は scripts/verify-pr-vm-guest-workload.py など。
# テストは scripts/tests/verify-pr-vm-guest-runner.test.js。
# 【補足】設計の要点: どんな失敗が起きても「合格（merge-ready）」と誤報告しないこと。失敗時は
# ハーネスがメモリ上で作った inconclusive レポートだけを送る。

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

# 【補足】vsock の既定値。CID 2 は vsock で「ホスト」を表す固定アドレス。ポートは
# 52=成果物コレクター、53=入力、54=モデルプロキシ、55=依存ゲートウェイ。
DEFAULT_CID = 2
DEFAULT_COLLECTOR_PORT = 52
DEFAULT_INPUT_PORT = 53
DEFAULT_MODEL_PORT = 54
DEFAULT_DEP_PORT = 55
# Linux AF_VSOCK uses 32-bit unsigned ports (excluding 0 and VMADDR_PORT_ANY 0xffffffff).
# Linux の AF_VSOCK は 32 ビットの符号なしポート番号を使う。0 と VMADDR_PORT_ANY
# （0xffffffff）は除く。
MAX_VSOCK_PORT = 0xFFFFFFFE
# Fits inside verify-pr-vm-collector's 45s default accept window with 15s
# headroom for boot/fetch/materialize/upload. Callers needing longer workloads
# set `qwen.workload_timeout=<N>` so runHardwareRound scales acceptDeadlineMs.
# verify-pr-vm-collector の既定の接続受付時間 45 秒に収め、起動、取得、展開、アップロード
# に 15 秒の余裕を残す。より長いワークロードでは qwen.workload_timeout=<N> を指定し、
# runHardwareRound が acceptDeadlineMs を調整できるようにする。
DEFAULT_WORKLOAD_TIMEOUT = 30
# 【補足】ホストとディレクトリを共有するファイルシステムの種類。これがマウントされていると
# ゲストからホストのファイルに触れられる恐れがあるため、分離違反として扱う。
SHARED_FS_TYPES = frozenset({"virtiofs", "9p", "vboxsf", "vmhgfs", "fuse.sshfs"})
OID_RE = re.compile(r"^[0-9a-f]{40}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
SKILL_DIGEST_RE = re.compile(r"^[0-9a-f]{12}$")
# Always bypass HTTP_PROXY/HTTPS_PROXY/ALL_PROXY for loopback model-bridge calls
# so host proxy env vars can neither break health checks nor leak round tokens.
# ループバックのモデルブリッジを呼ぶ際は常に HTTP_PROXY、HTTPS_PROXY、ALL_PROXY
# を経由しない。ホストのプロキシ環境変数によってヘルスチェックが壊れたり、ラウンドの
# トークンが漏れたりするのを防ぐ。
_DIRECT_HTTP_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# 【補足】vsock 通信用スクリプトのパスを決める。明示指定がなければ、このファイルと同じディレクトリの
# `guest-vsock.py`（VM イメージ内での名前）→ `verify-pr-vm-guest-vsock.py`（リポジトリ内での名前）の順に探す。
def resolve_vsock_script(explicit_path=None):
    if explicit_path:
        path = Path(explicit_path).resolve()
        if not path.is_file():
            raise RuntimeError(f"vsock script not found: {path}")
        return path
    here = Path(__file__).resolve().parent
    for name in ("guest-vsock.py", "verify-pr-vm-guest-vsock.py"):
        candidate = here / name
        if candidate.is_file():
            return candidate
    raise RuntimeError(f"could not locate guest-vsock script next to {__file__}")


# 【補足】ファイル名にハイフンを含み通常の import ができないため、importlib でパスから直接モジュールとして読み込む。
def load_vsock_module(script_path):
    spec = importlib.util.spec_from_file_location("qwen_guest_vsock", str(script_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"failed to load vsock module from {script_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_kernel_cmdline(cmdline_text):
    """Parses `qwen.*` key=value tokens from a Linux `/proc/cmdline` string."""
    # （訳）Linux の `/proc/cmdline` 文字列から `qwen.*` 形式の key=value を取り出す。
    # 【補足】ホストは VM 起動時のカーネル引数（例: qwen.input_port=53 qwen.workload=...）で設定を渡す。
    # 戻り値のキーは `qwen.` を除いた名前。apply_cmdline_overrides() から使われる。
    parsed = {}
    try:
        tokens = shlex.split(cmdline_text)
    except ValueError:
        tokens = cmdline_text.split()
    for token in tokens:
        if "=" not in token:
            continue
        key, value = token.split("=", 1)
        if key.startswith("qwen."):
            parsed[key[5:]] = value
    return parsed


# 【補足】ホストから受け取った 32 バイトの乱数を /dev/urandom に書き込み、カーネルの乱数プールに混ぜる。
# 起動直後の VM はエントロピーが乏しく、乱数（TLS 鍵や一時ファイル名など）が予測されやすいため。
# 失敗しても例外にはせず結果を返し、呼び出し元（run_guest_round）がワークロード実行可否を判断する。
def inject_entropy(entropy_hex, urandom_path="/dev/urandom"):
    if not isinstance(entropy_hex, str) or HEX64_RE.fullmatch(entropy_hex) is None:
        raise RuntimeError("invalid entropyHex: expected 64 lowercase hex characters")
    raw = bytes.fromhex(entropy_hex)
    written = False
    error_message = None
    try:
        with open(urandom_path, "wb") as fp:
            fp.write(raw)
        written = True
    except OSError as exc:
        error_message = str(exc)
    return {"bytes": len(raw), "written": written, "error": error_message}


# 【補足】ゲストが本当に隔離されているかを調べる。
#   - /sys/class/net に lo 以外のインターフェースがないこと（noNic）。
#   - /proc/mounts に共有ファイルシステムがないこと。
# 読めなかった場合は「隔離を確認できない」= 違反扱い（hasDirectoryShare が True になる、noNic は False）。
def inspect_guest_isolation(sys_net_dir="/sys/class/net", proc_mounts="/proc/mounts"):
    net_inspected = False
    interfaces = []
    if os.path.isdir(sys_net_dir):
        try:
            interfaces = sorted(os.listdir(sys_net_dir))
            net_inspected = True
        except OSError:
            net_inspected = False
    non_loopback = [iface for iface in interfaces if iface != "lo"]
    no_nic = net_inspected and len(non_loopback) == 0

    mounts_inspected = False
    shared_mounts = []
    if os.path.isfile(proc_mounts):
        try:
            with open(proc_mounts, "r", encoding="utf-8", errors="replace") as fp:
                for line in fp:
                    parts = line.split()
                    if len(parts) >= 3 and parts[2] in SHARED_FS_TYPES:
                        shared_mounts.append({"mountPoint": parts[1], "fsType": parts[2]})
            mounts_inspected = True
        except OSError:
            mounts_inspected = False
    return {
        "netInspected": net_inspected,
        "mountsInspected": mounts_inspected,
        "interfaces": interfaces,
        "nonLoopbackInterfaces": non_loopback,
        "noNic": no_nic,
        "sharedMounts": shared_mounts,
        "hasDirectoryShare": (not mounts_inspected) or len(shared_mounts) > 0,
    }


# 【補足】vsock スクリプトの `model-bridge` サブコマンドを子プロセスで起動する。これは
# 127.0.0.1 の空きポートで待ち受け、ホストのモデルプロキシ（vsock port 54）へ中継する。
# 子プロセスは最初の 1 行で `{"host": ..., "port": ...}` を JSON で通知するので、それを読み取って検証する。
# 引数の `*` 以降はキーワード専用引数（呼び出し時に名前の指定が必須）。
def start_model_bridge(vsock_script, *, cid, model_port, unix_model=None):
    cmd = [
        sys.executable,
        str(vsock_script),
        "model-bridge",
        "--listen",
        "127.0.0.1",
        "--local-port",
        "0",
    ]
    if unix_model:
        cmd.extend(["--unix", str(unix_model)])
    else:
        cmd.extend(["--cid", str(cid), "--port", str(model_port)])

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    first_line = proc.stdout.readline()
    if not first_line:
        try:
            _, stderr_out = proc.communicate(timeout=5.0)
        except subprocess.TimeoutExpired:
            stop_process(proc)
            stderr_out = ""
        raise RuntimeError(
            f"model-bridge failed before announcing port (rc={proc.returncode}): {(stderr_out or '').strip()}"
        )
    try:
        info = json.loads(first_line)
    except Exception as exc:
        stop_process(proc)
        raise RuntimeError(
            f"model-bridge announced non-JSON bind address: {first_line.strip()!r}"
        ) from exc
    if not isinstance(info, dict):
        stop_process(proc)
        raise RuntimeError(f"model-bridge announced invalid bind address: {info!r}")
    host = info.get("host")
    port = info.get("port")
    if (
        host != "127.0.0.1"
        or not isinstance(port, int)
        or isinstance(port, bool)
        or not (1 <= port <= 65535)
    ):
        stop_process(proc)
        raise RuntimeError(f"model-bridge announced invalid bind address: {info!r}")
    return proc, host, port


# 【補足】子プロセスを停止する。まず SIGTERM で穏便に止め、grace_seconds 待っても終わらなければ SIGKILL。
def stop_process(proc, grace_seconds=5.0):
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=grace_seconds)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass


# 【補足】ブリッジ経由で `/__health` を呼び、返ってきた本文がマニフェストの nonce と一致するか確認する。
# 一致すれば「このラウンドの正しいプロキシにつながっている」ことが分かる。プロキシ環境変数は無視する
# （_DIRECT_HTTP_OPENER）。
def verify_model_proxy_health(host, port, expected_nonce, timeout=10.0):
    url = f"http://{host}:{port}/__health"
    req = urllib.request.Request(url, method="GET")
    try:
        with _DIRECT_HTTP_OPENER.open(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace").strip()
            if resp.status != 200:
                raise RuntimeError(f"model-proxy /__health returned HTTP {resp.status}")
    except (OSError, urllib.error.URLError) as exc:
        raise RuntimeError(f"model-proxy /__health check failed: {exc}") from exc
    if body != expected_nonce:
        raise RuntimeError(
            f"model-proxy /__health nonce mismatch: got {body!r}, expected {expected_nonce!r}"
        )
    return {"ok": True, "nonce": body}


def verify_bundle_header(bundle_path, base_oid, head_oid):
    """Verifies a Git v2/v3 bundle header in pure Python without requiring `git`.

    `head_oid` must appear as an advertised (non-prerequisite) ref contained in
    the bundle. `base_oid` may appear either as an advertised ref or as a
    `-`<oid> prerequisite line (incremental bundles list the base commit as a
    prerequisite).
    """
    # 日本語（docstring の訳）
    # `git` コマンドを使わずに、Python だけで Git v2/v3 bundle のヘッダーを検証する。
    #
    # `head_oid` は bundle に含まれる公開 ref（前提コミットではない行）として現れなければならない。
    # `base_oid` は公開 ref、または `-<oid>` 形式の前提（prerequisite）行のどちらかに現れればよい
    # （差分 bundle では base コミットが前提として列挙されるため）。
    # 【補足】bundle 先頭のテキスト部分は「# v2 git bundle」の行に続き、`<oid> <refname>` や
    # `-<oid>` の行が並び、空行の後にパックデータが続く。ここでは最大 1024 行だけ読む。
    if not OID_RE.fullmatch(base_oid) or not OID_RE.fullmatch(head_oid):
        raise RuntimeError("baseRefOid and headRefOid must be 40-char lowercase hex")
    advertised = set()
    prerequisites = set()
    with open(bundle_path, "rb") as fp:
        first = fp.readline(256).decode("utf-8", errors="replace").strip()
        if first not in ("# v2 git bundle", "# v3 git bundle"):
            raise RuntimeError(f"unexpected git bundle header: {first!r}")
        for _ in range(1024):
            raw_line = fp.readline(4096)
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").strip()
            if line == "":
                break
            if line.startswith("-"):
                token = line[1:].split(None, 1)[0]
                if OID_RE.fullmatch(token):
                    prerequisites.add(token)
            else:
                token = line.split(None, 1)[0]
                if OID_RE.fullmatch(token):
                    advertised.add(token)
    has_base = base_oid in advertised or base_oid in prerequisites
    has_head = head_oid in advertised
    if not has_base or not has_head:
        raise RuntimeError(
            f"bundle header missing required OIDs (base={has_base}, head={has_head})"
        )
    return {
        "verified": True,
        "skipped": True,
        "headerVerified": True,
        "baseRefOid": base_oid,
        "headRefOid": head_oid,
        "changedFiles": [],
    }


# 【補足】bundle から git ワークスペースを作る。グローバル/システムの git 設定を読ませない最小限の
# 環境変数で git を実行し、unbundle → base/head が実在するコミットかを確認 → head を detached で
# チェックアウト → base..head の変更ファイル一覧を取得、の順に処理する。
# 戻り値の changedFiles はレポート（report.md の「Changed files in bundle」）に使われる。
def materialize_bundle(bundle_path, repo_dir, base_oid, head_oid):
    if not OID_RE.fullmatch(base_oid) or not OID_RE.fullmatch(head_oid):
        raise RuntimeError("baseRefOid and headRefOid must be 40-char lowercase hex")
    bundle_path = Path(bundle_path).resolve()
    repo_dir = Path(repo_dir).resolve()
    os.makedirs(repo_dir, mode=0o700, exist_ok=True)
    git_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(Path(repo_dir).parent),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }

    def run_git(args):
        res = subprocess.run(
            ["git", "-C", str(repo_dir), *args],
            env=git_env,
            text=True,
            capture_output=True,
            timeout=120,
        )
        if res.returncode != 0:
            raise RuntimeError(
                f"git {' '.join(args)} failed (rc={res.returncode}): {res.stderr.strip()}"
            )
        return res.stdout.strip()

    run_git(["init", "-q"])
    run_git(["bundle", "unbundle", str(bundle_path)])
    resolved_base = run_git(["rev-parse", "--verify", f"{base_oid}^{{commit}}"])
    resolved_head = run_git(["rev-parse", "--verify", f"{head_oid}^{{commit}}"])
    if resolved_base != base_oid or resolved_head != head_oid:
        raise RuntimeError(
            f"bundle OID mismatch: base={resolved_base}, head={resolved_head}"
        )
    run_git(["checkout", "-q", "--detach", head_oid])
    checked_head = run_git(["rev-parse", "HEAD"])
    if checked_head != head_oid:
        raise RuntimeError(f"checked-out HEAD {checked_head} != {head_oid}")
    diff_stat = run_git(["diff", "--name-only", f"{base_oid}..{head_oid}"])
    changed_files = [line for line in diff_stat.splitlines() if line]
    return {
        "verified": True,
        "repoDir": str(repo_dir),
        "baseRefOid": resolved_base,
        "headRefOid": checked_head,
        "changedFiles": changed_files,
    }


def _force_write_text(path, text):
    """Writes a harness-owned artifact even if a workload replaced the path
    with a symlink, directory, FIFO, or other special file."""
    # （訳）ワークロードがパスをシンボリックリンク・ディレクトリ・FIFO などの特殊ファイルに
    # 置き換えていても、ハーネス（このスクリプト）が所有する成果物を確実に書き込む。
    # 【補足】ワークロードは信頼できない PR コードを実行するので、ログの出力先にシンボリックリンクを置いて
    # 別ファイルを上書きさせる、といった細工を想定し、既存のものを消してから書く。
    p = Path(path)
    if p.is_symlink():
        p.unlink()
    elif p.is_dir():
        shutil.rmtree(p)
    elif p.exists():
        p.unlink()
    p.write_text(text, encoding="utf-8")


# 【補足】ゲストの実行状況（分離確認・エントロピー・展開結果・ブリッジ URL など）を
# artifacts_dir/logs/guest-runtime.json に書く。ワークロード実行前に呼ばれ、ワークロードからも参照できる。
def write_runtime_log(
    artifacts_dir,
    *,
    manifest,
    isolation,
    entropy_status,
    materialized,
    bridge_url,
    model_probe_status,
    checks,
    dep_gateway_health=None,
):
    os.makedirs(artifacts_dir, mode=0o700, exist_ok=True)
    logs_dir = Path(artifacts_dir) / "logs"
    if logs_dir.is_symlink() or (logs_dir.exists() and not logs_dir.is_dir()):
        logs_dir.unlink()
    logs_dir.mkdir(mode=0o700, exist_ok=True)
    runtime_log = {
        "schemaVersion": "verify-pr-guest-runtime-v1",
        "runId": manifest["runId"],
        "repo": manifest["repo"],
        "prNumber": manifest["prNumber"],
        "baseRefOid": manifest["baseRefOid"],
        "headRefOid": manifest["headRefOid"],
        "bundleSha256": manifest["bundleSha256"],
        "bundleBytes": manifest["bundleBytes"],
        "isolation": isolation,
        "entropy": entropy_status,
        "materialized": materialized,
        "hasModelProxy": manifest["modelProxy"] is not None,
        "hasDepGateway": manifest.get("depGateway") is not None,
        "depGatewayHealth": dep_gateway_health,
        "bridgeUrl": bridge_url,
        "modelProbeStatus": model_probe_status,
        "checks": checks,
        "error": None,
    }
    _force_write_text(
        logs_dir / "guest-runtime.json",
        json.dumps(runtime_log, indent=2) + "\n",
    )


def build_self_test_payloads(
    *,
    manifest,
    isolation,
    entropy_status,
    materialized,
    model_health,
    bridge_url,
    model_probe_status,
    error_message=None,
    include_model_probe=True,
    skill_digest=None,
):
    """Builds harness-authored inconclusive diagnostic artifacts in process memory
    so neither a failing workload nor a detached setsid descendant can overwrite
    uploaded bytes on disk."""
    # （訳）ハーネスが作る「判定不能（inconclusive）」の診断用成果物をプロセスのメモリ上で組み立てる。
    # これにより、失敗したワークロードや setsid で切り離された子孫プロセスが、アップロードされる
    # ディスク上のバイト列を上書きすることはできない。
    # 【補足】戻り値は「ファイル名 → bytes」の辞書（verdict.txt / assertions.json / report.md /
    # comment.md / logs/guest-runtime.json）。checks には必ず workload-completed=False が入るため、
    # 判定は常に inconclusive になる（自己テストやエラー時に合格と誤認させないため）。
    checks = [
        {"name": "entropy-injected", "ok": bool(entropy_status.get("written"))},
        {"name": "guest-no-nic", "ok": bool(isolation.get("noNic"))},
        {
            "name": "guest-no-directory-share",
            "ok": not bool(isolation.get("hasDirectoryShare")),
        },
        {
            "name": "bundle-verified",
            "ok": bool(materialized and materialized.get("verified")),
        },
    ]
    if manifest["modelProxy"] is not None:
        checks.append(
            {"name": "model-proxy-health-nonce", "ok": model_health is not None}
        )
        if include_model_probe:
            checks.append(
                {"name": "model-proxy-probe", "ok": model_probe_status == 200}
            )
    checks.append({"name": "workload-completed", "ok": False})
    if error_message is not None:
        checks.append({"name": "guest-lifecycle-error", "ok": False})

    failed = [c for c in checks if not c["ok"]]
    verdict = "inconclusive"
    passed_count = len(checks) - len(failed)
    total_count = len(checks)

    def _failure_reason(check_name):
        if check_name == "guest-lifecycle-error" and error_message:
            return error_message
        if check_name == "workload-completed":
            return (
                error_message
                if error_message
                else "no verification workload was executed (guest self-test only)"
            )
        return f"guest check failed: {check_name}"

    assertions_text = (
        json.dumps(
            {
                "pass": passed_count,
                "fail": len(failed),
                "total": total_count,
                "failures": [
                    {
                        "id": c["name"],
                        "attribution": "harness",
                        "reason": _failure_reason(c["name"]),
                    }
                    for c in failed
                ],
            },
            indent=2,
        )
        + "\n"
    )
    if materialized is None or materialized.get("skipped"):
        changed_display = "unknown"
    else:
        changed_display = str(len(materialized.get("changedFiles", [])))
    report_lines = [
        f"{verdict} · {passed_count} passed · {len(failed)} failed · {total_count} total · {manifest['headRefOid']}",
        "",
        "## Methodology",
        "",
        "**Boundary.** Hardware-isolated microVM executed by verify-pr-vm-guest-runner.",
        "",
        f"- Run ID: `{manifest['runId']}`",
        f"- Base OID: `{manifest['baseRefOid']}`",
        f"- Head OID: `{manifest['headRefOid']}`",
        f"- Changed files in bundle: {changed_display}",
    ]
    if error_message:
        report_lines.append(f"- Guest lifecycle error: `{error_message}`")
    report_lines.append("")
    comment_lines = [
        f"{verdict} ({passed_count}/{total_count} guest checks passed for `{manifest['headRefOid']}`)"
    ]
    if skill_digest is not None:
        comment_lines.extend(
            [
                "",
                f"_— verify-pr-guest-runner via Qwen Code /verify-pr (v0.28.7; skill {skill_digest})_",
            ]
        )
    runtime_log = {
        "schemaVersion": "verify-pr-guest-runtime-v1",
        "runId": manifest["runId"],
        "repo": manifest["repo"],
        "prNumber": manifest["prNumber"],
        "baseRefOid": manifest["baseRefOid"],
        "headRefOid": manifest["headRefOid"],
        "bundleSha256": manifest["bundleSha256"],
        "bundleBytes": manifest["bundleBytes"],
        "isolation": isolation,
        "entropy": entropy_status,
        "materialized": materialized,
        "hasModelProxy": manifest["modelProxy"] is not None,
        "bridgeUrl": bridge_url,
        "modelProbeStatus": model_probe_status,
        "checks": checks,
        "error": error_message,
    }
    return {
        "verdict.txt": f"{verdict}\n".encode("utf-8"),
        "assertions.json": assertions_text.encode("utf-8"),
        "report.md": "\n".join(report_lines).encode("utf-8"),
        "comment.md": ("\n".join(comment_lines) + "\n").encode("utf-8"),
        "logs/guest-runtime.json": (json.dumps(runtime_log, indent=2) + "\n").encode(
            "utf-8"
        ),
    }


def upload_memory_artifacts(vsock_mod, upload_ns, artifacts_map):
    """Streams in-memory artifact bytes directly to the host collector using the
    exact same frame protocol as `cmd_upload_artifacts`."""
    # （訳）メモリ上の成果物のバイト列を、`cmd_upload_artifacts` とまったく同じフレームプロトコルで
    # ホストのコレクターへ直接ストリーム送信する。
    # 【補足】送信順: GREETING → ACK 受信 → H(report-v1) → ファイルごとに B(サイズ+名前) / C(チャンク)… /
    # E(SHA-256) → R（ラウンド終了）→ 応答が `O` で始まれば成功。受信側は scripts/verify-pr-vm-collector.mjs。
    # struct.pack(">Q", n) はビッグエンディアンの uint64 へのパック。
    names = sorted(artifacts_map.keys())
    chunk_size = getattr(vsock_mod, "UPLOAD_CHUNK_SIZE", 2048)
    with vsock_mod.connect_endpoint(upload_ns, timeout=30.0) as sock:
        sock.sendall(vsock_mod.GREETING)
        ack = vsock_mod.recv_exact(sock, len(vsock_mod.ACK))
        if ack != vsock_mod.ACK:
            raise RuntimeError(f"unexpected collector ack: {ack!r}")
        vsock_mod.send_frame(sock, "H", b"report-v1")
        for rel_name in names:
            raw = artifacts_map[rel_name]
            if isinstance(raw, str):
                raw = raw.encode("utf-8")
            vsock_mod.send_frame(
                sock,
                "B",
                struct.pack(">Q", len(raw)) + rel_name.encode("utf-8"),
            )
            digest = hashlib.sha256(raw).hexdigest().encode("ascii")
            for offset in range(0, len(raw), chunk_size):
                vsock_mod.send_frame(sock, "C", raw[offset : offset + chunk_size])
            vsock_mod.send_frame(sock, "E", digest)
        vsock_mod.send_frame(sock, "R", b"")
        reply = sock.recv(256)
        if not reply.startswith(b"O"):
            raise RuntimeError(f"collector rejected round: {reply!r}")
    sys.stdout.write(json.dumps({"uploaded": names, "ok": True}) + "\n")
    return 0


# 【補足】CID・タイムアウトは正の整数、各ポートは 1..MAX_VSOCK_PORT であることを検証する。
# Python では bool が int のサブクラスなので、True/False を数値として受け入れないよう明示的に除外している。
def _validate_runtime_args(args):
    for name in ("cid", "workload_timeout"):
        val = getattr(args, name)
        if not isinstance(val, int) or isinstance(val, bool) or val <= 0:
            raise RuntimeError(f"invalid --{name.replace('_', '-')}: expected positive integer")
    for name in ("collector_port", "input_port", "model_port", "dep_port"):
        val = getattr(args, name)
        if (
            not isinstance(val, int)
            or isinstance(val, bool)
            or not (1 <= val <= MAX_VSOCK_PORT)
        ):
            raise RuntimeError(
                f"invalid --{name.replace('_', '-')}: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
            )


# 【補足】ゲストラウンド全体を実行するメイン処理（モジュール docstring の手順 1〜7）。
# 戻り値はワークロードの終了コード（自己テスト時は None の可能性）。どこで例外が起きても finally で
# ブリッジを止め、可能な限り成果物（成功時はワークロードの出力ディレクトリ、失敗時はメモリ上の
# inconclusive レポート）をコレクターへ送ってから例外を再送出する。
def run_guest_round(args):
    _validate_runtime_args(args)
    vsock_script = resolve_vsock_script(args.vsock_script)
    vsock_mod = load_vsock_module(vsock_script)

    work_root = (
        Path(args.work_dir)
        if args.work_dir
        else Path(tempfile.mkdtemp(prefix="qc-guest-"))
    )
    work_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    work_root = work_root.resolve()
    inputs_dir = work_root / "inputs"
    repo_dir = work_root / "repo"
    repo_dir.mkdir(mode=0o700, exist_ok=True)
    artifacts_dir = work_root / "artifacts"
    artifacts_dir.mkdir(mode=0o700, exist_ok=True)

    # 1. Fetch manifest + bundle via vsock input port (53)
    # 手順 1。vsock の入力ポート 53 からマニフェストとバンドルを取得する。
    fetch_ns = argparse.Namespace(
        cid=args.cid,
        port=args.input_port,
        unix=args.unix_input,
        out=str(inputs_dir),
    )
    rc_fetch = vsock_mod.cmd_fetch_inputs(fetch_ns)
    if rc_fetch != 0:
        raise RuntimeError(f"fetch-inputs failed with rc={rc_fetch}")

    manifest = json.loads((inputs_dir / "manifest.json").read_text(encoding="utf-8"))
    entropy_hex = (inputs_dir / "entropy.hex").read_text(encoding="utf-8").strip()
    bundle_path = inputs_dir / "round.bundle"

    # 2. Mix host-supplied entropy into /dev/urandom
    # 手順 2。ホストから渡されたエントロピーを /dev/urandom に混ぜる。
    entropy_status = inject_entropy(entropy_hex, urandom_path=args.urandom_path)

    # 3. Inspect guest isolation invariants
    # 手順 3。ゲストの分離に関する不変条件を確認する。
    isolation = inspect_guest_isolation(
        sys_net_dir=args.sys_net_dir,
        proc_mounts=args.proc_mounts,
    )

    workload_path = args.workload
    if workload_path is None:
        if os.path.isfile("/opt/qwen/workload.sh"):
            workload_path = "/opt/qwen/workload.sh"
        elif os.path.isfile("/opt/qwen/guest-workload.py"):
            workload_path = "/opt/qwen/guest-workload.py"
    # Anchor only relative paths containing a path separator to the launch
    # directory via os.path.join(os.getcwd(), ...) — avoiding both symlink
    # dereferencing (preserving $0) and lexical normpath collapsing of `..`
    # across directory symlinks — while keeping bare-command PATH lookup intact.
    # パス区切りを含む相対パスだけを os.path.join(os.getcwd(), ...) で起動ディレクトリに
    # 結び付ける。シンボリックリンクを解決せず $0 を保ち、ディレクトリのリンクをまたぐ ..
    # を normpath で字面だけから縮約することも防ぐ。パスの付かないコマンド名は従来どおり
    # PATH から検索する。
    if (
        workload_path is not None
        and not os.path.isabs(workload_path)
        and (
            os.path.sep in workload_path
            or (os.path.altsep and os.path.altsep in workload_path)
        )
    ):
        workload_path = os.path.join(os.getcwd(), workload_path)

    materialized = None
    bridge_proc = None
    bridge_url = None
    model_health = None
    model_probe_status = None
    dep_bridge_proc = None
    dep_bridge_url = None
    dep_gateway_health = None
    workload_rc = 0
    round_error = None
    # Never default upload_dir to artifacts_dir: a workload's directory only
    # becomes upload-eligible after the workload completes with exit code 0.
    # upload_dir の既定値に artifacts_dir を使ってはならない。ワークロードのディレクトリを
    # アップロードできるようになるのは、ワークロードが終了コード 0 で完了した後だけである。
    upload_dir = None
    upload_payload = None

    skill_digest = getattr(args, "skill_digest", None)
    if skill_digest is not None and not SKILL_DIGEST_RE.fullmatch(skill_digest):
        raise RuntimeError(f"invalid skill digest: {skill_digest!r}")

    try:
        # Fail-closed gate for workload rounds before materialization or execution
        # ワークロードを実行するラウンドでは、ワークスペースの展開や実行の前に検査し、
        # 条件を確認できなければ先に進めない。
        if workload_path is not None:
            breaches = []
            if not entropy_status["written"]:
                breaches.append(
                    f"entropy-write-failed:{entropy_status.get('error') or 'unwritten'}"
                )
            if not isolation["noNic"]:
                breaches.append(
                    f"non-loopback-nic:{','.join(isolation['nonLoopbackInterfaces']) or 'uninspected'}"
                )
            if isolation["hasDirectoryShare"]:
                breaches.append(
                    "shared-mount-detected"
                    if isolation["mountsInspected"]
                    else "mounts-uninspected"
                )
            if breaches:
                raise RuntimeError(f"guest isolation breach ({'; '.join(breaches)})")

        # 4. Materialize git workspace (or verify bundle header when --skip-materialize is requested)
        # 手順 4。Git ワークスペースを展開する。--skip-materialize が指定された場合は、
        # 代わりにバンドルのヘッダーを検証する。
        if args.skip_materialize:
            materialized = verify_bundle_header(
                bundle_path,
                manifest["baseRefOid"],
                manifest["headRefOid"],
            )
        else:
            materialized = materialize_bundle(
                bundle_path,
                repo_dir,
                manifest["baseRefOid"],
                manifest["headRefOid"],
            )

        # 5. Start loopback model-bridge when manifest.modelProxy is present
        # 手順 5。マニフェストに modelProxy があればループバックのモデルブリッジを起動する。
        proxy = manifest.get("modelProxy")
        if proxy is not None:
            raw_port = proxy.get("port")
            if raw_port is None:
                negotiated_port = args.model_port
            elif (
                isinstance(raw_port, int)
                and not isinstance(raw_port, bool)
                and 1 <= raw_port <= MAX_VSOCK_PORT
            ):
                negotiated_port = raw_port
            else:
                raise RuntimeError(
                    f"invalid manifest.modelProxy.port: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
                )
            bridge_proc, b_host, b_port = start_model_bridge(
                vsock_script,
                cid=args.cid,
                model_port=negotiated_port,
                unix_model=args.unix_model,
            )
            model_health = verify_model_proxy_health(b_host, b_port, proxy["nonce"])
            base_path = proxy.get("basePath") or "/v1"
            if not base_path.startswith("/"):
                base_path = "/" + base_path
            bridge_url = f"http://{b_host}:{b_port}{base_path}"

        # 5b. Start loopback dependency-gateway bridge when manifest.depGateway is present
        # 手順 5b。マニフェストに depGateway があればループバックの依存関係ゲートウェイの
        # ブリッジを起動する。
        dep_gw = manifest.get("depGateway")
        if dep_gw is not None:
            raw_dep_port = dep_gw.get("port")
            if raw_dep_port is None:
                negotiated_dep_port = args.dep_port
            elif (
                isinstance(raw_dep_port, int)
                and not isinstance(raw_dep_port, bool)
                and 1 <= raw_dep_port <= MAX_VSOCK_PORT
            ):
                negotiated_dep_port = raw_dep_port
            else:
                raise RuntimeError(
                    f"invalid manifest.depGateway.port: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
                )
            dep_bridge_proc, d_host, d_port = start_model_bridge(
                vsock_script,
                cid=args.cid,
                model_port=negotiated_dep_port,
                unix_model=args.unix_dep,
            )
            dep_gateway_health = verify_model_proxy_health(
                d_host, d_port, dep_gw["nonce"]
            )
            dep_bridge_url = f"http://{d_host}:{d_port}/t/{dep_gw['token']}"

        # 6. Run workload or built-in self-test
        # 手順 6。ワークロードまたは組み込みの自己テストを実行する。
        if workload_path:
            write_runtime_log(
                artifacts_dir,
                manifest=manifest,
                isolation=isolation,
                entropy_status=entropy_status,
                materialized=materialized,
                bridge_url=bridge_url,
                model_probe_status=model_probe_status,
                dep_gateway_health=dep_gateway_health,
                checks=[
                    {"name": "entropy-injected", "ok": True},
                    {"name": "guest-no-nic", "ok": True},
                    {"name": "guest-no-directory-share", "ok": True},
                    {"name": "bundle-verified", "ok": True},
                ],
            )
            workload_env = {
                "PATH": os.environ.get(
                    "PATH", "/opt/python/bin:/usr/local/bin:/usr/bin:/bin"
                ),
                "HOME": str(work_root),
                "TMPDIR": str(work_root),
                "LANG": "C.UTF-8",
                "LC_ALL": "C.UTF-8",
                "QWEN_VERIFY_RUN_ID": manifest["runId"],
                "QWEN_VERIFY_REPO": manifest["repo"],
                "QWEN_VERIFY_BASE_OID": manifest["baseRefOid"],
                "QWEN_VERIFY_HEAD_OID": manifest["headRefOid"],
                "QWEN_VERIFY_WORKSPACE": str(repo_dir),
                "QWEN_VERIFY_INPUTS_DIR": str(inputs_dir),
                "QWEN_VERIFY_ARTIFACTS_DIR": str(artifacts_dir),
            }
            if manifest.get("prNumber") is not None:
                workload_env["QWEN_VERIFY_PR_NUMBER"] = str(manifest["prNumber"])
            if args.skill_digest:
                workload_env["QWEN_VERIFY_SKILL_DIGEST"] = args.skill_digest
            derived_agent_timeout = (
                args.workload_timeout - 60
                if args.workload_timeout > 90
                else max(5, int(args.workload_timeout * 0.8))
            )
            workload_env["QWEN_VERIFY_AGENT_TIMEOUT"] = str(derived_agent_timeout)
            for opt_key in (
                "QWEN_VERIFY_CLI_BIN",
                "QWEN_VERIFY_AGENT_TIMEOUT",
                "QWEN_VERIFY_AGENT_USER",
                "QWEN_VERIFY_KEEP_ROOT",
                "QWEN_VERIFY_MODEL",
            ):
                if os.environ.get(opt_key):
                    workload_env[opt_key] = os.environ[opt_key]
            if os.environ.get("LD_LIBRARY_PATH"):
                workload_env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]
            if proxy is not None and bridge_url is not None:
                workload_env["OPENAI_BASE_URL"] = bridge_url
                workload_env["OPENAI_API_KEY"] = proxy["token"]
                workload_env["QWEN_VERIFY_MODEL_NONCE"] = proxy["nonce"]
                if proxy.get("model"):
                    workload_env["OPENAI_MODEL"] = proxy["model"]
            if dep_gw is not None and dep_bridge_url is not None:
                workload_env["QWEN_VERIFY_DEP_GATEWAY_URL"] = dep_bridge_url
                workload_env["QWEN_VERIFY_DEP_GATEWAY_ROUTES"] = ",".join(
                    dep_gw.get("routes") or []
                )
                workload_env["QWEN_VERIFY_DEP_NONCE"] = dep_gw["nonce"]
            # Run workload in its own session so a timeout kills the entire
            # process group instead of leaving orphaned children writing to artifacts_dir.
            # ワークロードは独立したセッションで実行する。タイムアウト時にプロセスグループ全体を
            # 終了させ、親を失った子プロセスが artifacts_dir に書き続けるのを防ぐ。
            workload_cmd = (
                [sys.executable, workload_path]
                if str(workload_path).endswith(".py")
                else [workload_path]
            )
            proc = subprocess.Popen(
                workload_cmd,
                cwd=str(repo_dir),
                env=workload_env,
                start_new_session=True,
            )
            try:
                workload_rc = proc.wait(timeout=args.workload_timeout)
            except subprocess.TimeoutExpired:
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
                raise
            if workload_rc != 0:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
                raise RuntimeError(f"workload exited with rc={workload_rc}")
            # Reap any remaining background children in the workload session
            # before uploading artifacts_dir so nothing can mutate files mid-upload.
            # artifacts_dir をアップロードする前に、ワークロードのセッションに残った
            # バックグラウンドの子プロセスをすべて回収し、アップロード中にファイルが変わらない
            # ようにする。
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            upload_dir = artifacts_dir
        else:
            if proxy is not None and bridge_url is not None:
                probe_req = urllib.request.Request(
                    f"{bridge_url.rstrip('/')}/chat/completions",
                    data=b'{"model":"verify-pr-self-test","messages":[]}',
                    headers={
                        "Authorization": f"Bearer {proxy['token']}",
                        "Content-Type": "application/json",
                    },
                    method="POST",
                )
                try:
                    with _DIRECT_HTTP_OPENER.open(probe_req, timeout=15.0) as resp:
                        resp.read(4096)
                        model_probe_status = resp.status
                except urllib.error.HTTPError as exc:
                    model_probe_status = exc.code
            # Self-test verifies plumbing only and never runs a PR workload, so
            # it streams an in-memory inconclusive report (workload-completed=false).
            # 自己テストは接続経路の動作だけを確認し、PR のワークロードは実行しない。そのため、
            # メモリー上の判定不能レポート（workload-completed=false）をストリーム送信する。
            upload_payload = build_self_test_payloads(
                manifest=manifest,
                isolation=isolation,
                entropy_status=entropy_status,
                materialized=materialized,
                model_health=model_health,
                bridge_url=bridge_url,
                model_probe_status=model_probe_status,
                skill_digest=skill_digest,
            )
    except Exception as exc:
        round_error = exc
        upload_dir = None
        # Build demoted inconclusive artifacts in memory so neither a stale
        # workload verdict, an ENOSPC disk, nor a detached setsid poller can
        # cause merge-ready to be uploaded.
        # 判定を「判定不能」に下げた成果物をメモリー上に作る。古いワークロード判定、
        # ディスク容量不足（ENOSPC）、setsid で切り離されたポーラーのいずれが起きても、
        # マージ可能という結果をアップロードしないためである。
        if upload_payload is None:
            upload_payload = build_self_test_payloads(
                manifest=manifest,
                isolation=isolation,
                entropy_status=entropy_status,
                materialized=materialized,
                model_health=model_health,
                bridge_url=bridge_url,
                model_probe_status=model_probe_status,
                error_message=str(exc),
                include_model_probe=(workload_path is None),
                skill_digest=skill_digest,
            )
        raise
    finally:
        stop_process(dep_bridge_proc)
        stop_process(bridge_proc)
        # 7. Upload only harness-approved artifacts (in-memory demoted/self-test
        # bytes or a completed rc==0 workload directory). If building demoted
        # artifacts failed, upload nothing rather than leaking stale files.
        # 手順 7。Harness が認めた成果物だけをアップロードする。対象はメモリー内の判定を下げた
        # 結果や自己テストのデータ、または終了コード 0 で完了したワークロードのディレクトリで
        # ある。判定を下げた成果物の作成に失敗したら、古いファイルを送るのを防ぐため何も
        # アップロードしない。
        if upload_payload is not None or upload_dir is not None:
            upload_ns = argparse.Namespace(
                cid=args.cid,
                port=args.collector_port,
                unix=args.unix_collector,
                dir=str(upload_dir) if upload_dir is not None else "",
            )
            try:
                if upload_payload is not None:
                    rc_upload = upload_memory_artifacts(
                        vsock_mod, upload_ns, upload_payload
                    )
                else:
                    rc_upload = vsock_mod.cmd_upload_artifacts(upload_ns)
                if rc_upload != 0 and round_error is None:
                    raise RuntimeError(f"upload-artifacts failed with rc={rc_upload}")
            except Exception as upload_exc:
                if round_error is None:
                    raise
                sys.stderr.write(
                    f"guest-runner: artifact upload after error failed: {upload_exc}\n"
                )
    return workload_rc


# 【補足】コマンドライン引数の定義。`--unix-*` はテスト用に vsock の代わりに Unix ソケットを使う指定。
# `--from-cmdline` を付けると /proc/cmdline の qwen.* 値で上書きされる（apply_cmdline_overrides）。
def build_arg_parser():
    parser = argparse.ArgumentParser(
        description="Standard guest lifecycle runner for NIC-less /verify-pr microVMs"
    )
    parser.add_argument("--from-cmdline", action="store_true")
    parser.add_argument("--cmdline-file", default="/proc/cmdline")
    parser.add_argument("--cid", type=int, default=DEFAULT_CID)
    parser.add_argument("--collector-port", type=int, default=DEFAULT_COLLECTOR_PORT)
    parser.add_argument("--input-port", type=int, default=DEFAULT_INPUT_PORT)
    parser.add_argument("--model-port", type=int, default=DEFAULT_MODEL_PORT)
    parser.add_argument("--dep-port", type=int, default=DEFAULT_DEP_PORT)
    parser.add_argument("--unix-collector", default=None)
    parser.add_argument("--unix-input", default=None)
    parser.add_argument("--unix-model", default=None)
    parser.add_argument("--unix-dep", default=None)
    parser.add_argument("--vsock-script", default=None)
    parser.add_argument("--work-dir", default=None)
    parser.add_argument("--skip-materialize", action="store_true")
    parser.add_argument("--workload", default=None)
    parser.add_argument("--workload-timeout", type=int, default=DEFAULT_WORKLOAD_TIMEOUT)
    parser.add_argument("--skill-digest", default=None)
    parser.add_argument("--urandom-path", default="/dev/urandom")
    parser.add_argument("--sys-net-dir", default="/sys/class/net")
    parser.add_argument("--proc-mounts", default="/proc/mounts")
    return parser


def _parse_positive_int(name, raw):
    if not isinstance(raw, str) or not re.fullmatch(r"[1-9][0-9]*", raw):
        raise RuntimeError(f"invalid cmdline qwen.{name}: expected positive integer")
    return int(raw)


def _parse_port(name, raw):
    val = _parse_positive_int(name, raw)
    if val > MAX_VSOCK_PORT:
        raise RuntimeError(
            f"invalid cmdline qwen.{name}: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
        )
    return val


def _parse_skill_digest(raw):
    if not isinstance(raw, str) or not SKILL_DIGEST_RE.fullmatch(raw):
        raise RuntimeError("invalid cmdline qwen.skill: expected 12-char lowercase hex")
    return raw


# 【補足】`--from-cmdline` 指定時、カーネルコマンドラインの qwen.* 値で引数を上書きする。
# カーネル引数はホストが決めた値なので、ポートや数値は厳格に検証してから採用する。
# workload はコマンドラインで明示されていない場合だけ上書きする。
def apply_cmdline_overrides(args):
    if not args.from_cmdline or not os.path.isfile(args.cmdline_file):
        return args
    text = Path(args.cmdline_file).read_text(encoding="utf-8", errors="replace")
    kv = parse_kernel_cmdline(text)
    if "cid" in kv:
        args.cid = _parse_positive_int("cid", kv["cid"])
    if "collector_port" in kv:
        args.collector_port = _parse_port("collector_port", kv["collector_port"])
    if "input_port" in kv:
        args.input_port = _parse_port("input_port", kv["input_port"])
    if "model_port" in kv:
        args.model_port = _parse_port("model_port", kv["model_port"])
    if "dep_port" in kv:
        args.dep_port = _parse_port("dep_port", kv["dep_port"])
    if "workload" in kv and args.workload is None:
        args.workload = kv["workload"]
    if "workload_timeout" in kv:
        args.workload_timeout = _parse_positive_int(
            "workload_timeout", kv["workload_timeout"]
        )
    if "skill" in kv:
        args.skill_digest = _parse_skill_digest(kv["skill"])
    if kv.get("skip_materialize") == "1":
        args.skip_materialize = True
    return args


def main(argv=None):
    parser = build_arg_parser()
    args = apply_cmdline_overrides(parser.parse_args(argv))
    return run_guest_round(args)


# 【補足】スクリプトとして直接実行されたときの入口。例外はメッセージだけ stderr に出し、終了コード 1。
if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        sys.stderr.write(f"guest-runner: {exc}\n")
        sys.exit(1)
