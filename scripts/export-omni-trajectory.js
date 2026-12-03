#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Export one session's omni trajectory as training-consumable JSONL
 * (S6, issue #8190). Thin wrapper over the core exporter — kept as a
 * script instead of a CLI subcommand deliberately: the experiment branch
 * does not grow command surface for a downstream-tooling concern.
 *
 * Usage:
 *   node scripts/export-omni-trajectory.js \
 *     --transcript <path/to/session.jsonl> \
 *     --omni-root <project>/.qwen/omni \
 *     --out <path/to/trajectory.jsonl>
 *
 * The transcript is a chat-record JSONL (found under
 * `~/.qwen/tmp/<project_id>/chats/`); --omni-root holds memory.json.
 *
 * 日本語
 * 1 セッション分の omni 軌跡（trajectory）を、学習（training）で使える JSONL として書き出す
 * （S6、issue #8190）。中身は core 側のエクスポーターを呼ぶだけの薄いラッパー。CLI の
 * サブコマンドにせずスクリプトにしているのは意図的で、実験用ブランチでは下流ツール向けの
 * 用途のためにコマンド体系（command surface）を増やさない方針のため。
 *
 * 使い方: 上記 Usage のとおり。
 *
 * transcript はチャット記録の JSONL（`~/.qwen/tmp/<project_id>/chats/` 配下にある）。
 * --omni-root は memory.json を含むディレクトリ。
 *
 * 【補足】このファイルの役割: 開発者が手動で実行するユーティリティ。実処理は
 * `@qwen-code/qwen-code-core/omni` の writeOmniTrajectoryJsonl() が担い、このスクリプトは
 * コマンドライン引数を絶対パスに変換して渡し、書き出したレコード数を表示するだけ。
 * JSONL は「1 行に 1 つの JSON オブジェクト」を並べた形式。
 */

import path from 'node:path';
import { writeOmniTrajectoryJsonl } from '@qwen-code/qwen-code-core/omni';

// 【補足】`--flag 値` 形式の引数から値を取り出す簡易パーサー。フラグが無ければ undefined。
function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const transcriptPath = argValue('--transcript');
const omniRootDir = argValue('--omni-root');
const outPath = argValue('--out');

if (!transcriptPath || !omniRootDir || !outPath) {
  console.error(
    'usage: export-omni-trajectory.js --transcript <session.jsonl> ' +
      '--omni-root <.qwen/omni> --out <trajectory.jsonl>',
  );
  process.exit(2);
}

// 【補足】トップレベル await（ESM では関数の外でも await できる）。戻り値の records は
// 書き出したレコード数。
const { records } = await writeOmniTrajectoryJsonl({
  transcriptPath: path.resolve(transcriptPath),
  omniRootDir: path.resolve(omniRootDir),
  outPath: path.resolve(outPath),
});
console.log(`wrote ${records} record(s) to ${outPath}`);
