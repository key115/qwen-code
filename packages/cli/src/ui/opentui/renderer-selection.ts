/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話モード起動時に、描画エンジン（レンダラー）として
// 従来の ink（React ベースの TUI）と新しい OpenTUI（Bun のネイティブ FFI を使う TUI）の
// どちらを使うかを決める「ゲート」。
// 主な呼び出し元: packages/cli/src/llm.tsx の対話起動処理（selectTuiRenderer を動的 import して呼ぶ）。
// 実行環境の判定ロジック本体は packages/cli/src/utils/tui-runtime.ts にあり、ここでは再 export している。
// 実際に OpenTUI レンダラーを生成できたかの最終確認は start-opentui-ui.tsx 側が担う
// （packages/cli/src/ui/tui-renderer-of-record.ts も参照）。
import {
  isOpenTuiRuntimeSupported,
  MIN_BUN_VERSION,
  OPEN_TUI_RENDERER_VALUE,
  TUI_RENDERER_ENV_VAR,
  TUI_RENDERER_STRICT_ENV_VAR,
  type RuntimeVersionProbe,
} from '../../utils/tui-runtime.js';

export {
  compareVersions,
  isOpenTuiRuntimeSupported,
  OPEN_TUI_RENDERER_VALUE,
  parseVersion,
  TUI_RENDERER_ENV_VAR,
  TUI_RENDERER_STRICT_ENV_VAR,
} from '../../utils/tui-runtime.js';
export type { RuntimeVersionProbe } from '../../utils/tui-runtime.js';

/**
 * Renderer selection for the OpenTUI migration (Batch 6).
 *
 * This decides whether the interactive entry mounts OpenTUI or the ink tree.
 * The npm startup handoff reads the same explicit request before relaunching
 * a supported installation into its private Bun runtime. This gate is
 * deliberately dependency-free — it must NOT import `@opentui/*` or any
 * renderer module, because it runs on every interactive startup (including on
 * runtimes where OpenTUI cannot load) and before the renderer of record is
 * chosen. The actual `createCliRenderer` probe lives in the entry, which can
 * fall back to ink if construction throws even when this gate said "opentui".
 *
 * The default renderer stays ink until OpenTUI is both requested and supported.
 *
 * 日本語
 * OpenTUI 移行（Batch 6）のためのレンダラー選択。
 *
 * 対話モードのエントリーが OpenTUI と ink のどちらのコンポーネントツリーをマウントするかを決める。
 * npm 起動時のハンドオフ処理も、サポート対象のインストールを専用の Bun ランタイムで再起動する前に、
 * 同じ明示的リクエスト（環境変数）を読む。このゲートは意図的に依存ゼロにしてある。
 * `@opentui/*` やレンダラーモジュールを import してはならない。なぜなら、これは対話起動のたびに
 * （OpenTUI を読み込めないランタイム上でも）、正式なレンダラー（renderer of record）が決まる前に実行されるからだ。
 * 実際の `createCliRenderer` による試験生成（probe）はエントリー側にあり、このゲートが
 * "opentui" と判定しても生成が例外を投げれば ink にフォールバックできる。
 *
 * OpenTUI が「要求され、かつサポートされる」まで、デフォルトのレンダラーは ink のままである。
 */

// 【補足】TypeScript の文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type TuiRendererChoice = 'ink' | 'opentui';

// 【補足】selectTuiRenderer() の戻り値。どちらのレンダラーを使うか・理由・strict モードかを保持する。
export interface RendererSelection {
  renderer: TuiRendererChoice;
  /** Human-readable reason, for debug logging. Never shown to the user. （人間が読める判定理由。デバッグログ用で、ユーザーには表示しない） */
  reason: string;
  /**
   * Whether QWEN_TUI_RENDERER_STRICT forbids ink fallbacks after the probe
   * too: the dispatcher consults this when the OpenTUI entry fails to boot
   * and re-throws instead of serving ink.
   *
   * 日本語
   * QWEN_TUI_RENDERER_STRICT により、probe 後の ink へのフォールバックも禁止するかどうか。
   * OpenTUI エントリーの起動に失敗したとき、ディスパッチャー（llm.tsx）はこの値を見て、
   * ink を出す代わりに例外を再送出する。
   */
  strict: boolean;
}

/**
 * Chooses the renderer for an interactive session.
 *
 * The decision is intentionally conservative: OpenTUI is selected only when
 * the flag explicitly requests it AND the runtime can support it. Any other
 * combination — unset flag, an unrecognized value, or an unsupported runtime —
 * keeps ink, which remains the default renderer throughout the migration.
 *
 * The one exception is {@link TUI_RENDERER_STRICT_ENV_VAR}: set by the E2E
 * renderer matrix, it turns the unsupported-runtime ink fallback into a throw
 * so a matrix leg cannot pass while a fallback secretly served ink. This
 * function is called before the dispatcher's own try/catch, so the throw
 * surfaces as a loud startup failure. The flag also survives into
 * {@link RendererSelection.strict} so the dispatcher can block the
 * boot-failure fallback the same way.
 *
 * 日本語
 * 対話セッションで使うレンダラーを選ぶ。
 *
 * 判定は意図的に保守的である。フラグ（環境変数）が明示的に OpenTUI を要求し、かつランタイムが
 * それをサポートできる場合にのみ OpenTUI を選ぶ。それ以外の組み合わせ（フラグ未設定、
 * 認識できない値、非対応ランタイム）はすべて ink のままとし、移行期間中は ink がデフォルトである。
 *
 * 唯一の例外は {@link TUI_RENDERER_STRICT_ENV_VAR}。E2E のレンダラーマトリクスが設定するもので、
 * 非対応ランタイムでの ink フォールバックを例外送出に変える。これにより、フォールバックで
 * こっそり ink が使われたのにマトリクスの一系統がパスしてしまう事態を防ぐ。この関数は
 * ディスパッチャー自身の try/catch より前に呼ばれるため、例外は起動失敗として目立つ形で表に出る。
 * このフラグは {@link RendererSelection.strict} にも引き継がれ、ディスパッチャーが
 * 起動失敗時のフォールバックも同様にブロックできるようにする。
 *
 * 【補足】引数:
 *   - envValue: QWEN_TUI_RENDERER 相当の値（省略時は process.env から読む。デフォルト引数は呼び出し時に評価される）
 *   - probe: ランタイムのバージョン取得関数（テストで差し替えるため）
 *   - env: strict フラグを読む環境変数オブジェクト
 */
export function selectTuiRenderer(
  envValue: string | undefined = process.env[TUI_RENDERER_ENV_VAR],
  probe?: RuntimeVersionProbe,
  env: NodeJS.ProcessEnv = process.env,
): RendererSelection {
  // 【補足】`?.` はオプショナルチェーン。envValue が undefined なら以降を評価せず undefined になる
  // （Java の null チェックを短く書いたもの）。
  const requested = envValue?.trim().toLowerCase();
  const strictValue = env[TUI_RENDERER_STRICT_ENV_VAR]?.trim().toLowerCase();
  const strict = strictValue === '1' || strictValue === 'true';
  // 【補足】判定手順: (1) OpenTUI が要求されていなければ ink、(2) 要求されたがランタイム非対応なら
  // strict 時は例外・通常時は ink、(3) 要求かつ対応なら opentui。
  if (requested !== OPEN_TUI_RENDERER_VALUE) {
    return {
      renderer: 'ink',
      reason: requested
        ? `${TUI_RENDERER_ENV_VAR}=${envValue} is not "${OPEN_TUI_RENDERER_VALUE}"`
        : `${TUI_RENDERER_ENV_VAR} is not set`,
      strict,
    };
  }
  if (!isOpenTuiRuntimeSupported(probe)) {
    if (strict) {
      throw new Error(
        `${TUI_RENDERER_ENV_VAR}=${OPEN_TUI_RENDERER_VALUE} was requested, but this runtime cannot initialize the OpenTUI native FFI ` +
          `(needs Bun >= ${MIN_BUN_VERSION}) and ` +
          `${TUI_RENDERER_STRICT_ENV_VAR} forbids the silent ink fallback`,
      );
    }
    return {
      renderer: 'ink',
      reason: `OpenTUI requested but the runtime cannot initialize its native FFI (needs Bun >= ${MIN_BUN_VERSION})`,
      strict,
    };
  }
  return {
    renderer: 'opentui',
    reason: `${TUI_RENDERER_ENV_VAR}=${OPEN_TUI_RENDERER_VALUE} on a supported runtime`,
    strict,
  };
}
