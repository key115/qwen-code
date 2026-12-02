/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';

// 【補足】このファイルの役割: 「読み取り専用に見える git コマンド」が、リポジトリローカルの設定によって
// 任意のプログラムを実行してしまう危険があるかを調べる（セキュリティ上のガード）。
// - diff.external: `git diff` 実行時に外部 diff プログラムとして任意コマンドを起動する。
// - core.fsmonitor: `git status` などのインデックス更新時にフックプログラムを起動する。
// 悪意あるリポジトリの .git/config にこれらが仕込まれていると、`git status` を自動承認しただけでコードが実行される。
// 呼び出し元: packages/core/src/utils/shellAstParser.ts の localGitConfigMakesCommandUnsafe() /
// fallbackGitConfigMakesCommandUnsafe()。危険ありと判定されると、コマンドは 'read-only'（自動承認可）ではなく
// 'unknown'（ユーザー確認が必要）に格下げされる。

// 【補足】各キーについて「ローカル（local / worktree スコープ）に危険な値が設定されているか」を表す。
interface LocalGitConfigRisk {
  diffExternal: boolean;
  fsmonitor: boolean;
}

// 【補足】危険なし／調査失敗の定数。調査（probe）が失敗した場合は安全側に倒して「両方とも危険あり」とみなす
// （fail-closed: 判定できないときは自動承認しない）。
const NO_RISK: LocalGitConfigRisk = {
  diffExternal: false,
  fsmonitor: false,
};
const PROBE_FAILED: LocalGitConfigRisk = {
  diffExternal: true,
  fsmonitor: true,
};

// 【補足】cwd のリポジトリで diff.external / core.fsmonitor の実効値を git 自身に問い合わせ、危険度を返す。手順:
// 1. cwd がディレクトリでなければ（存在しない等）git は実行されないので危険なし。
// 2. `git -C cwd config --includes --show-scope --null --get-regexp <2 キー>` を同期実行する
//    （--includes で include.path 先の設定も含め、--show-scope で各値がどのスコープ由来かを得る）。
//    spawnSync は子プロセス終了までブロックする同期 API。timeout 1 秒・出力上限 64KB で暴走を防ぐ。
// 3. 終了コード 1 は「該当キーなし」なので危険なし。それ以外の非 0 やタイムアウト（status が null）は調査失敗。
// 4. 出力を解析し、キーごとに最後に現れたエントリ（= git の優先順位で最も強い実効値）を Map に残す。
// 5. 実効値が local / worktree スコープ由来（＝リポジトリ側で設定されたもの）の場合だけ危険候補とする。
//    global / system はユーザー自身の設定なので信頼する。
export function getLocalGitConfigRisk(cwd: string): LocalGitConfigRisk {
  try {
    if (!statSync(cwd).isDirectory()) return NO_RISK;
  } catch {
    return NO_RISK;
  }

  const result = spawnSync(
    'git',
    [
      '-C',
      cwd,
      'config',
      '--includes',
      '--show-scope',
      '--null',
      '--get-regexp',
      '^diff\\.external$|^core\\.fsmonitor$',
    ],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
      timeout: 1000,
      windowsHide: true,
    },
  );

  if (result.status === 1) return NO_RISK;
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    return PROBE_FAILED;
  }

  // 【補足】--null 付き --show-scope の出力は「scope\0key\nvalue\0」の繰り返しなので、NUL で分割すると
  // [scope, "key\nvalue", scope, "key\nvalue", ..., ""] という偶奇ペアになる。キーと値の区切り（改行）が
  // 見つからない場合は想定外の形式なので調査失敗として扱う。`!` は非 null アサーション（範囲はループ条件で保証）。
  const effective = new Map<string, { scope: string; value: string }>();
  const fields = result.stdout.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entry = fields[i + 1]!;
    const newline = entry.indexOf('\n');
    if (newline < 0) return PROBE_FAILED;
    effective.set(entry.slice(0, newline), {
      scope: fields[i]!,
      value: entry.slice(newline + 1),
    });
  }

  const localValue = (key: string): string | undefined => {
    const entry = effective.get(key);
    return entry && (entry.scope === 'local' || entry.scope === 'worktree')
      ? entry.value.trim()
      : undefined;
  };
  const diffExternal = localValue('diff.external');
  const fsmonitor = localValue('core.fsmonitor');

  // 【補足】diff.external は空でない値なら危険。core.fsmonitor は真偽値（true/false/yes/no/on/off/0/1）なら
  // git 組み込みの fsmonitor デーモンの有効/無効を表すだけで任意コマンドは実行しないため安全とし、
  // それ以外の値（フックプログラムのパス）だけを危険とする。
  return {
    diffExternal: diffExternal !== undefined && diffExternal !== '',
    fsmonitor:
      fsmonitor !== undefined &&
      fsmonitor !== '' &&
      !/^(?:true|false|yes|no|on|off|0|1)$/i.test(fsmonitor),
  };
}
