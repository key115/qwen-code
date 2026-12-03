import { test, expect } from '@playwright/test';

// 【補足】このファイルの役割: src/coord-norm.ts（相対座標 ⇔ ピクセル座標の変換ユーティリティ）の単体テスト。
// 相対座標モード（MOBILE_MCP_COORDINATE_SPACE=1）では、LLM はスクリーンショットの実ピクセルではなく
// 0〜1000（既定スケール）の正規化座標で位置を指定し、src/server.ts がツール実行前に denormalizeArgs() で
// ピクセルに戻す。端末ごとの画面サイズはキャッシュされ、画面サイズ取得ツールの応答文字列から取り込まれる。
// We need to test coord-norm functions. Since the module uses process.env,
// we manipulate env vars in each test.
// 日本語
// coord-norm の関数をテストする必要がある。このモジュールは process.env を参照するので、
// 各テストで環境変数を操作する。

// Dynamic import to allow env var manipulation before module evaluation.
// モジュール評価前に環境変数を書き換えられるよう、動的に読み込む。
// 【補足】loadCoordNorm(env) の手順:
// 1. 指定された環境変数を書き換え（undefined は delete で未設定にする）、元の値を origEnv に退避
// 2. CommonJS の require キャッシュから coord-norm を消して読み込み直す（モジュール内の状態＝画面サイズキャッシュもリセットされる）
// 3. restore() で環境変数を元に戻し、キャッシュも再度消す。各テストは try/finally で必ず restore() を呼ぶ
// テスト間で環境変数やキャッシュが漏れて結果が順序依存になるのを防ぐための仕組み。
async function loadCoordNorm(env: Record<string, string | undefined> = {}) {
  const origEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    origEnv[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }

  // Force re-import by clearing require cache
  // require キャッシュを消して強制的に読み込み直す
  const modulePath = require.resolve('../src/coord-norm');
  delete require.cache[modulePath];
  const mod = require('../src/coord-norm');

  return {
    mod,
    restore: () => {
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
      delete require.cache[modulePath];
    },
  };
}

// ── Scalar conversion tests ──
// ── スカラー値の変換テスト ──

// 【補足】normToPx(norm, dim, scale) = round(norm / scale * dim)。中央値 500/1000 で 800px の半分になることを確認。
test('normToPx maps midpoint', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    expect(mod.normToPx(500, 800, 1000)).toBe(400);
  } finally {
    restore();
  }
});

test('normToPx maps edges', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    expect(mod.normToPx(0, 800, 1000)).toBe(0);
    expect(mod.normToPx(1000, 800, 1000)).toBe(800);
  } finally {
    restore();
  }
});

test('normToPx rounds to nearest', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    // 333/1000 * 800 = 266.4 → 266
    // 333/1000 * 800 = 266.4 → 266（四捨五入）
    expect(mod.normToPx(333, 800, 1000)).toBe(266);
  } finally {
    restore();
  }
});

// 【補足】座標引数を持つツール（タップ・スワイプ）だけが変換対象になり、スクリーンショットは対象外であることを確認。
test('hasCoordFields returns true for click tools', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    expect(mod.hasCoordFields('mobile_click_on_screen_at_coordinates')).toBe(
      true,
    );
    expect(mod.hasCoordFields('mobile_swipe_on_screen')).toBe(true);
    expect(mod.hasCoordFields('mobile_take_screenshot')).toBe(false);
  } finally {
    restore();
  }
});

test('normToPx respects custom scale (999)', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    expect(mod.normToPx(999, 800, 999)).toBe(800);
    // Same input under scale 1000: 999/1000*800 = 799.2 → 799
    // 同じ入力でもスケール 1000 なら 999/1000*800 = 799.2 → 799
    expect(mod.normToPx(999, 800, 1000)).toBe(799);
  } finally {
    restore();
  }
});

// 【補足】逆変換 pxToNorm は廃止済み。誤って再エクスポートされないことを確認する回帰テスト。
test('pxToNorm (removed) is no longer exported', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    expect(mod.pxToNorm).toBeUndefined();
  } finally {
    restore();
  }
});

// ── denormalizeArgs tests ──
// ── denormalizeArgs のテスト ──
// 【補足】denormalizeArgs はツール引数オブジェクトをその場で（in-place に）書き換える。

// 【補足】x は画面幅、y は画面高さを基準に換算されることを確認（行末コメントは計算式）。
test('denormalizeArgs click uses width for x, height for y', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    const args: any = { device: 'd1', x: 500, y: 500 };
    mod.denormalizeArgs(
      'mobile_click_on_screen_at_coordinates',
      args,
      800,
      600,
    );
    expect(args.x).toBe(400); // 500/1000 * 800 （幅基準）
    expect(args.y).toBe(300); // 500/1000 * 600 （高さ基準）
  } finally {
    restore();
  }
});

// 【補足】スワイプの distance は方向によって基準が変わる:
// 上下（up/down）なら画面高さ、左右（left/right）なら画面幅で換算する。
test('denormalizeArgs swipe converts x, y, and distance by direction', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    const argsDown: any = {
      device: 'd1',
      x: 500,
      y: 500,
      distance: 200,
      direction: 'down',
    };
    mod.denormalizeArgs('mobile_swipe_on_screen', argsDown, 800, 600);
    expect(argsDown.x).toBe(400);
    expect(argsDown.y).toBe(300);
    expect(argsDown.distance).toBe(120); // 200/1000 * 600 (height for down) （下方向なので高さ基準）

    const argsRight: any = {
      device: 'd1',
      x: 500,
      y: 500,
      distance: 200,
      direction: 'right',
    };
    mod.denormalizeArgs('mobile_swipe_on_screen', argsRight, 800, 600);
    expect(argsRight.distance).toBe(160); // 200/1000 * 800 (width for right) （右方向なので幅基準）
  } finally {
    restore();
  }
});

// 【補足】座標を持たないツールの引数は一切変更されないことを確認。
test('denormalizeArgs leaves non-coord tools untouched', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    const args: any = { device: 'd1', direction: 'down' };
    mod.denormalizeArgs('mobile_press_button', args, 800, 600);
    expect(args).toEqual({ device: 'd1', direction: 'down' });
  } finally {
    restore();
  }
});

// 【補足】座標フィールドが省略されている場合に NaN などを書き込まず undefined のままにすることを確認。
test('denormalizeArgs ignores missing coord fields', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    const args: any = { device: 'd1' };
    mod.denormalizeArgs(
      'mobile_click_on_screen_at_coordinates',
      args,
      800,
      600,
    );
    expect(args.x).toBeUndefined();
    expect(args.y).toBeUndefined();
  } finally {
    restore();
  }
});

// ── Removed output normalization (now no-op) ──
// ── 廃止された出力側の正規化（現在は何もしない） ──
// 【補足】以前はツールの出力（要素座標・画面サイズ）も正規化していたが廃止された。その関数が残っていないことを確認する。

test('normalizeElementResult and normalizeScreenSizeResult are no longer exported', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    expect(mod.normalizeElementResult).toBeUndefined();
    expect(mod.normalizeScreenSizeResult).toBeUndefined();
  } finally {
    restore();
  }
});

// ── Screen size cache tests ──
// ── 画面サイズキャッシュのテスト ──

test('screen size cache round-trip', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    mod.cacheScreenSize('test-device', 1080, 2400);
    const size = mod.getCachedScreenSize('test-device');
    expect(size).toEqual({ width: 1080, height: 2400 });
  } finally {
    restore();
  }
});

test('screen size cache returns undefined for unknown device', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    expect(mod.getCachedScreenSize('nonexistent')).toBeUndefined();
  } finally {
    restore();
  }
});

// 【補足】画面サイズ取得ツールの応答文字列 'Screen size is WxH pixels' を解析してキャッシュに入れることを確認。
test('ingestScreenSizeFromResult parses response', async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    mod.ingestScreenSizeFromResult('dev1', 'Screen size is 1080x2400 pixels');
    const size = mod.getCachedScreenSize('dev1');
    expect(size).toEqual({ width: 1080, height: 2400 });
  } finally {
    restore();
  }
});

// ── Config tests ──
// ── 設定（環境変数）のテスト ──
// 【補足】MOBILE_MCP_COORDINATE_SPACE=1 で相対座標モードを有効化、MOBILE_MCP_COORDINATE_SCALE でスケールを変更できる。

test('isNormalized returns false by default', async () => {
  const { mod, restore } = await loadCoordNorm({
    MOBILE_MCP_COORDINATE_SPACE: undefined,
  });
  try {
    expect(mod.isNormalized()).toBe(false);
  } finally {
    restore();
  }
});

test('isNormalized returns true when MOBILE_MCP_COORDINATE_SPACE=1', async () => {
  const { mod, restore } = await loadCoordNorm({
    MOBILE_MCP_COORDINATE_SPACE: '1',
  });
  try {
    expect(mod.isNormalized()).toBe(true);
  } finally {
    restore();
  }
});

test('coordinateScale defaults to 1000', async () => {
  const { mod, restore } = await loadCoordNorm({
    MOBILE_MCP_COORDINATE_SCALE: undefined,
  });
  try {
    expect(mod.coordinateScale()).toBe(1000);
  } finally {
    restore();
  }
});

test('coordinateScale reads custom value', async () => {
  const { mod, restore } = await loadCoordNorm({
    MOBILE_MCP_COORDINATE_SCALE: '999',
  });
  try {
    expect(mod.coordinateScale()).toBe(999);
  } finally {
    restore();
  }
});

// ── Description rewriting tests ──
// ── ツール説明文の書き換えテスト ──
// 【補足】相対座標モードでは、LLM に見せるツール/引数の説明中の 'in pixels' を正規化座標の説明に置き換え、
// LLM がピクセル値を渡してしまう誤りを防ぐ。

test("rewriteDescription replaces 'in pixels' with normalized wording", async () => {
  const { mod, restore } = await loadCoordNorm();
  try {
    const result = mod.rewriteDescription(
      'Click on the screen at x,y in pixels',
    );
    expect(result).toContain('0-1000 normalized coordinates');
    expect(result).not.toContain('in pixels');
  } finally {
    restore();
  }
});

test('coordParamDesc is passthrough when not normalized', async () => {
  const { mod, restore } = await loadCoordNorm({
    MOBILE_MCP_COORDINATE_SPACE: '0',
  });
  try {
    const desc = 'The x coordinate, in pixels';
    expect(mod.coordParamDesc(desc)).toBe(desc);
  } finally {
    restore();
  }
});

test('coordParamDesc rewrites when normalized', async () => {
  const { mod, restore } = await loadCoordNorm({
    MOBILE_MCP_COORDINATE_SPACE: '1',
  });
  try {
    const result = mod.coordParamDesc('The x coordinate, in pixels');
    expect(result).toContain('0-1000 normalized');
  } finally {
    restore();
  }
});
