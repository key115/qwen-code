/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Detects coding agents on the user's PATH that qwen-live can drive as ACP
 * backends. Each agent is probed with `--version` (cheap, non-blocking);
 * the ACP handshake itself is left to the daemon's preflight.
 *
 * 日本語
 * qwen-live が ACP（Agent Client Protocol）バックエンドとして操作できるコーディングエージェントを、
 * ユーザーの PATH 上から検出する。各エージェントは `--version` で軽く（すぐ終わる処理で）存在確認するだけで、
 * ACP のハンドシェイク自体はデーモン側の事前チェック（preflight）に任せる。
 */

// 【補足】このファイルの役割:
// - `qwen-live init` の対話セットアップで、インストール済みのエージェント（Qoder CLI / Qwen Code /
//   Gemini CLI / Claude Code / Codex）を列挙するための検出ロジック。
// - 呼び出し元: packages/qwen-live/src/init.ts の runInit() が detectAgents() を呼び、
//   結果をユーザーに選択させて config.json の backends に書き込む。
// - ACP にネイティブ対応するエージェントは本体を `--acp` 等で直接起動し、非対応のもの（claude/codex）は
//   npx 経由でアダプタパッケージを起動する。
// - 同期 API（spawnSync / statSync）を使っているのは、init が対話 CLI で一度だけ走る処理のため【推測】。

import { spawnSync } from 'node:child_process';
import { accessSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export interface DetectedAgent {
  /** Display name for the prompt. （プロンプトに表示する名前） */
  label: string;
  /** Backend name for config.json (matches the name pattern). （config.json に書くバックエンド名。名前の形式チェックに合致する） */
  name: string;
  /** Resolved command to spawn the agent. （エージェント起動に使う解決済みコマンド） */
  command: string;
  /** Args to enter ACP mode. （ACP モードに入るための引数） */
  args: string[];
  /** Detected version string (may be empty). （検出したバージョン文字列。空の場合もある） */
  version: string;
  /** Environment variables the agent needs (e.g. CODEX_PATH). （エージェントが必要とする環境変数。例: CODEX_PATH） */
  env?: Record<string, string>;
}

/** Agent definitions: how to detect + how to launch in ACP mode. （エージェント定義: 検出方法と ACP モードでの起動方法） */
// 【補足】ReadonlyArray<{...}> は読み取り専用配列の型（Java の Collections.unmodifiableList に近いが、
// コンパイル時のみの制約）。配列の並び順がそのまま検出結果の優先順位（init の既定選択肢の順）になる。
const AGENT_SPECS: ReadonlyArray<{
  label: string;
  name: string;
  binary: string;
  acpArgs: string[];
  /** If true, the agent itself is the ACP server. If false, use npx adapter. （true ならエージェント自体が ACP サーバー。false なら npx でアダプタを使う） */
  native: boolean;
  /** Adapter package for non-native agents. （非ネイティブエージェント用のアダプタパッケージ） */
  adapterPackage?: string;
  /** Env to pass through for non-native agents. （非ネイティブエージェントに渡す環境変数名） */
  envKey?: string;
}> = [
  {
    label: 'Qoder CLI',
    name: 'qodercli',
    binary: 'qodercli',
    acpArgs: ['--acp'],
    native: true,
  },
  {
    label: 'Qwen Code',
    name: 'qwen',
    binary: 'qwen',
    acpArgs: ['--acp'],
    native: true,
  },
  {
    label: 'Gemini CLI',
    name: 'gemini',
    binary: 'gemini',
    acpArgs: ['--experimental-acp'],
    native: true,
  },
  {
    // 【補足】非ネイティブの場合、acpArgs は npx に渡す引数（`npx -y <アダプタ>`）になる。
    label: 'Claude Code',
    name: 'claude',
    binary: 'claude',
    acpArgs: ['-y', '@agentclientprotocol/claude-agent-acp'],
    native: false,
    adapterPackage: '@agentclientprotocol/claude-agent-acp',
  },
  {
    label: 'Codex',
    name: 'codex',
    binary: 'codex',
    acpArgs: ['-y', '@agentclientprotocol/codex-acp'],
    native: false,
    adapterPackage: '@agentclientprotocol/codex-acp',
    envKey: 'CODEX_PATH',
  },
];

/**
 * Resolve a command name to an absolute path on the PATH.
 * Returns undefined if not found. Supports PATHEXT on Windows.
 *
 * 日本語
 * コマンド名を PATH 上の絶対パスに解決する。見つからなければ undefined を返す。
 * Windows の PATHEXT（.EXE;.CMD などの実行可能拡張子一覧）にも対応する。
 */
function findExecutable(command: string): string | undefined {
  // Absolute or relative path — return as-is if it exists.
  // 絶対パスまたは相対パスの場合は、存在すればそのまま返す。
  if (command.includes('/') || command.includes('\\')) {
    try {
      accessSync(command);
      return command;
    } catch {
      return undefined;
    }
  }
  const pathEnv = process.env['PATH'] ?? '';
  const pathExt = process.env['PATHEXT'];
  const extensions = pathExt ? pathExt.split(';') : [''];
  // 【補足】PATHEXT が無い環境（Linux/macOS）では拡張子なし（''）の 1 通りだけを試す。
  // delimiter は OS ごとの PATH 区切り文字（POSIX は ':'、Windows は ';'）。
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, command + ext);
      try {
        const stat = statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        /* not found, continue */
        // 見つからない場合は次の候補へ進む。
      }
    }
  }
  return undefined;
}

/**
 * Probe a binary with `--version` (3s timeout). Returns the trimmed
 * stdout, or undefined if the probe failed.
 *
 * 日本語
 * バイナリを `--version` 付きで実行して確認する（タイムアウト 3 秒）。
 * 前後の空白を除いた出力（先頭行）を返し、確認に失敗したら undefined を返す。
 * 【補足】spawnSync は子プロセスの終了まで同期的に待つ（イベントループをブロックする）。
 * timeout を付けているのは、ハングするバイナリで init が止まらないようにするため。
 */
function probeVersion(binary: string): string | undefined {
  const resolved = findExecutable(binary);
  if (!resolved) return undefined;
  try {
    const result = spawnSync(resolved, ['--version'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    });
    if (result.status === 0) {
      return (result.stdout || result.stderr || '').trim().split('\n')[0];
    }
    // Some CLIs exit non-zero on --version but still print to stderr.
    // CLI によっては --version で 0 以外の終了コードを返しつつ stderr にバージョンを出すものがある。
    const fallback = (result.stderr || '').trim().split('\n')[0];
    return fallback || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detect all supported coding agents installed on the current machine.
 * Returns an array of DetectedAgent, ordered by the spec priority
 * (qodercli first, then qwen, gemini, claude, codex).
 *
 * 日本語
 * 現在のマシンにインストールされている対応コーディングエージェントをすべて検出する。
 * AGENT_SPECS の優先順（qodercli → qwen → gemini → claude → codex）で並んだ DetectedAgent 配列を返す。
 * 【補足】呼び出し元は packages/qwen-live/src/init.ts の runInit()。
 * バージョン取得に失敗したエージェントは「未インストール」とみなして除外する。
 */
export function detectAgents(): DetectedAgent[] {
  const found: DetectedAgent[] = [];
  for (const spec of AGENT_SPECS) {
    const version = probeVersion(spec.binary);
    if (!version) continue;
    if (spec.native) {
      const resolved = findExecutable(spec.binary);
      if (!resolved) continue;
      found.push({
        label: spec.label,
        name: spec.name,
        command: resolved,
        args: spec.acpArgs,
        version,
      });
    } else {
      // Non-native: use npx to run the adapter. The binary itself
      // (claude/codex) must be on PATH for the adapter to find it.
      // 非ネイティブ: npx でアダプタを実行する。アダプタが本体を見つけられるよう、
      // バイナリ本体（claude/codex）も PATH 上に存在している必要がある。
      const resolved = findExecutable(spec.binary);
      if (!resolved) continue;
      const npx = findExecutable('npx') ?? 'npx';
      found.push({
        label: spec.label,
        name: spec.name,
        command: npx,
        args: spec.acpArgs,
        version,
        // 【補足】条件付きスプレッド: envKey がある場合だけ env プロパティを追加する
        // （例: codex なら { env: { CODEX_PATH: '/usr/local/bin/codex' } }）。
        ...(spec.envKey ? { env: { [spec.envKey]: resolved } } : {}),
      });
    }
  }
  return found;
}
