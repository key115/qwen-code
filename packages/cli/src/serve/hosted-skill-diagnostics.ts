/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションで skill ツールが呼ばれたとき、実行診断情報
// （ManagedInvocationObservation の skill フィールド）を組み立てる。
// どの Skill / 拡張コマンドが、誰の起点（user / model）で、どの版（pin）で使われたかを記録する。
// 呼び出し元: packages/cli/src/serve/hosted-workspace-tool-turn.ts（診断ファクト作成時、
// request.skill がある場合に fact.skill へ設定）、hosted-runtime-recovery.ts（復旧時の診断ファクト）。
// 関連: ./hosted-skill-catalog.ts（HostedSkillCatalog）。
import { createHash } from 'node:crypto';
import type { ManagedInvocationObservation } from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import type { HostedSkillCatalog } from './hosted-skill-catalog.js';

// 【補足】引数:
// - catalog: セッションに公開されている Skill / 拡張コマンドの一覧
// - args: skill ツール呼び出しの引数（args['skill'] に名前が入る）
// - origin: 呼び出し起点。ユーザーの /コマンド なら 'user'、モデルの Tool Calling なら 'model'、
//   判別できなければ 'unknown'
// - revision: 拡張設定のリビジョン（任意）。pin のハッシュ材料に含める
// 戻り値: 該当リソースが見つかれば診断オブジェクト、見つからなければ null。
// pin は [revision, リソース定義全体] の JSON を SHA-256 したもので、内容やリビジョンが
// 変われば値も変わるため「実際に読み込まれた版」を識別できる。
// 拡張コマンド（catalog.command）を Skill より優先して照合する。
// delivery は現時点では常に 'unknown'（配信経路はここでは判定しない）。
export function hostedSkillDiagnostic(
  catalog: HostedSkillCatalog,
  args: Record<string, unknown>,
  origin: 'user' | 'model' | 'unknown',
  revision?: number,
): ManagedInvocationObservation['skill'] {
  const name = String(args['skill']);
  const command = catalog.command(args);
  const resource =
    command ?? catalog.entries().find((skill) => skill.name === name);
  return resource
    ? {
        resourceKind: command ? 'extension_command' : 'skill',
        name,
        pin: createHash('sha256')
          .update(JSON.stringify([revision ?? null, resource]))
          .digest('hex'),
        origin,
        delivery: 'unknown',
      }
    : null;
}
