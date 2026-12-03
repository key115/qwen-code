#!/usr/bin/env python3
"""Build the deterministic dotLottie source archive for ``cua.default``.

The checked-in ``cua.default.lottie`` is the canonical authoring artifact used
to produce the embedded ``cua.default.cua-theme``.  This script deliberately
uses only Python's standard library so contributors can reproduce the source
archive without a LottieFiles account or a browser editor.

The runtime applies two bounded effects after decoding the compiled theme:

* the approved blue tint key is replaced with the stable session color;
* the shared four-second float transform is applied to the composed theme.

Those effects are runtime concerns because they must stay synchronized across
all action layers. Delivery and target context is rendered by the host badge.
"""

# 日本語（上の docstring の訳）
# ``cua.default`` テーマ用の dotLottie ソースアーカイブを決定的（deterministic: 何度実行しても
# バイト単位で同じ出力）に生成する。
#
# リポジトリに置かれた ``cua.default.lottie`` は、組み込みの ``cua.default.cua-theme`` を作るための
# 正規の原本（authoring artifact）である。LottieFiles のアカウントやブラウザ上のエディタがなくても
# 貢献者がこのアーカイブを再現できるよう、このスクリプトは意図的に Python 標準ライブラリだけを使う。
#
# ランタイム（Rust 側）はコンパイル済みテーマをデコードした後、範囲の限られた 2 つの効果を適用する:
# * 承認済みの青色のティントキー（tint key: 置換対象の目印となる色）を、セッションごとに固定の色へ置き換える
# * 全アクション共通の 4 秒周期のふわふわ浮く変形（float transform）を合成済みテーマに適用する
#
# これらは全アクションレイヤーで同期させる必要があるためランタイムの責務になっている。
# 配信先（delivery）や操作対象（target）の情報は、ホスト側のバッジ（session_badge.rs）が描画する。
#
# 【補足】このファイルの役割:
# - AI エージェントがデスクトップを操作する際に画面上に表示する「エージェント用カーソル」の
#   アニメーション（Lottie 形式の JSON）を、コードで組み立てて .lottie（ZIP）に書き出す開発用ツール。
# - 出力物 cua.default.lottie は、`cargo run -p cursor-theme-cli -- build` で実行時用の
#   cua.default.cua-theme にコンパイルされ、それが src/theme_artifact.rs で埋め込み・デコードされる
#   （手順は assets/README.md）。実行時にこのスクリプトや Lottie JSON が読まれることはない（手動実行用）。
# - 使い方: `python3 build_default_theme.py [--output パス]`（省略時はこのファイルと同じフォルダに出力）。
# - Lottie JSON のキーは 1〜3 文字の略語（"ty"=種類, "nm"=名前, "ks"=変形/形状, "ip"/"op"=開始/終了フレーム,
#   "a"=アニメーションするか, "k"=値 など）なので、各関数のコメントで意味を補っている。

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any, Iterable, Sequence
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

# 【補足】アニメーションのキャンバスは 128x128 ピクセル、30 フレーム/秒。
# 色は Lottie の流儀で RGBA を 0〜1 の小数で表す。BLUE はランタイムがセッション色へ置換する
# 「ティントキー」の色なので、値を変えると Rust 側の置換が効かなくなる点に注意。
CANVAS = 128
FPS = 30
BLUE = [94 / 255, 192 / 255, 232 / 255, 1]
WHITE = [1, 1, 1, 1]
TRANSPARENT = [0, 0, 0, 0]

# 【補足】型エイリアス。Point は (x, y)。PathPoint は (頂点, 入りハンドル, 出ハンドル) の組で、
# ベジェ曲線の 1 頂点を表す（ハンドルは頂点からの相対座標）。
Point = tuple[float, float]
PathPoint = tuple[Point, Point, Point]


# 【補足】アニメーションしない固定値プロパティ（"a": 0 = 非アニメーション、"k" = 値）を作る。
def static(value: Any) -> dict[str, Any]:
    return {"a": 0, "k": value}


# 【補足】キーフレーム値は常に配列で書く必要があるため、スカラー値を 1 要素リストに包む。
def _value(value: Any) -> list[float]:
    if isinstance(value, (int, float)):
        return [value]
    return list(value)


def animated(
    values: Sequence[tuple[int, Any]],
    *,
    linear: bool = False,
) -> dict[str, Any]:
    # 【補足】(フレーム番号, 値) の列からキーフレームアニメーション（"a": 1）を作る。
    # 各キーフレームは "t"=時刻, "s"=開始値, "e"=次のキーフレームの値（終了値）を持ち、
    # "i"/"o" はイージング曲線（ベジェの制御点）。最後のキーフレームには "e" やイージングを付けない。
    # linear=True はほぼ直線的な補間、既定は出だしが速く終わりがゆっくりなイーズアウト気味の補間。
    # 例: animated([(0, 0), (7, 100)]) → 0〜7 フレームで不透明度 0→100 に変化。
    frames: list[dict[str, Any]] = []
    for index, (frame, value) in enumerate(values):
        item: dict[str, Any] = {"t": frame, "s": _value(value)}
        if index + 1 < len(values):
            item["e"] = _value(values[index + 1][1])
            if linear:
                item["i"] = {"x": [0.833], "y": [0.833]}
                item["o"] = {"x": [0.167], "y": [0.167]}
            else:
                item["i"] = {"x": [0.25], "y": [1.0]}
                item["o"] = {"x": [0.2], "y": [0.75]}
        frames.append(item)
    return {"a": 1, "k": frames}


def path_shape(
    points: Sequence[PathPoint],
    *,
    closed: bool = False,
    name: str = "Path",
) -> dict[str, Any]:
    # 【補足】ベジェパス図形（"ty": "sh"）を作る。Lottie は頂点 "v"、入りハンドル "i"、
    # 出ハンドル "o" を別々の配列で持つので、PathPoint の組を 3 つの配列に分解する。"c" は閉じたパスか。
    return {
        "ty": "sh",
        "nm": name,
        "ks": {
            "a": 0,
            "k": {
                "i": [[point[1][0], point[1][1]] for point in points],
                "o": [[point[2][0], point[2][1]] for point in points],
                "v": [[point[0][0], point[0][1]] for point in points],
                "c": closed,
            },
        },
    }


# 【補足】ハンドルなし（= 直線で結ぶ）の折れ線パスを座標列から作る簡易版。
def points(coordinates: Sequence[Point], *, closed: bool = False, name: str = "Path") -> dict[str, Any]:
    return path_shape(
        [((x, y), (0, 0), (0, 0)) for x, y in coordinates],
        closed=closed,
        name=name,
    )


# 【補足】楕円（"ty": "el"）と角丸矩形（"ty": "rc"）の図形。"p" は中心位置、"s" はサイズ、
# "d": 1 は描画方向（時計回り）を表す。
def ellipse(x: float, y: float, width: float, height: float, *, name: str) -> dict[str, Any]:
    return {
        "ty": "el",
        "nm": name,
        "p": static([x, y]),
        "s": static([width, height]),
        "d": 1,
    }


def rectangle(
    x: float,
    y: float,
    width: float,
    height: float,
    *,
    roundness: float = 0,
    name: str,
) -> dict[str, Any]:
    return {
        "ty": "rc",
        "nm": name,
        "p": static([x, y]),
        "s": static([width, height]),
        "r": static(roundness),
        "d": 1,
    }


# 【補足】線（stroke, "ty": "st"）と塗り（fill, "ty": "fl"）のスタイル。
# 線は "lc": 2 = 丸い線端（round cap）、"lj": 2 = 丸い角（round join）、"ml" = マイター上限。
# 不透明度 opacity は 0〜100 のパーセント表記。
def stroke(color: list[float], width: float, opacity: float = 100) -> dict[str, Any]:
    return {
        "ty": "st",
        "c": static(color),
        "o": static(opacity),
        "w": static(width),
        "lc": 2,
        "lj": 2,
        "ml": 4,
    }


def fill(color: list[float], opacity: float = 100) -> dict[str, Any]:
    return {"ty": "fl", "c": static(color), "o": static(opacity), "r": 1}


# 【補足】図形グループの末尾に必須の恒等変換（"ty": "tr"、移動 0・拡大 100%・回転 0）。
# 実際の動きはレイヤー側の変換（layer_transform）で付けるため、ここは常に無変換。
def shape_transform() -> dict[str, Any]:
    return {
        "ty": "tr",
        "p": static([0, 0]),
        "a": static([0, 0]),
        "s": static([100, 100]),
        "r": static(0),
        "o": static(100),
        "sk": static(0),
        "sa": static(0),
    }


def layer_transform(
    *,
    position: dict[str, Any] | None = None,
    scale: dict[str, Any] | None = None,
    rotation: dict[str, Any] | None = None,
    opacity: dict[str, Any] | None = None,
) -> dict[str, Any]:
    # 【補足】レイヤーの変換（"o"=不透明度, "r"=回転, "p"=位置, "a"=アンカー点, "s"=拡大率）。
    # 指定がなければキャンバス中央 (64, 64) を基準にした無変換になる。アンカーも中央なので、
    # 拡大・回転はキャンバス中央を中心に行われる。
    return {
        "o": opacity or static(100),
        "r": rotation or static(0),
        "p": position or static([64, 64]),
        "a": static([64, 64]),
        "s": scale or static([100, 100]),
    }


def shape_layer(
    index: int,
    name: str,
    shapes: Sequence[dict[str, Any]],
    frames: int,
    *,
    position: dict[str, Any] | None = None,
    scale: dict[str, Any] | None = None,
    rotation: dict[str, Any] | None = None,
    opacity: dict[str, Any] | None = None,
) -> dict[str, Any]:
    # 【補足】図形レイヤー（"ty": 4）を 1 枚作る。"ind" はレイヤー番号、"ip"/"op" は表示する
    # フレーム範囲（0〜frames で全期間表示）、"st" は開始時刻、"bm": 0 は通常の合成モード。
    return {
        "ddd": 0,
        "ind": index,
        "ty": 4,
        "nm": name,
        "sr": 1,
        "ks": layer_transform(
            position=position,
            scale=scale,
            rotation=rotation,
            opacity=opacity,
        ),
        "ao": 0,
        "shapes": [*shapes, shape_transform()],
        "ip": 0,
        "op": frames,
        "st": 0,
        "bm": 0,
    }


# 【補足】矢印カーソル本体の輪郭（閉じたベジェパス）。先端 (55, 30) は semantic_manifest() の
# "hotspot"（クリック位置に相当する点）と一致させてある。
CURSOR_PATH = path_shape(
    [
        ((55, 30), (0, 0), (-7, -2)),
        ((43, 41), (-1, -8), (0, 0)),
        ((64, 98), (0, 0), (3, 8)),
        ((77, 99), (-4, 7), (0, 0)),
        ((86, 79), (0, 0), (2, -4)),
        ((95, 70), (-4, 2), (0, 0)),
        ((108, 63), (0, 0), (7, -4)),
        ((107, 50), (7, 3), (0, 0)),
    ],
    closed=True,
    name="Cursor",
)


def cursor_layers(
    frames: int,
    *,
    position: dict[str, Any] | None = None,
    scale: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    # 【補足】カーソルのレイヤー群を作る。
    # 1. 太い線から細い線へ、ごく薄い青の線を 8 枚重ねて「光彩（glow）」をぼかしのように表現する
    #    （ぼかしフィルタを使わず線の重ね塗りで近似している）。
    # 2. 最後に青の塗り + 白の縁取りのカーソル本体を重ねる。
    # position/scale を渡すと全レイヤーに同じ動きを付けられる（ドラッグ・クリック時の揺れなど）。
    layers: list[dict[str, Any]] = []
    index = 1
    for width, opacity in [
        (44, 2.0),
        (36, 2.4),
        (29, 3.0),
        (23, 3.8),
        (18, 4.8),
        (14, 6.0),
        (10, 7.5),
        (7, 9.5),
    ]:
        layers.append(
            shape_layer(
                index,
                f"Cursor glow {width}",
                [CURSOR_PATH, stroke(BLUE, width, opacity)],
                frames,
                position=position,
                scale=scale,
            )
        )
        index += 1
    layers.append(
        shape_layer(
            index,
            "Cursor body",
            [CURSOR_PATH, fill(BLUE), stroke(WHITE, 5)],
            frames,
            position=position,
            scale=scale,
        )
    )
    return layers


def cue_layers(
    start_index: int,
    name: str,
    geometry: Sequence[dict[str, Any]],
    frames: int,
    *,
    width: float = 4,
    position: dict[str, Any] | None = None,
    scale: dict[str, Any] | None = None,
    rotation: dict[str, Any] | None = None,
    opacity: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    # 【補足】カーソルの横に出す「アクションの合図（cue）」アイコン（クリックの放射線、スクロール矢印等）
    # のレイヤー群を作る。カーソルと同じく 3 段構成:
    # 1. 太さを広げた薄い青線 4 枚で光彩
    # 2. 白い縁取り線
    # 3. 一番上に青い線（本体）
    # 同じ geometry（図形）を線幅違いで重ねることで、どんな背景でも見やすいアイコンになる。
    layers: list[dict[str, Any]] = []
    index = start_index
    for expansion, glow_opacity in [(13, 2.4), (9, 3.1), (6, 4.0), (3, 5.2)]:
        layers.append(
            shape_layer(
                index,
                f"{name} glow {expansion}",
                [*geometry, stroke(BLUE, width + expansion, glow_opacity)],
                frames,
                position=position,
                scale=scale,
                rotation=rotation,
                opacity=opacity,
            )
        )
        index += 1
    layers.append(
        shape_layer(
            index,
            f"{name} outline",
            [*geometry, stroke(WHITE, width + 1.5)],
            frames,
            position=position,
            scale=scale,
            rotation=rotation,
            opacity=opacity,
        )
    )
    index += 1
    layers.append(
        shape_layer(
            index,
            f"{name} color",
            [*geometry, stroke(BLUE, max(width - 1, 1.5))],
            frames,
            position=position,
            scale=scale,
            rotation=rotation,
            opacity=opacity,
        )
    )
    return layers


# 【補足】Lottie アニメーション 1 本分のトップレベル JSON を作る。
# Lottie では layers 配列の先頭が最前面になるため、「下から順に積んだ」リストを reversed() で
# 反転している（呼び出し側はカーソル → 合図アイコンの順に渡すので、合図が上に描かれる）。
def lottie(name: str, frames: int, layers: Sequence[dict[str, Any]]) -> dict[str, Any]:
    return {
        "v": "5.12.2",
        "fr": FPS,
        "ip": 0,
        "op": frames,
        "w": CANVAS,
        "h": CANVAS,
        "nm": name,
        "ddd": 0,
        "assets": [],
        "layers": list(reversed(layers)),
        "markers": [],
    }


# 【補足】以下の action_* 関数は、エージェントの操作種別（観察・クリック・ドラッグ・スクロール・
# 文字入力・キー入力・画面遷移・アプリ起動・転送・録画・システム操作）ごとのアニメーションを作る。
# 共通パターン: geometry で合図アイコンの形を定義し、cue_layers() に位置・拡大・不透明度の
# キーフレームを渡し、cursor_layers() と合わせて lottie() で 1 本にまとめる。
# idle は 1 フレームだけの静止画（何もしていない状態のカーソル）。
def action_idle() -> dict[str, Any]:
    return lottie("action_idle", 1, cursor_layers(1))


def action_observe() -> dict[str, Any]:
    frames = 48
    geometry = [
        path_shape(
            [
                ((38, 28), (0, 0), (-11, 1)),
                ((20, 49), (0, -11), (0, 0)),
            ],
            name="Observe inner",
        ),
        path_shape(
            [
                ((42, 19), (0, 0), (-19, 0)),
                ((11, 51), (0, -18), (0, 0)),
            ],
            name="Observe outer",
        ),
    ]
    cue = cue_layers(
        20,
        "Observe",
        geometry,
        frames,
        position=static([72, 54]),
        scale=animated([(0, [88, 88]), (24, [100, 100]), (48, [108, 108])]),
        opacity=animated([(0, 0), (7, 100), (34, 100), (44, 0), (48, 0)]),
    )
    return lottie("action_observe", frames, [*cursor_layers(frames), *cue])


def action_click() -> dict[str, Any]:
    frames = 20
    geometry = [
        points([(35, 20), (34, 11)], name="Click upper"),
        points([(27, 25), (19, 19)], name="Click middle"),
        points([(25, 34), (15, 34)], name="Click lower"),
    ]
    cursor_scale = animated(
        [(0, [100, 100]), (7, [93, 93]), (12, [103, 103]), (20, [100, 100])]
    )
    cue = cue_layers(
        20,
        "Click",
        geometry,
        frames,
        position=static([74, 67]),
        scale=animated([(0, [110, 110]), (8, [130, 130]), (20, [150, 150])]),
        opacity=animated([(0, 0), (4, 100), (11, 100), (20, 0)]),
    )
    return lottie(
        "action_click",
        frames,
        [*cursor_layers(frames, scale=cursor_scale), *cue],
    )


def action_drag() -> dict[str, Any]:
    frames = 48
    movement = animated(
        [(0, [64, 64]), (8, [64, 64]), (30, [71, 67]), (40, [71, 67]), (48, [64, 64])]
    )
    geometry = [
        points([(28, 38), (16, 35)], name="Drag upper"),
        points([(26, 48), (12, 45)], name="Drag lower"),
    ]
    cue = cue_layers(
        20,
        "Drag",
        geometry,
        frames,
        position=movement,
        opacity=animated([(0, 20), (15, 100), (36, 100), (48, 20)]),
    )
    return lottie(
        "action_drag",
        frames,
        [*cursor_layers(frames, position=movement), *cue],
    )


def action_scroll() -> dict[str, Any]:
    frames = 48
    geometry = [
        points([(23, 31), (31, 22), (39, 31)], name="Scroll up"),
        points([(23, 49), (31, 58), (39, 49)], name="Scroll down"),
    ]
    cue = cue_layers(
        20,
        "Scroll",
        geometry,
        frames,
        position=animated([(0, [59, 68]), (24, [59, 60]), (48, [59, 68])]),
        opacity=animated([(0, 42), (24, 100), (48, 42)]),
    )
    return lottie("action_scroll", frames, [*cursor_layers(frames), *cue])


def action_text() -> dict[str, Any]:
    frames = 48
    geometry = [
        points([(31, 22), (31, 58)], name="Text stem"),
        points([(24, 22), (38, 22)], name="Text top"),
        points([(24, 58), (38, 58)], name="Text bottom"),
    ]
    cue = cue_layers(
        20,
        "Text",
        geometry,
        frames,
        position=static([60, 64]),
        opacity=animated(
            [(0, 100), (16, 100), (17, 18), (30, 18), (31, 100), (48, 100)],
            linear=True,
        ),
    )
    return lottie("action_text", frames, [*cursor_layers(frames), *cue])


def action_key() -> dict[str, Any]:
    frames = 48
    geometry = [
        rectangle(28, 39, 28, 28, roundness=6, name="Key cap"),
        points([(23, 32), (23, 46)], name="Key stem"),
        points([(24, 39), (33, 32)], name="Key upper"),
        points([(25, 39), (34, 46)], name="Key lower"),
    ]
    cue = cue_layers(
        20,
        "Key",
        geometry,
        frames,
        width=3.5,
        position=animated([(0, [55, 64]), (8, [55, 67]), (17, [55, 63]), (26, [55, 64]), (48, [55, 64])]),
        scale=animated([(0, [100, 100]), (8, [92, 92]), (17, [103, 103]), (26, [100, 100]), (48, [100, 100])]),
        opacity=animated([(0, 0), (4, 100), (30, 100), (42, 0), (48, 0)]),
    )
    return lottie("action_key", frames, [*cursor_layers(frames), *cue])


def action_navigate() -> dict[str, Any]:
    frames = 48
    geometry = [
        points([(15, 29), (25, 40), (15, 51)], name="Navigate first"),
        points([(29, 29), (39, 40), (29, 51)], name="Navigate second"),
    ]
    cue = cue_layers(
        20,
        "Navigate",
        geometry,
        frames,
        position=animated([(0, [54, 64]), (18, [59, 64]), (30, [63, 64]), (48, [63, 64])]),
        opacity=animated([(0, 0), (8, 100), (28, 100), (42, 0), (48, 0)]),
    )
    return lottie("action_navigate", frames, [*cursor_layers(frames), *cue])


def action_app() -> dict[str, Any]:
    frames = 48
    geometry = [
        rectangle(x, y, 10, 10, roundness=2, name=f"App {x} {y}")
        for x, y in [(18, 31), (34, 31), (18, 47), (34, 47)]
    ]
    cue = cue_layers(
        20,
        "App",
        geometry,
        frames,
        width=3.5,
        position=static([59, 64]),
        scale=animated([(0, [20, 20]), (14, [112, 112]), (24, [100, 100]), (48, [100, 100])]),
        opacity=animated([(0, 0), (8, 100), (34, 100), (44, 0), (48, 0)]),
    )
    return lottie("action_app", frames, [*cursor_layers(frames), *cue])


def action_transfer() -> dict[str, Any]:
    frames = 48
    geometry = [
        points([(22, 50), (22, 20), (14, 28), (22, 20), (30, 28)], name="Transfer up"),
        points([(37, 28), (37, 58), (29, 50), (37, 58), (45, 50)], name="Transfer down"),
    ]
    cue = cue_layers(
        20,
        "Transfer",
        geometry,
        frames,
        position=animated([(0, [55, 70]), (24, [55, 58]), (48, [55, 70])]),
        opacity=animated([(0, 38), (24, 100), (48, 38)]),
    )
    return lottie("action_transfer", frames, [*cursor_layers(frames), *cue])


def action_record() -> dict[str, Any]:
    frames = 48
    ring = cue_layers(
        20,
        "Record ring",
        [ellipse(29, 39, 34, 34, name="Record ring")],
        frames,
        position=static([52, 64]),
    )
    dot_scale = animated([(0, [72, 72]), (24, [114, 114]), (48, [72, 72])])
    dot_opacity = animated([(0, 42), (24, 100), (48, 42)])
    dot_geometry = [ellipse(29, 39, 10, 10, name="Record dot")]
    dot = [
        shape_layer(
            30,
            "Record dot outline",
            [*dot_geometry, fill(BLUE), stroke(WHITE, 3)],
            frames,
            position=static([52, 64]),
            scale=dot_scale,
            opacity=dot_opacity,
        )
    ]
    return lottie("action_record", frames, [*cursor_layers(frames), *ring, *dot])


def action_system() -> dict[str, Any]:
    frames = 48
    geometry = [
        ellipse(29, 39, 24, 24, name="System outer"),
        ellipse(29, 39, 8, 8, name="System inner"),
        *[
            points(coordinates, name=f"System tooth {index}")
            for index, coordinates in enumerate(
                [
                    [(29, 20), (29, 25)],
                    [(29, 53), (29, 58)],
                    [(10, 39), (15, 39)],
                    [(43, 39), (48, 39)],
                    [(16, 26), (20, 30)],
                    [(38, 48), (42, 52)],
                    [(16, 52), (20, 48)],
                    [(38, 30), (42, 26)],
                ]
            )
        ],
    ]
    cue = cue_layers(
        20,
        "System",
        geometry,
        frames,
        width=3.5,
        position=static([50, 64]),
        rotation=animated([(0, -18), (22, 50), (34, 0), (48, 0)]),
        opacity=animated([(0, 0), (6, 100), (34, 100), (44, 0), (48, 0)]),
    )
    return lottie("action_system", frames, [*cursor_layers(frames), *cue])


# 【補足】アニメーション ID → Lottie JSON の対応表。ID はアーカイブ内のファイル名 a/<ID>.json になり、
# semantic_manifest() の "animation" フィールドから参照される。
def all_animations() -> dict[str, dict[str, Any]]:
    return {
        "action_idle": action_idle(),
        "action_observe": action_observe(),
        "action_click": action_click(),
        "action_drag": action_drag(),
        "action_scroll": action_scroll(),
        "action_text": action_text(),
        "action_key": action_key(),
        "action_navigate": action_navigate(),
        "action_app": action_app(),
        "action_transfer": action_transfer(),
        "action_record": action_record(),
        "action_system": action_system(),
    }


# 【補足】Cua 独自のテーマ定義（cua/theme.json）を作る。Lottie 標準の manifest とは別物で、
# 「どの操作種別にどのアニメーションを使うか」「静止画として使うフレーム（still_frame）」
# 「ホットスポット（カーソルの指す点）」「キャンバス寸法」などを持つ。
# 【推測】Rust 側 src/theme_artifact.rs がこの schema（cua.cursor-theme/2）の内容（still_frame・hotspot 等）を検証する。
# still_frame は idle だけ 0、それ以外は 8（合図アイコンが表示されているフレーム）。
def semantic_manifest() -> dict[str, Any]:
    actions = {
        name: {"animation": f"action_{name}", "still_frame": 0 if name == "idle" else 8}
        for name in [
            "idle",
            "observe",
            "click",
            "drag",
            "scroll",
            "text",
            "key",
            "navigate",
            "app",
            "transfer",
            "record",
            "system",
        ]
    }
    actions["click"]["still_frame"] = 8
    return {
        "schema": "cua.cursor-theme/2",
        "id": "cua.default",
        "name": "Cua Default",
        "version": "2.0.0",
        "author": "Cua",
        "license": "MIT",
        "compatibility": {"profile": "cua-driver-actions-v2", "semantics": 2},
        "canvas": {"width": CANVAS, "height": CANVAS, "fps": FPS},
        "hotspot": {"x": 55, "y": 30},
        "actions": actions,
    }


# 【補足】出力を決定的にするため、キーをソートし空白なしの区切りで JSON 化する
# （dict の並び順や整形の違いで差分が出ないようにする）。
def encoded_json(value: Any) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


# 【補足】ZIP エントリを書き込む。タイムスタンプを 1980-01-01（ZIP 形式の最小日時）に固定し、
# パーミッション（0644 の通常ファイル）と圧縮レベルも固定することで、いつ・誰が実行しても
# 同一バイト列のアーカイブになる（再現可能ビルド）。
def write_entry(archive: ZipFile, name: str, data: bytes) -> None:
    info = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    info.compress_type = ZIP_DEFLATED
    info.external_attr = 0o100644 << 16
    archive.writestr(info, data, compresslevel=9)


# 【補足】.lottie（dotLottie = ZIP）アーカイブを組み立てる。中身は:
# - manifest.json: dotLottie 標準のマニフェスト（含まれるアニメーション一覧）
# - cua/theme.json: Cua 独自のテーマ定義（semantic_manifest()）
# - a/<アニメーションID>.json: 各アクションの Lottie JSON
def build(output: Path) -> None:
    animations = all_animations()
    standard_manifest = {
        "version": "2",
        "generator": "Cua Driver default cursor generator",
        "animations": [
            {"id": animation_id, "name": animation_id}
            for animation_id in animations
        ],
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output, "w") as archive:
        write_entry(archive, "manifest.json", encoded_json(standard_manifest))
        write_entry(archive, "cua/theme.json", encoded_json(semantic_manifest()))
        for animation_id, animation in animations.items():
            write_entry(archive, f"a/{animation_id}.json", encoded_json(animation))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).with_name("cua.default.lottie"),
    )
    args = parser.parse_args()
    build(args.output.resolve())
    print(args.output.resolve())


if __name__ == "__main__":
    main()
