"""Hatch build hook for platform-tagged cua-driver wheels."""
# （上の docstring の訳）プラットフォーム固有タグ付きの cua-driver wheel を作るための Hatch ビルドフック。
# 【補足】このファイルの役割: pyproject.toml の [tool.hatch.build.targets.wheel.hooks.custom] で
# 指定され、hatchling が wheel をビルドする直前に CustomBuildHook.initialize() を呼ぶ。
# wheel にはネイティブバイナリ（qwen-cua-driver と UniFFI 共有ライブラリ）が同梱されるため、
# 「どの OS/CPU でも動く純 Python（py3-none-any）」ではなく、OS/CPU 固有のタグを付ける必要がある。
# タグは build_wheel.py が環境変数 CUA_DRIVER_WHEEL_TAG で渡す。

import os

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    """Apply the wheel tag selected by build_wheel.py."""

    # 【補足】（上の docstring の訳）build_wheel.py が選んだ wheel タグを適用する。
    # CUA_DRIVER_WHEEL_TAG が無ければ何もしない（hatchling の既定のタグになる）。
    # 例: "py3-none-manylinux_2_31_x86_64"。pure_python=False で「ネイティブを含む wheel」として扱わせる。
    def initialize(self, version: str, build_data: dict) -> None:
        wheel_tag = os.environ.get("CUA_DRIVER_WHEEL_TAG")
        if not wheel_tag:
            return

        build_data["tag"] = wheel_tag
        build_data["pure_python"] = False
