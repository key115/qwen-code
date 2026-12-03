// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Host-owned delivery and target glyphs painted inside the session badge.
//!
//! These glyphs deliberately sit outside cursor theme artifacts. Themes own
//! action artwork; the host owns the compact, upright execution-context marks
//! that must remain consistent across platforms and themes.
//!
//! セッションバッジの内側に描く、ホストが管理する配信方法と対象の記号。
//!
//! これらの記号は意図的にカーソルのテーマファイルに含めない。操作の
//! 絵柄はテーマが管理し、実行コンテキストを表す小さく直立した印は
//! ホストが管理して、プラットフォームやテーマによらず表示を揃える。

// 【補足】このファイルの役割:
// - セッションバッジ（カーソル横に出るラベル付きの小さな札）の中に並べる 18x18 程度の
//   小アイコン（チップ）を tiny-skia（CPU で動く 2D ベクター描画ライブラリ）で直接描く。
// - 呼び出し元: src/session_badge.rs がバッジ描画時に BadgeChip を組み立てて paint_badge_chip() を呼ぶ。
// - アイコンの種類は「入力の届け方」（Background/Foreground）と「操作対象」（Ax/Pixel/Browser/Desktop）。
//   エージェントが今どういう手段で何を操作しているかをユーザーに一目で伝えるためのもの。
use crate::{DeliveryModifier, TargetModifier};
use tiny_skia::{
    Color, FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, Pixmap, Rect, Stroke, Transform,
};

// 【補足】バッジ内に描けるアイコンの種類。DeliveryModifier / TargetModifier（src/lib.rs）の
// 値から From トレイト（Java でいう変換コンストラクタ / ファクトリ）で 1 対 1 に変換できる。
// Background = 裏で（ウィンドウを前面に出さずに）操作、Foreground = 前面に出して操作、
// Ax = アクセシビリティ（AX）ツリーの要素を指定して操作、Pixel = 画面座標で操作、
// Browser = ブラウザ操作、Desktop = デスクトップ全体の操作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadgeGlyph {
    Background,
    Foreground,
    Ax,
    Pixel,
    Browser,
    Desktop,
}

impl From<DeliveryModifier> for BadgeGlyph {
    fn from(value: DeliveryModifier) -> Self {
        match value {
            DeliveryModifier::Background => Self::Background,
            DeliveryModifier::Foreground => Self::Foreground,
        }
    }
}

impl From<TargetModifier> for BadgeGlyph {
    fn from(value: TargetModifier) -> Self {
        match value {
            TargetModifier::Ax => Self::Ax,
            TargetModifier::Pixel => Self::Pixel,
            TargetModifier::Browser => Self::Browser,
            TargetModifier::Desktop => Self::Desktop,
        }
    }
}

// 【補足】描画するチップ 1 個分の指示。rect = バッジ内での描画位置とサイズ（ピクセル）、
// filled = true ならセッション色で塗りつぶした強調表示、false なら薄い半透明の枠だけ。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BadgeChip {
    pub glyph: BadgeGlyph,
    pub rect: Rect,
    pub filled: bool,
}

// 【補足】角丸矩形のパスを 3 次ベジェ曲線で作る。K（約 0.5523）は四分円をベジェ曲線で
// 近似するときの定番の係数。半径は矩形の短辺の半分を超えないよう切り詰める。
// 戻り値が Option なのは、tiny-skia の PathBuilder::finish() が不正な（空など）パスで None を返すため。
fn rounded_rect(rect: Rect, radius: f32) -> Option<Path> {
    const K: f32 = 0.552_284_8;
    let x = rect.x();
    let y = rect.y();
    let width = rect.width();
    let height = rect.height();
    let radius = radius.min(width * 0.5).min(height * 0.5).max(0.0);
    let mut builder = PathBuilder::new();
    builder.move_to(x + radius, y);
    builder.line_to(x + width - radius, y);
    builder.cubic_to(
        x + width - radius + radius * K,
        y,
        x + width,
        y + radius - radius * K,
        x + width,
        y + radius,
    );
    builder.line_to(x + width, y + height - radius);
    builder.cubic_to(
        x + width,
        y + height - radius + radius * K,
        x + width - radius + radius * K,
        y + height,
        x + width - radius,
        y + height,
    );
    builder.line_to(x + radius, y + height);
    builder.cubic_to(
        x + radius - radius * K,
        y + height,
        x,
        y + height - radius + radius * K,
        x,
        y + height - radius,
    );
    builder.line_to(x, y + radius);
    builder.cubic_to(
        x,
        y + radius - radius * K,
        x + radius - radius * K,
        y,
        x + radius,
        y,
    );
    builder.close();
    builder.finish()
}

// 【補足】RGBA 色の単色ペイントを作る。alpha_scale（0〜1）を元のアルファ値に掛けることで、
// バッジ全体のフェードイン/アウトに合わせて透明度を下げられる。アンチエイリアスは常に有効。
fn paint_color(color: [u8; 4], alpha_scale: f32) -> Paint<'static> {
    Paint {
        shader: tiny_skia::Shader::SolidColor(Color::from_rgba8(
            color[0],
            color[1],
            color[2],
            (f32::from(color[3]) * alpha_scale.clamp(0.0, 1.0)).round() as u8,
        )),
        anti_alias: true,
        ..Default::default()
    }
}

// 【補足】ほぼ不透明な白の線でパスをなぞる共通ヘルパー（線端・角はどちらも丸）。
// アイコンの線はすべてこれで描くため、見た目の統一がここで担保される。
fn stroke_path(pixmap: &mut Pixmap, path: &Path, width: f32, alpha: f32) {
    pixmap.stroke_path(
        path,
        &paint_color([255, 255, 255, 238], alpha),
        &Stroke {
            width,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            ..Default::default()
        },
        Transform::identity(),
        None,
    );
}

// 【補足】点列を直線でつないだ折れ線パスを作る。split_first()? で先頭点を取り出し、
// 空配列なら ? 演算子で即座に None を返す（Java の早期 return null に相当）。
fn line_path(points: &[(f32, f32)]) -> Option<Path> {
    let (&(x, y), rest) = points.split_first()?;
    let mut builder = PathBuilder::new();
    builder.move_to(x, y);
    for &(x, y) in rest {
        builder.line_to(x, y);
    }
    builder.finish()
}

fn circle_path(x: f32, y: f32, radius: f32) -> Option<Path> {
    PathBuilder::from_circle(x, y, radius)
}

// 【補足】チップ 1 個を描く本体。session_badge.rs から呼ばれる。
// 処理の流れ:
// 1. alpha（フェード中の不透明度）が 0 以下なら何も描かない
// 2. 基準サイズ 18px に対する倍率 scale を求め（最小 0.5）、以降の座標はすべて scale 倍する
//    → 高解像度ディスプレイでも同じ形のまま拡大される
// 3. 下地（well）の角丸矩形を描く: filled ならセッション色で塗り + 白枠、そうでなければ薄い白 + 薄い枠
// 4. 内側 4〜14（基準座標）の領域に、glyph の種類ごとの線画アイコンを描く
//    Background=重なった 2 枚の四角、Foreground=タイトルバー付きウィンドウ、Ax=木構造（ノード 3 個）、
//    Pixel=四隅のカギ括弧（範囲選択枠）、Browser=地球儀、Desktop=モニター
// let-else 構文（`let Some(x) = ... else { return; };`）は「取り出せなければ抜ける」ガード節。
pub(crate) fn paint_badge_chip(
    pixmap: &mut Pixmap,
    chip: BadgeChip,
    session_fill: [u8; 4],
    alpha: f32,
) {
    let alpha = alpha.clamp(0.0, 1.0);
    if alpha <= 0.0 {
        return;
    }
    let rect = chip.rect;
    let scale = (rect.width() / 18.0).max(0.5);
    let Some(well) = rounded_rect(rect, 5.0 * scale) else {
        return;
    };
    if chip.filled {
        pixmap.fill_path(
            &well,
            &paint_color(
                [session_fill[0], session_fill[1], session_fill[2], 220],
                alpha,
            ),
            FillRule::Winding,
            Transform::identity(),
            None,
        );
        stroke_path(pixmap, &well, 1.0 * scale, alpha * 0.72);
    } else {
        pixmap.fill_path(
            &well,
            &paint_color([255, 255, 255, 22], alpha),
            FillRule::Winding,
            Transform::identity(),
            None,
        );
        stroke_path(pixmap, &well, 1.0 * scale, alpha * 0.42);
    }

    let x = rect.x();
    let y = rect.y();
    let left = x + 4.0 * scale;
    let right = x + 14.0 * scale;
    let top = y + 4.0 * scale;
    let bottom = y + 14.0 * scale;
    let cx = x + 9.0 * scale;
    let cy = y + 9.0 * scale;
    let width = 1.35 * scale;

    match chip.glyph {
        BadgeGlyph::Background => {
            for (offset, opacity) in [(0.0, 0.58), (2.4 * scale, 1.0)] {
                let Some(layer_rect) =
                    Rect::from_xywh(left + offset, top + offset, 7.0 * scale, 7.0 * scale)
                else {
                    continue;
                };
                if let Some(layer) = rounded_rect(layer_rect, 1.8 * scale) {
                    stroke_path(pixmap, &layer, width, alpha * opacity);
                }
            }
        }
        BadgeGlyph::Foreground => {
            let Some(window_rect) = Rect::from_xywh(left, top + scale, 10.0 * scale, 9.0 * scale)
            else {
                return;
            };
            if let Some(window) = rounded_rect(window_rect, 1.8 * scale) {
                stroke_path(pixmap, &window, width, alpha);
            }
            if let Some(title) = line_path(&[
                (left + scale, top + 3.6 * scale),
                (right - scale, top + 3.6 * scale),
            ]) {
                stroke_path(pixmap, &title, width, alpha);
            }
        }
        BadgeGlyph::Ax => {
            if let Some(connectors) =
                line_path(&[(cx, top + scale), (cx, cy), (left + scale, bottom - scale)])
            {
                stroke_path(pixmap, &connectors, width, alpha);
            }
            if let Some(right_connector) = line_path(&[(cx, cy), (right - scale, bottom - scale)]) {
                stroke_path(pixmap, &right_connector, width, alpha);
            }
            for (x, y) in [
                (cx, top + scale),
                (left + scale, bottom - scale),
                (right - scale, bottom - scale),
            ] {
                if let Some(node) = circle_path(x, y, 1.35 * scale) {
                    pixmap.fill_path(
                        &node,
                        &paint_color([255, 255, 255, 245], alpha),
                        FillRule::Winding,
                        Transform::identity(),
                        None,
                    );
                }
            }
        }
        BadgeGlyph::Pixel => {
            for points in [
                [
                    (left, top + 3.0 * scale),
                    (left, top),
                    (left + 3.0 * scale, top),
                ],
                [
                    (right - 3.0 * scale, top),
                    (right, top),
                    (right, top + 3.0 * scale),
                ],
                [
                    (right, bottom - 3.0 * scale),
                    (right, bottom),
                    (right - 3.0 * scale, bottom),
                ],
                [
                    (left + 3.0 * scale, bottom),
                    (left, bottom),
                    (left, bottom - 3.0 * scale),
                ],
            ] {
                if let Some(path) = line_path(&points) {
                    stroke_path(pixmap, &path, width, alpha);
                }
            }
        }
        BadgeGlyph::Browser => {
            if let Some(globe) = circle_path(cx, cy, 5.0 * scale) {
                stroke_path(pixmap, &globe, width, alpha);
            }
            if let Some(equator) = line_path(&[(left, cy), (right, cy)]) {
                stroke_path(pixmap, &equator, width * 0.9, alpha);
            }
            if let Some(meridian) = line_path(&[
                (cx, top),
                (cx - 2.0 * scale, cy),
                (cx, bottom),
                (cx + 2.0 * scale, cy),
                (cx, top),
            ]) {
                stroke_path(pixmap, &meridian, width * 0.85, alpha);
            }
        }
        BadgeGlyph::Desktop => {
            let Some(screen_rect) = Rect::from_xywh(left, top, 10.0 * scale, 7.6 * scale) else {
                return;
            };
            if let Some(screen) = rounded_rect(screen_rect, 1.3 * scale) {
                stroke_path(pixmap, &screen, width, alpha);
            }
            if let Some(stand) = line_path(&[
                (cx, top + 7.6 * scale),
                (cx, bottom),
                (cx - 3.0 * scale, bottom),
                (cx + 3.0 * scale, bottom),
            ]) {
                stroke_path(pixmap, &stand, width, alpha);
            }
        }
    }
}
