/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CoreEvent,
  coreEvents,
  runLogger,
  createHookConfigurationRef,
  type Config,
  type HookDiagnosticsSnapshot,
} from '@qwen-code/core';
import { originalHookSettingsPath } from '@qwen-code/resource';
import type { LoadedSettings } from './config/settings.js';

// 【補足】このファイルの役割: フック（hooks: ツール実行前後などにユーザー定義コマンドを走らせる仕組み）の
// 設定に関する診断情報（読み込み失敗・不正な設定項目など）をまとめたスナップショットを作り、変化時に配信する。
//   - buildHookDiagnostics(): 現在の診断を集めて HookDiagnosticsSnapshot を返す。
//   - createHookDiagnosticsPublisher(): HookDiagnosticsChanged イベントを購読し、変化のたびに非同期で再構築して publish する。
// 主な呼び出し元は thread-manager/thread-session/turn/sessionBroadcast.ts。配信された診断は
// headless/streamJsonOutput.ts の hook_diagnostics フレームなどとして外部に出る。
// 診断は外部に出るため、生のエラー内容・パス・スタックトレースを漏らさない方針で作られている。

/** Project existing diagnostics only. This does not read files or run hooks. */
// すでにある診断情報だけを表示用に変換する。ファイル読み込みやフック実行は行わない。
// 【補足】引数 failed は「前回の再読み込み自体が失敗した」ことを示し、true なら hook_reload_error を追加する。
// 診断の集め方:
//   1. フックレジストリが持つ実行時の診断（hook_ref で設定ファイル上の位置を参照付け）
//   2. 設定ソース（user / project / local / flag）ごとの読み込み失敗・検証エラー
//      （project / local は信頼済みフォルダーのときだけ対象）
//   3. プラグインのフック読み込み失敗
// readStatus は failed → 'failed'、一部読めない設定があれば 'partial'、それ以外 'complete'。
export function buildHookDiagnostics(
  config: Config,
  settings: LoadedSettings,
  failed = false,
): HookDiagnosticsSnapshot {
  // 【補足】設定ソース・イベント名・グループ番号・フック番号から、元の設定ファイル内のフック定義を指す参照（hook_ref）を作る。
  // runtimePosition が true のときは、実行時の配列位置を元の設定ファイル上の位置へ変換してから引く
  // （実行時の配列は不正項目を除外するなどで位置がずれ得るため【推測】）。該当が無ければ undefined。
  const reference = (
    source: string,
    event: string,
    groupIndex: number,
    hookIndex: number,
    runtimePosition = false,
  ): string | undefined => {
    if (!['user', 'project', 'local', 'flag'].includes(source))
      return undefined;
    const file = settings[source as 'user' | 'project' | 'local' | 'flag'];
    if (runtimePosition) {
      const originalPath = originalHookSettingsPath(file.settings, [
        'hooks',
        event,
        groupIndex,
        'hooks',
        hookIndex,
      ]);
      groupIndex = originalPath[2] as number;
      hookIndex = originalPath[4] as number;
    }
    const groups: unknown = (
      file.originalSettings.hooks as Record<string, unknown> | undefined
    )?.[event];
    const group: unknown = Array.isArray(groups)
      ? groups[groupIndex]
      : undefined;
    const hooks =
      group && typeof group === 'object' && 'hooks' in group
        ? group.hooks
        : undefined;
    const hook: unknown = Array.isArray(hooks) ? hooks[hookIndex] : undefined;
    return hook === undefined
      ? undefined
      : createHookConfigurationRef(
          `settings:${source}`,
          event,
          groupIndex,
          hookIndex,
          hook,
        );
  };
  const diagnostics =
    config
      .getHookSystem()
      ?.getRegistry()
      .getDiagnostics((source, event, groupIndex, hookIndex) =>
        reference(source, event, groupIndex, hookIndex, true),
      ) ?? [];
  let incomplete = false;
  for (const source of ['user', 'project', 'local', 'flag'] as const) {
    if (!config.isSettingSourceAllowed(source)) continue;
    if (
      (source === 'project' || source === 'local') &&
      !config.isTrustedFolder()
    )
      continue;
    const file = settings[source];
    if (file.loadRejected) {
      incomplete = true;
      diagnostics.push({
        code: 'settings_load_error',
        message:
          'Could not read or parse settings containing Hook configuration.',
      });
      continue;
    }
    for (const error of settings.errors.filter(
      (error) => error.path === file.path,
    )) {
      // Recoverable settings validation already supplies the affected field.
      // Never forward raw parser errors, paths, plugin identities or stack traces.
      // 回復可能な設定の検証エラーには、すでに対象フィールドが含まれている。
      // 生のパーサーエラー、パス、プラグインの識別情報、スタックトレースを転送しない。
      // 【補足】「Ignored invalid setting "hooks.PreToolUse[0].hooks[1]": 理由」形式のメッセージだけを拾い、
      // フィールド名と理由を取り出す。さらにフィールドからイベント名・グループ番号・フック番号を抜いて hook_ref を作る。
      const match =
        /^Ignored invalid setting "(hooks(?:\.[\w]+|\[\d+\])*)": (.+)$/s.exec(
          error.message,
        );
      if (match) {
        const target = /^hooks\.(\w+)\[(\d+)\]\.hooks\[(\d+)\](?:\.|$)/.exec(
          match[1],
        );
        const hookRef = target
          ? reference(source, target[1], Number(target[2]), Number(target[3]))
          : undefined;
        diagnostics.push({
          ...(hookRef ? { hook_ref: hookRef, event: target![1] } : {}),
          code: 'settings_load_error',
          field: match[1],
          message: match[2],
        });
      }
    }
  }
  if (config.isSettingSourceAllowed('plugin')) {
    for (const error of config.getPluginErrors()) {
      if (
        error.type === 'hook-load-failed' ||
        (error.type === 'component-load-failed' && error.component === 'hooks')
      ) {
        incomplete = true;
        diagnostics.push({
          code: 'plugin_hook_load_error',
          message:
            'Could not load Hook configuration. Check its format and readability.',
        });
      }
    }
  }
  if (failed) {
    diagnostics.push({
      code: 'hook_reload_error',
      message:
        'Could not refresh Hook diagnostics. Previous results may be out of date.',
    });
  }
  return {
    readStatus: failed ? 'failed' : incomplete ? 'partial' : 'complete',
    checkedAt: new Date().toISOString(),
    diagnostics,
  };
}

/** Session-local subscription; initial publication is deferred until SDK init. */
// セッション内だけで購読する。最初の公開は SDK の初期化まで待つ。
// 【補足】戻り値は start()/dispose() を持つオブジェクト。start() 前の変化通知は無視され、start() 時に初回を配信する。
// 短時間に続く通知は setImmediate で 1 回にまとめ（pending があれば再予約しない）、最新の failed 状態で再構築する。
// dispose() で予約の取り消しとイベント購読の解除を行う。
export function createHookDiagnosticsPublisher(options: {
  config: Config;
  getSettings: () => LoadedSettings;
  publish: (snapshot: HookDiagnosticsSnapshot) => void;
}): { start(): void; dispose(): void } {
  let started = false;
  let disposed = false;
  let pending: ReturnType<typeof setImmediate> | undefined;
  let latestFailed = false;
  const schedule = (failed = false) => {
    if (!started || disposed) return;
    latestFailed = failed;
    if (pending) return;
    // Yield to the event loop, not a microtask: initialization/reload callers
    // never build, serialize or wait for this optional diagnostic snapshot.
    // Coalesce a burst into the latest state, including successful repairs.
    // マイクロタスクではなくイベントループに処理を戻す。任意の診断スナップショットの
    // 組み立てや直列化を、初期化・再読み込みの呼び出し元に実行させたり待たせたりしない。
    // 連続する通知は、修復に成功した結果も含めて最新の状態にまとめる。
    pending = setImmediate(() => {
      pending = undefined;
      if (disposed) return;
      try {
        options.publish(
          buildHookDiagnostics(
            options.config,
            options.getSettings(),
            latestFailed,
          ),
        );
      } catch {
        // Diagnostics are best-effort. Never fail the session or leak config
        // contents through an exception; the next refresh can try again.
        // 診断は可能な範囲で行う。失敗してもセッションを止めたり、
        // 例外から設定内容を漏らしたりせず、次回の更新で再度試みる。
        runLogger.warn(
          '[HookDiagnostics] Background snapshot publication failed',
        );
      }
    });
  };
  const unsubscribe = coreEvents.onSessionEvent(
    CoreEvent.HookDiagnosticsChanged,
    options.config.getSessionId(),
    ({ failed }) => schedule(failed),
  );
  return {
    start() {
      if (started || disposed) return;
      started = true;
      schedule();
    },
    dispose() {
      disposed = true;
      if (pending) clearImmediate(pending);
      pending = undefined;
      unsubscribe();
    },
  };
}
