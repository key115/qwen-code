/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: macOS で「今どの修飾キー（Shift/Ctrl/Alt/Cmd）が押されているか」を
// OS に直接問い合わせるネイティブアドオン（native-modifiers/modifiers.c をビルドした modifiers.node）の
// ラッパー。Terminal.app は Shift+Enter を通常の Enter と同じバイト列で送るため、端末入力だけでは
// 区別できない。そこで Enter を受け取った瞬間に Shift が押されているかを OS に聞いて判別する。
// 呼び出し元: ui/contexts/KeypressContext.tsx（prewarm と isModifierPressed）、
// ui/constants/shortcuts.ts と ui/utils/terminalSetup.ts（利用可否の判定）。
// macOS 以外・読み込み失敗時は常に「押されていない」を返し、機能を無効化するだけでエラーにはしない。

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  repairBunNativesRuntime,
  runLogger,
} from '@qwen-code/core';

export type ModifierName = 'shift' | 'ctrl' | 'alt' | 'cmd';

export interface ModifierState {
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  cmd: boolean;
}

// 【補足】ネイティブアドオンが公開している関数の形。prewarm は初回問い合わせの遅延（権限確認や
// ライブラリ初期化）をキー入力前に済ませておくためのもの。
interface NativeModifierBinding {
  isModifierPressed(modifier: ModifierName): boolean;
  getModifiers(): ModifierState;
  prewarm(): void;
}

// 【補足】nativeBinding は 3 状態のキャッシュ: undefined = 未ロード、null = 利用不可、それ以外 = ロード済み。
const requireFromHere = createRequire(import.meta.url);
let nativeBinding: NativeModifierBinding | null | undefined;

function nativeRelativePath(): string {
  return path.join(
    'prebuilds',
    `darwin-${process.arch}`,
    'modifiers.node',
  );
}

// 【補足】アドオンファイルを探す候補パスを優先順に並べる:
// 1. Bun の単体バイナリとして配布されている場合、ネイティブ部分を展開したディレクトリ配下。
// 2. ソース実行・npm 公開版の場合、このファイルからの相対パス（src/native-modifiers または dist/src/native-modifiers）。
function nativeBindingCandidates(): string[] {
  const relativePath = nativeRelativePath();
  const candidates: string[] = [];
  const extractedRuntime = repairBunNativesRuntime();
  if (extractedRuntime) {
    candidates.push(
      path.join(
        extractedRuntime,
        'node_modules/@qwen-code/native-modifiers',
        relativePath,
      ),
    );
  }

  // Source runs resolve under packages/cli/src/native-modifiers. The package
  // build copies the same tree under dist/src/native-modifiers, so this path
  // also works for the published Node.js CLI.
  // ソースからの実行では packages/cli/src/native-modifiers を基準に解決する。
  // パッケージのビルド時に同じツリーを dist/src/native-modifiers にコピーするため、公開版の Node.js CLI でもこのパスを使用できる。
  candidates.push(
    fileURLToPath(
      new URL(`../../native-modifiers/${relativePath}`, import.meta.url),
    ),
  );
  return candidates;
}

// 【補足】require した結果が期待どおりの関数を持つかを実行時に確認する型ガード。
// 戻り値の `candidate is NativeModifierBinding` により、true の場合 TypeScript が型を絞り込む。
function isNativeModifierBinding(
  candidate: unknown,
): candidate is NativeModifierBinding {
  if (!candidate || typeof candidate !== 'object') return false;
  const binding = candidate as Partial<NativeModifierBinding>;
  return (
    typeof binding.isModifierPressed === 'function' &&
    typeof binding.getModifiers === 'function' &&
    typeof binding.prewarm === 'function'
  );
}

function getNativeBinding(): NativeModifierBinding | null {
  if (nativeBinding !== undefined) return nativeBinding;
  if (process.platform !== 'darwin') {
    nativeBinding = null;
    return nativeBinding;
  }

  // 【補足】候補を順に試し、最初に読み込めたものを採用する。全滅したら null をキャッシュして
  // 以後は再試行しない（キー入力のたびにファイル探索するのを避ける）。
  let lastError: unknown;
  for (const candidatePath of nativeBindingCandidates()) {
    try {
      const candidate = requireFromHere(candidatePath) as unknown;
      if (!isNativeModifierBinding(candidate)) {
        throw new Error('Native modifier binding has an invalid interface');
      }
      nativeBinding = candidate;
      return nativeBinding;
    } catch (error) {
      lastError = error;
    }
  }

  nativeBinding = null;
  runLogger.debug(
    'Native macOS modifier detection is unavailable; Shift+Enter detection in Terminal.app is disabled.',
    lastError,
  );
  return nativeBinding;
}

// 【補足】ネイティブ呼び出しが一度でも例外を投げたら、このプロセスの間は機能を無効化する。
// 壊れた状態で毎キー入力ごとに例外とログが出続けるのを防ぐため。
function disableBindingAfterError(action: string, error: unknown): void {
  nativeBinding = null;
  runLogger.debug(
    `Native macOS modifier detection failed during ${action}; disabling it for this process.`,
    error,
  );
}

/** Loads the native binding and performs one modifier-state query. */
// ネイティブバインディングを読み込み、修飾キーの状態を一度問い合わせる。
export function prewarmNativeModifierDetector(): boolean {
  const binding = getNativeBinding();
  if (!binding) return false;
  try {
    binding.prewarm();
    return true;
  } catch (error) {
    disableBindingAfterError('prewarm', error);
    return false;
  }
}

// 【補足】ネイティブ検出が使えるか。ショートカット案内で Shift+Enter を表示するかの判断などに使う。
export function isNativeModifierDetectionAvailable(): boolean {
  return getNativeBinding() !== null;
}

// 【補足】指定した修飾キーが今押されているか。KeypressContext.tsx が Enter 受信時に Shift を確認する。
export function isModifierPressed(modifier: ModifierName): boolean {
  const binding = getNativeBinding();
  if (!binding) return false;
  try {
    return binding.isModifierPressed(modifier);
  } catch (error) {
    disableBindingAfterError('modifier query', error);
    return false;
  }
}

// 【補足】全修飾キーの状態をまとめて返す。利用不可なら null。
export function getPressedModifiers(): ModifierState | null {
  const binding = getNativeBinding();
  if (!binding) return null;
  try {
    return binding.getModifiers();
  } catch (error) {
    disableBindingAfterError('modifier query', error);
    return null;
  }
}
