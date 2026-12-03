/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: DOM ツリー（Yoga レイアウト計算済み）を画面バッファー（Screen）に描き、
// 1 枚の Frame を作る「レンダラー」関数を生成する。描画パイプラインの第 1 段階。
// - ink.tsx のコンストラクターで createRenderer(rootNode, stylePool) が 1 度呼ばれ、
//   onRender() のたびに返された関数 `this.renderer({...})` が実行される。
// - 実際のノード走査は render-node-to-output.ts の renderNodeToOutput() が行い、Output に書き込む。
// - 作られた Frame は log-update.ts で前フレームと比較され、差分だけが端末へ送られる。
// 【補足】blit（ブリット）とは、変化のない領域を前フレームの画面バッファーからそのままコピーする最適化のこと。

import { logForDebugging } from './stubs/debug.js';
import { type DOMElement, markDirty } from './dom.js';
import type { Frame } from './frame.js';
import { consumeAbsoluteRemovedFlag } from './node-cache.js';
import Output from './output.js';
import renderNodeToOutput, {
  getScrollDrainNode,
  getScrollHint,
  resetLayoutShifted,
  resetScrollDrainNode,
  resetScrollHint,
} from './render-node-to-output.js';
import { createScreen, type StylePool } from './screen.js';

export type RenderOptions = {
  frontFrame: Frame;
  backFrame: Frame;
  isTTY: boolean;
  terminalWidth: number;
  terminalRows: number;
  altScreen: boolean;
  // True when the previous frame's screen buffer was mutated post-render
  // (selection overlay), reset to blank (alt-screen enter/resize/SIGCONT),
  // or reset to 0×0 during a destructive clear. Blitting from such a prevScreen would
  // copy stale inverted cells, blanks, or nothing. When false, blit is safe.
  // 直前の画面バッファーが選択範囲の重ね描きで描画後に変更された場合、代替画面への移行・サイズ変更・SIGCONT で空になった場合、または消去で 0×0 に戻った場合は true。
  // その画面からの転送は古い反転セル、空白、または空の領域をコピーしてしまう。
  // false なら転送できる。
  prevFrameContaminated: boolean;
};

// 【補足】関数型の別名。Java なら関数型インターフェース（Function<RenderOptions, Frame>）に相当する。
export type Renderer = (options: RenderOptions) => Frame;

// 【補足】クロージャーで output（前回の Output）を保持したレンダラー関数を返すファクトリー。
// 処理の流れ: ① Yoga の寸法を検証（不正なら空フレーム）→ ② 画面高さを決定（代替画面なら端末行数に固定）
// → ③ Output を再利用・リセット → ④ renderNodeToOutput() で描画（条件付きで前画面から blit）
// → ⑤ 続きのスクロールがあれば dirty を付け直す → ⑥ Frame を組み立てて返す。
export default function createRenderer(
  node: DOMElement,
  stylePool: StylePool,
): Renderer {
  // Reuse Output across frames so charCache (tokenize + grapheme clustering)
  // persists — most lines don't change between renders.
  // 多くの行は描画間で変わらないので、Output をフレーム間で再利用し、トークン化と書記素クラスタ形成の charCache を維持する。
  let output: Output | undefined;
  return (options) => {
    const { frontFrame, backFrame, isTTY, terminalWidth, terminalRows } =
      options;
    const prevScreen = frontFrame.screen;
    const backScreen = backFrame.screen;
    // Read pools from the back buffer's screen — pools may be replaced
    // between frames (generational reset), so we can't capture them in the closure
    // プールは背面バッファーの画面から読む。
    // 世代のリセットでフレーム間に入れ替わることがあるため、クロージャーには保持できない。
    const charPool = backScreen.charPool;
    const hyperlinkPool = backScreen.hyperlinkPool;

    // Return empty frame if yoga node doesn't exist or layout hasn't been computed yet.
    // getComputedHeight() returns NaN before calculateLayout() is called.
    // Also check for invalid dimensions (negative, Infinity) that would cause RangeError
    // when creating arrays.
    // Yoga ノードがないかレイアウトがまだ計算されていなければ空のフレームを返す。
    // calculateLayout() より前の getComputedHeight() は NaN になる。
    // また、配列生成時に RangeError を起こす負の値や Infinity も確認する。
    const computedHeight = node.yogaNode?.getComputedHeight();
    const computedWidth = node.yogaNode?.getComputedWidth();
    const hasInvalidHeight =
      computedHeight === undefined ||
      !Number.isFinite(computedHeight) ||
      computedHeight < 0;
    const hasInvalidWidth =
      computedWidth === undefined ||
      !Number.isFinite(computedWidth) ||
      computedWidth < 0;

    if (!node.yogaNode || hasInvalidHeight || hasInvalidWidth) {
      // Log to help diagnose root cause (visible with --debug flag)
      // 原因の診断用にログを記録する。
      // --debug で確認できる。
      if (node.yogaNode && (hasInvalidHeight || hasInvalidWidth)) {
        logForDebugging(
          `Invalid yoga dimensions: width=${computedWidth}, height=${computedHeight}, ` +
            `childNodes=${node.childNodes.length}, terminalWidth=${terminalWidth}, terminalRows=${terminalRows}`,
        );
      }
      return {
        screen: createScreen(
          terminalWidth,
          0,
          stylePool,
          charPool,
          hyperlinkPool,
        ),
        viewport: { width: terminalWidth, height: terminalRows },
        cursor: { x: 0, y: 0, visible: true },
      };
    }

    const width = Math.floor(node.yogaNode.getComputedWidth());
    const yogaHeight = Math.floor(node.yogaNode.getComputedHeight());
    // Alt-screen: the screen buffer IS the alt buffer — always exactly
    // terminalRows tall. <AlternateScreen> wraps children in <Box
    // height={rows} flexShrink={0}>, so yogaHeight should equal
    // terminalRows. But if something renders as a SIBLING of that Box
    // (bug: MessageSelector was outside <FullscreenLayout>), yogaHeight
    // exceeds rows and every assumption below (viewport +1 hack, cursor.y
    // clamp, log-update's heightDelta===0 fast path) breaks, desyncing
    // virtual/physical cursors. Clamping here enforces the invariant:
    // overflow writes land at y >= screen.height and setCellAt drops
    // them. The sibling is invisible (obvious, easy to find) instead of
    // corrupting the whole terminal.
    // 代替画面のバッファーの高さは常に端末の行数に一致する。
    // AlternateScreen が子を行数と同じ固定高の Box に入れるので Yoga の高さも一致するはずだが、以前の MessageSelector のように兄弟要素を外側に描くと高さが超過し、表示領域を 1 行増やす処理、カーソル位置の制限、高さが不変の場合の高速処理の前提が崩れ、カーソルの追跡がずれる。
    // ここで高さを制限すれば、あふれる描画は setCellAt が落とし、その兄弟要素が見えないという発見しやすい症状にとどまる。
    const height = options.altScreen ? terminalRows : yogaHeight;
    if (options.altScreen && yogaHeight > terminalRows) {
      logForDebugging(
        `alt-screen: yoga height ${yogaHeight} > terminalRows ${terminalRows} — ` +
          `something is rendering outside <AlternateScreen>. Overflow clipped.`,
        { level: 'warn' },
      );
    }
    // 【補足】背面バッファー（backFrame の screen）を描画先として使い回し、毎フレームの確保を避ける
    // （ダブルバッファー方式。ink.tsx が描画後に frontFrame と backFrame を入れ替える）。
    const screen =
      backScreen ??
      createScreen(width, height, stylePool, charPool, hyperlinkPool);
    if (output) {
      output.reset(width, height, screen);
    } else {
      output = new Output({ width, height, stylePool, screen });
    }

    // 【補足】render-node-to-output.ts がモジュールレベル変数に記録する「フレーム単位の情報」を初期化する。
    // 描画中に再設定され、下の getScrollHint() / getScrollDrainNode() で読み出される。
    resetLayoutShifted();
    resetScrollHint();
    resetScrollDrainNode();

    // prevFrameContaminated: selection overlay mutated the returned screen
    // buffer post-render (in ink.tsx), resetFramesForAltScreen() replaced it
    // with blanks, or a destructive clear reset it to 0×0. Blit on the NEXT
    // frame would copy stale inverted cells / blanks / nothing. When clean, blit
    // restores the O(unchanged) fast path for steady-state frames (spinner
    // tick, text stream).
    // Removing an absolute-positioned node poisons prevScreen: it may
    // have painted over non-siblings (e.g. an overlay over a ScrollBox
    // earlier in tree order), so their blits would restore the removed
    // node's pixels. hasRemovedChild only shields direct siblings.
    // Normal-flow removals don't paint cross-subtree and are fine.
    // 前フレームのバッファーに選択範囲を重ねた場合や、代替画面の初期化で空白になった場合、消去で 0×0 になった場合、次のフレームへ転送すると古い反転セルや空白、空の内容がコピーされる。
    // 変更がなければ転送によってスピナーやテキスト受信中の高速な描画ができる。
    // 絶対配置のノードを削除した場合も、先に描いた ScrollBox など兄弟以外に重ねた画素が復活し得るので、以前の画面は使えない。
    // hasRemovedChild が保護するのは直接の兄弟だけ。
    // 通常の配置での削除は部分木をまたいで描かないので問題ない。
    const absoluteRemoved = consumeAbsoluteRemovedFlag();
    renderNodeToOutput(node, output, {
      prevScreen:
        absoluteRemoved || options.prevFrameContaminated
          ? undefined
          : prevScreen,
    });

    const renderedScreen = output.get();

    // Drain continuation: render cleared scrollbox.dirty, so next frame's
    // root blit would skip the subtree. markDirty walks ancestors so the
    // next frame descends. Done AFTER render so the clear-dirty at the end
    // of renderNodeToOutput doesn't overwrite this.
    // 未反映のスクロールを次のフレームで続ける。
    // 描画後は scrollbox.dirty が消え、ルートの画面転送が部分木を飛ばすため、markDirty で祖先をたどって次の描画が降りてくるようにする。
    // renderNodeToOutput の末尾の状態消去で上書きされないよう描画後に行う。
    const drainNode = getScrollDrainNode();
    if (drainNode) markDirty(drainNode);

    return {
      scrollHint: options.altScreen ? getScrollHint() : null,
      scrollDrainPending: drainNode !== null,
      screen: renderedScreen,
      viewport: {
        width: terminalWidth,
        // Alt screen: fake viewport.height = rows + 1 so that
        // shouldClearScreen()'s `screen.height >= viewport.height` check
        // (which treats exactly-filling content as "overflows" for
        // scrollback purposes) never fires. Alt-screen content is always
        // exactly `rows` tall (via <Box height={rows}>) but never
        // scrolls — the cursor.y clamp below keeps the cursor-restore
        // from emitting an LF. With the standard diff path, every frame
        // is incremental and does not need an automatic reset.
        // 代替画面の viewport.height を端末の行数 + 1 として扱う。
        // shouldClearScreen() はスクロール履歴の都合で、ちょうど埋まる内容もあふれとみなすが、代替画面ではその判定を発火させない。
        // 内容は Box により常に端末と同じ高さで、後続のカーソル位置の制限により復元時に LF を出さないためスクロールしない。
        // 通常の差分経路で各フレームを増分描画でき、自動リセットは要らない。
        height: options.altScreen ? terminalRows + 1 : terminalRows,
      },
      cursor: {
        x: 0,
        // In the alt screen, keep the cursor inside the viewport. When
        // screen.height === terminalRows exactly (content fills the alt
        // screen), cursor.y = screen.height would trigger log-update's
        // cursor-restore LF at the last row, scrolling one row off the top
        // of the alt buffer and desyncing the diff's cursor model. The
        // cursor is hidden so its position only matters for diff coords.
        // 代替画面のカーソルを表示領域内に保つ。
        // 内容が端末の高さとちょうど等しいとき、cursor.y を画面の高さにすれば、log-update が最下行でカーソル復元の LF を出し、上の 1 行が押し出されて差分のカーソル位置とずれる。
        // カーソルは非表示なので、その位置は差分の座標だけに影響する。
        y: options.altScreen
          ? Math.max(0, Math.min(screen.height, terminalRows) - 1)
          : screen.height,
        // Hide cursor when there's dynamic output to render (only in TTY mode)
        // 動的な出力を描くときは TTY モードに限りカーソルを隠す。
        visible: !isTTY || screen.height === 0,
      },
    };
  };
}
