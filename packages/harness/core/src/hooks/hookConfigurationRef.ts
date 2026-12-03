/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 設定ファイル内の個々のフック定義を一意に指す「参照キー（hook_ref）」を SHA-256 で生成する。
// - 用途は診断情報（hookDiagnostics.ts の HookDiagnostic.hook_ref）と実行時のフック定義の対応付け。
//   呼び出し元: hookRegistry.ts（フック登録時）、packages/harness/cli/src/hookDiagnostics.ts（診断生成時）、
//   plugins/pluginLoader.ts（プラグイン読み込み時の rememberPluginHookRefs）。
// - キーには「設定の出所・イベント名・グループ位置・フック位置・フック内容」を含めるので、
//   内容が変わればキーも変わり、古い診断が自動的に無効になる。

import { createHash } from 'node:crypto';

/** v1：来源、原始位置和内容共同标识条目；内容变化使旧诊断失效。 */
// （上の中国語コメントの訳）v1 形式: 出所（source）・元の位置・内容の組み合わせでエントリを識別する。
// 内容が変われば古い診断は無効になる。
// 【補足】JSON.stringify は配列の順序を保つので、位置情報を含めた固定順の配列をハッシュ化している。
// 'hook-ref-v1' はフォーマットのバージョン識別子で、将来形式を変えたときに旧キーと衝突させないためのもの。
// source.normalize('NFC') は Unicode 正規化で、同じ見た目のパス文字列（例: macOS の濁点分解形）を同一視するため。
export function createHookConfigurationRef(
  source: string,
  event: string,
  groupIndex: number,
  hookIndex: number,
  hook: unknown,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'hook-ref-v1',
        source.normalize('NFC'),
        event,
        groupIndex,
        hookIndex,
        canonical(hook),
      ]),
    )
    .digest('hex');
}
// 【補足】オブジェクトのキーを再帰的にソートした「正規形（canonical form）」を作る。
// JSON.stringify はキーの挿入順で出力するため、{a,b} と {b,a} が別文字列になってしまう。
// キー順だけが異なる同一内容のフック定義に同じ hook_ref を割り当てるために必要。
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

// 【補足】プラグインのフックグループ（オブジェクト）→ 各フックの hook_ref 配列 の対応表。
// WeakMap はキーのオブジェクトが他から参照されなくなると自動で GC される Map（Java の WeakHashMap に相当）。
// グループオブジェクト自体に余計なプロパティを付けずに情報を紐付けられる。
const pluginRefs = new WeakMap<object, readonly string[]>();
/** 在插件配置合并之前记录原始声明位置，不改变配置和校验行为。 */
// （上の中国語コメントの訳）プラグイン設定がマージされる前に、元の宣言位置を記録しておく。
// 設定内容や検証の挙動は変えない。
// 【補足】plugins/pluginLoader.ts から呼ばれる。マージ後は配列位置が変わってしまうため、
// マージ前の位置で hook_ref を計算し、グループオブジェクトをキーに保存しておく。
export function rememberPluginHookRefs(
  config: Record<string, unknown>,
  source: string,
): void {
  for (const [event, groups] of Object.entries(config)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, groupIndex) => {
      if (group && typeof group === 'object' && Array.isArray(group.hooks)) {
        pluginRefs.set(
          group,
          group.hooks.map((hook: unknown, hookIndex: number) =>
            createHookConfigurationRef(
              source,
              event,
              groupIndex,
              hookIndex,
              hook,
            ),
          ),
        );
      }
    });
  }
}
// 【補足】rememberPluginHookRefs() で記録した hook_ref を取り出す。
// hookRegistry.ts がプラグイン由来のフックを登録する際に呼び、記録がなければ undefined を返す。
export function getPluginHookRef(
  group: object,
  hookIndex: number,
): string | undefined {
  return pluginRefs.get(group)?.[hookIndex];
}
