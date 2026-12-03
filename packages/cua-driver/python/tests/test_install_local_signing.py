# 【補足】このファイルの役割: macOS 向けローカル開発用インストーラー（packages/cua-driver/scripts/ の
# _install-local-rust.sh / install-local.ps1 と、署名処理の _local-signing.sh）の方針を検査する pytest。
# 背景: macOS ではアクセシビリティや画面収録の許可（TCC = Transparency, Consent, and Control）が
# アプリのコード署名に紐づく。ビルドのたびに変わる「ad-hoc 署名」（証明書なし、cdhash = コードのハッシュで識別）だと
# 再ビルドのたびに許可が無効になるため、証明書に基づく安定した署名を優先し、ad-hoc に落ちる場合は目立つ警告を出す。
# また、ローカル版はリリース版と別のアプリ ID・パス・サービス名を使い、互いを壊さないことも確認する。
# 多くのテストはスクリプトを実行せず、ソース文字列に特定の記述が含まれるかで検査している。
from pathlib import Path
import os
import subprocess


SCRIPTS_DIR = Path(__file__).resolve().parents[2] / "scripts"
SIGNING_HELPER = SCRIPTS_DIR / "_local-signing.sh"


# 【補足】_local-signing.sh を bash で source し、テストごとの shell_body を実行するヘルパー。
# shell_body の中で codesign などの外部コマンドを同名のシェル関数で上書き（スタブ化）し、
# 実際の署名や macOS 環境なしで署名方針の分岐だけを検証できるようにしている。
# check=False なので終了コードが非 0 でも例外にせず、呼び出し側で returncode と stderr を検査する。
def run_signing_policy(shell_body: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["SIGNING_HELPER"] = str(SIGNING_HELPER)
    return subprocess.run(
        ["/bin/bash", "-c", 'set -euo pipefail; source "$SIGNING_HELPER"; ' + shell_body],
        check=False,
        capture_output=True,
        text=True,
        env=env,
    )


# 【補足】`security find-identity` に `-v`（有効＝信頼チェーン検証済みのものだけ）を付けないことを確認する。
# インストーラーが作る自己署名証明書は信頼されていないため、`-v` を付けると見つからなくなってしまう。
def test_local_installer_accepts_untrusted_self_signed_identity() -> None:
    """The installer-created self-signed cert is usable even before trust-chain validation."""
    # （上の docstring の訳）インストーラーが作成した自己署名証明書は、信頼チェーンの検証前でも使える。
    script = (SIGNING_HELPER).read_text()

    assert "security find-identity -v -p codesigning" not in script
    assert script.count("security find-identity -p codesigning") >= 2


# 【補足】厳格モード（CUA_DRIVER_REQUIRE_STABLE_SIGNING=1）で証明書が使えない場合（ID が "-"）は、
# ad-hoc 署名（codesign_bounded のスタブが呼ばれたら 99 を返す）に進まずエラー終了し、
# 既存のインストールを変更しなかった旨と `--require-stable-signing` の案内を出すことを確認する。
# シェル側で sign_staged_local_app が失敗すれば `exit 90` しないので、returncode 0 が「期待どおり失敗した」意味になる。
def test_strict_local_signing_fails_before_ad_hoc_fallback() -> None:
    result = run_signing_policy(
        r"""
        OS=Darwin
        RED= GREEN= YELLOW= NORMAL=
        CUA_DRIVER_REQUIRE_STABLE_SIGNING=1
        ensure_local_signing_identity() { printf '%s' -; }
        clean_partial_bundle_signature() { :; }
        codesign_bounded() { echo "unexpected ad-hoc signing" >&2; return 99; }
        if sign_staged_local_app /staged.app /live.app; then exit 90; fi
        """
    )

    assert result.returncode == 0, result.stderr
    assert "stable macOS signing is required" in result.stderr
    assert "live installation was not changed" in result.stderr
    assert "--require-stable-signing" in result.stderr
    assert "unexpected ad-hoc signing" not in result.stderr


# 【補足】非厳格モードでは ad-hoc 署名にフォールバックするが、「次の再ビルドで許可が無効になる」ことを
# 目立つ WARNING として stderr に出すことを確認する。codesign のスタブは `-d`（署名情報の表示）時に
# cdhash を使った designated requirement（署名の識別条件）を返し、ad-hoc と判定させている。
def test_ad_hoc_fallback_is_prominent_and_reports_cdhash() -> None:
    result = run_signing_policy(
        r"""
        OS=Darwin
        RED= GREEN= YELLOW= NORMAL=
        CUA_DRIVER_REQUIRE_STABLE_SIGNING=0
        ensure_local_signing_identity() { printf '%s' -; }
        clean_partial_bundle_signature() { :; }
        codesign_bounded() { return 0; }
        codesign() {
            if [ "$1" = "-d" ]; then
                echo '# designated => cdhash H"0123456789ABCDEF"'
            fi
            return 0
        }
        sign_staged_local_app /staged.app /missing-live.app
        """
    )

    assert result.returncode == 0, result.stderr
    assert "WARNING: CuaDriverLocal.app was signed ad-hoc" in result.stderr
    assert "WILL become invalid on the next rebuild" in result.stderr
    assert "designated requirement uses cdhash" in result.stderr


# 【補足】designated requirement に "certificate leaf" が含まれる場合は証明書ベースの安定した署名と判定され、
# stdout に「stable local identity」で署名した旨が出ることを確認する。
def test_certificate_requirement_is_classified_as_stable() -> None:
    result = run_signing_policy(
        r"""
        OS=Darwin
        RED= GREEN= YELLOW= NORMAL=
        CUA_DRIVER_REQUIRE_STABLE_SIGNING=1
        ensure_local_signing_identity() { printf '%s' ABCDEF; }
        codesign_bounded() { return 0; }
        codesign() {
            if [ "$1" = "-d" ]; then
                echo 'designated => anchor trusted and certificate leaf[subject.CN] = "Qwen Cua Driver Local Signing"' >&2
            fi
            return 0
        }
        sign_staged_local_app /staged.app /missing-live.app
        """
    )

    assert result.returncode == 0, result.stderr
    assert "stable local identity" in result.stdout


# 【補足】インストール先にコピーした後のアプリの署名条件が、ステージング（コピー前）のものと一致するかを
# インストーラーが検証していることを確認する（コピー中に署名が壊れていないかのチェック）。
def test_installer_verifies_the_copied_designated_requirement() -> None:
    script = (SCRIPTS_DIR / "_install-local-rust.sh").read_text()

    assert 'INSTALLED_REQUIREMENT="$(designated_requirement "$APP_DEST")"' in script
    assert '[ "$INSTALLED_REQUIREMENT" = "$STAGED_REQUIREMENT" ]' in script
    assert "verified installed designated requirement: certificate-backed" in script
    assert "verified installed designated requirement: ad-hoc cdhash" in script


# 【補足】ローカル版はリリース版と別のアプリ名・Bundle ID・実行ファイル名を使い、
# `tccutil reset`（許可のリセット）も実行しないことを確認する。同じ ID だとリリース版の許可を壊してしまうため。
def test_local_installer_uses_a_separate_macos_identity() -> None:
    """Local rebuilds never replace or reset the release app identity (#2230)."""
    # （上の docstring の訳）ローカルでの再ビルドは、リリース版アプリの ID を置き換えたりリセットしたりしない（#2230）。
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "_install-local-rust.sh"
    ).read_text()

    assert 'APP_DEST="/Applications/QwenCuaDriverLocal.app"' in script
    assert 'CFBundleIdentifier -string "com.qwencode.cua-driver.local"' in script
    assert 'CFBundleExecutable -string "qwen-cua-driver-local"' in script
    assert "tccutil reset" not in script


# 【補足】macOS/Linux 版: 設定ディレクトリ、コマンド名、自動起動サービス名（launchd の plist / systemd の service）が
# ローカル版専用であり、リリース版のデーモンを停止する処理も含まないことを確認する。
def test_unix_local_installer_uses_separate_paths_and_autostart() -> None:
    """Local install state, command, and service names coexist with release."""
    # （上の docstring の訳）ローカル版のインストール状態・コマンド・サービス名は、リリース版と共存できる。
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "_install-local-rust.sh"
    ).read_text()

    assert 'HOME_DIR="${CUA_DRIVER_LOCAL_HOME:-$HOME/.qwen-cua-driver-local}"' in script
    assert "BIN_DIR/qwen-cua-driver-local" in script
    assert "com.qwencode.qwen-cua-driver-local.plist" in script
    assert "qwen-cua-driver-local.service" in script
    assert "stop_cua_driver_daemons" not in script


# 【補足】ビルド元の Git コミット（provenance: 出所情報）を埋め込むことの確認。未コミットの変更があれば `-dirty` を付ける。
# 既に CUA_DRIVER_SOURCE_SHA が設定されていれば（VM スナップショットからのビルドなど）それを優先する。
def test_unix_local_installer_always_embeds_source_provenance() -> None:
    """Local builds derive Git provenance but preserve VM snapshot overrides."""
    # （上の docstring の訳）ローカルビルドは Git から出所情報を導出するが、VM スナップショットによる上書きは尊重する。
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "_install-local-rust.sh"
    ).read_text()

    assert 'if [ -z "${CUA_DRIVER_SOURCE_SHA:-}" ]; then' in script
    assert "rev-parse --verify 'HEAD^{commit}'" in script
    assert "status --porcelain --untracked-files=normal" in script
    assert 'CUA_DRIVER_SOURCE_SHA="${CUA_DRIVER_SOURCE_SHA}-dirty"' in script
    assert "export CUA_DRIVER_SOURCE_SHA" in script


# 【補足】上のテストの Windows（PowerShell）版。
def test_windows_local_installer_always_embeds_source_provenance() -> None:
    """The Windows developer installer follows the same provenance contract."""
    # （上の docstring の訳）Windows の開発者向けインストーラーも同じ出所情報の契約に従う。
    script = (Path(__file__).resolve().parents[2] / "scripts" / "install-local.ps1").read_text()

    assert "IsNullOrWhiteSpace($env:CUA_DRIVER_SOURCE_SHA)" in script
    assert "rev-parse --verify 'HEAD^{commit}'" in script
    assert "status --porcelain --untracked-files=normal" in script
    assert '"$detectedSourceSha-dirty"' in script


# 【補足】Windows 版でも実行ファイル名・インストール先・設定ディレクトリ・常駐タスク名がローカル版専用であることを確認する。
def test_windows_local_installer_uses_separate_paths_and_autostart() -> None:
    script = (Path(__file__).resolve().parents[2] / "scripts" / "install-local.ps1").read_text()

    assert '$BinaryName  = "qwen-cua-driver-local.exe"' in script
    assert '"Programs\\Qwen\\qwen-cua-driver-local\\bin"' in script
    assert '".qwen-cua-driver-local"' in script
    assert '"qwen-cua-driver-local-serve"' in script
    assert r'$SourceSkills = Join-Path $RepoRoot "Skills\cua-driver"' in script
    assert r'$StagedSkills = Join-Path $VersionedDir "Skills\cua-driver"' in script
    assert "Repair-CuaDriverStaleDaemon" not in script


# 【補足】逆方向の確認: リリース版インストーラーがローカル版の成果物（アプリ・ディレクトリ・タスク）に触れないこと。
def test_release_installers_do_not_target_local_product_artifacts() -> None:
    scripts_dir = Path(__file__).resolve().parents[2] / "scripts"
    for name in ("_install-rust.sh", "install.ps1"):
        script = (scripts_dir / name).read_text()
        assert "QwenCuaDriverLocal" not in script
        assert ".qwen-cua-driver-local" not in script
        assert '"qwen-cua-driver-local-serve"' not in script
