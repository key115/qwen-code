"""Tests for cua-driver wheel build helpers."""
# （上の docstring の訳）cua-driver の wheel ビルド補助スクリプトのテスト。
# 【補足】このファイルの役割: packages/cua-driver/python/build_wheel.py のテスト（pytest）。
# build_wheel.py は GitHub Release からプラットフォーム別のネイティブ成果物（CLI 実行ファイルと
# UniFFI 経由で Python から呼ぶ Rust SDK の共有ライブラリ）を取得し、Python の wheel（配布パッケージ）を作る。
# wheel のタグや同梱ファイル名を間違えると、pip が誤った OS にインストールしたり、
# import 時にライブラリが見つからなかったりするため、その値をここで固定している。

import importlib.util
from pathlib import Path


# 【補足】build_wheel.py はパッケージではなく単体スクリプトなので、通常の import ではなく
# importlib でファイルパスから直接モジュールとして読み込む（Java でいうリフレクションでクラスをロードする感覚）。
def load_build_wheel_module():
    module_path = Path(__file__).resolve().parents[1] / "build_wheel.py"
    spec = importlib.util.spec_from_file_location("build_wheel", module_path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


# 【補足】wheel タグ（例: py3-none-manylinux_2_31_x86_64）は pip がインストール可否を判断する目印。
# 「py3 = Python 3 全般 / none = CPython ABI 非依存 / 末尾 = OS と CPU」。macOS は Intel と Apple Silicon を
# 1 つにまとめた universal2、Linux は glibc 2.31 以上を要求する manylinux、arm64 は Linux では aarch64 と表記する点を確認する。
def test_wheel_tags_are_platform_specific():
    build_wheel = load_build_wheel_module()

    assert build_wheel.get_wheel_tag("darwin", "universal") == "py3-none-macosx_13_0_universal2"
    assert build_wheel.get_wheel_tag("linux", "x86_64") == "py3-none-manylinux_2_31_x86_64"
    assert build_wheel.get_wheel_tag("linux", "arm64") == "py3-none-manylinux_2_31_aarch64"
    assert build_wheel.get_wheel_tag("windows", "x86_64") == "py3-none-win_amd64"
    assert build_wheel.get_wheel_tag("windows", "arm64") == "py3-none-win_arm64"


# 【補足】各 OS のリリースアーカイブから取り出すファイル一覧の確認。CLI 実行ファイルと、
# OS ごとに拡張子の違う共有ライブラリ（macOS: .dylib / Linux: .so / Windows: .dll）が含まれること。
# Windows では UI Automation 用の補助実行ファイル（qwen-cua-driver-uia.exe）も必要。
# get_release_url は (ダウンロード URL, ファイル名リスト) のタプルを返し、`_` で URL を捨てている。
def test_release_archives_include_cli_and_uniffi_library():
    build_wheel = load_build_wheel_module()

    _, darwin_files = build_wheel.get_release_url("1.2.3", "darwin", "universal")
    _, linux_files = build_wheel.get_release_url("1.2.3", "linux", "x86_64")
    _, windows_files = build_wheel.get_release_url("1.2.3", "windows", "arm64")

    assert darwin_files == ["qwen-cua-driver", "libcua_driver_sdk.dylib"]
    assert linux_files == ["qwen-cua-driver", "libcua_driver_sdk.so"]
    assert windows_files == [
        "qwen-cua-driver.exe",
        "qwen-cua-driver-uia.exe",
        "cua_driver_sdk.dll",
    ]


# 【補足】pyproject.toml のライセンス表記が旧形式（`license = { text = "MIT" }`）のままであることを確認する。
# 新形式（PEP 639 の `license = "MIT"`）は古いアップロードツールや PyPI 側で受け付けられない場合があるため【推測】。
def test_license_metadata_stays_legacy_upload_compatible():
    pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
    pyproject_text = pyproject.read_text()

    assert 'license = { text = "MIT" }' in pyproject_text
    assert 'license = "MIT"' not in pyproject_text
