/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { BaseAttachment } from './base-attachment.js';
import { systemReminder } from '../message-helpers.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type {
  AttachmentMessage,
  Message,
} from '../../protocol/transcript/message.js';

// 【補足】このファイルの役割:
// - 実行環境（作業ディレクトリ、git リポジトリかどうか、OS、シェル、Node.js のバージョンなど）
//   をモデルに伝える EnvironmentAttachment を定義する。
// - 初回は全項目（full）を、以後は変化した項目（changes）だけを伝える差分方式。
//   ただし保存時は常に完全なスナップショットを持つので、次回の比較の基準にできる。
// - 生成元: generators/environment-generators.ts の getEnvironmentAttachments()
//   （get-attachments.ts から、人間のターンとツール後の継続の両方で呼ばれる）。
// - zod はスキーマ定義と実行時バリデーションのライブラリ。z.infer<typeof schema> で
//   スキーマから TypeScript の型を導出できる（型と検証ロジックの二重定義を避ける）。

// 【補足】環境スナップショットのスキーマ（全項目必須）。
const snapshotSchema = z.object({
  workingDirectory: z.string(),
  isWorktree: z.boolean(),
  isGitRepo: z.boolean(),
  additionalWorkingDirectories: z.array(z.string()),
  platform: z.string(),
  shell: z.string(),
  osVersion: z.string(),
  architecture: z.string(),
  nodeVersion: z.string(),
});

// 【補足】変化 1 件のスキーマ。field の値で形が変わる判別共用体（discriminated union）。
// 例: { field: 'workingDirectory', from: '/old' }、
//     { field: 'additionalWorkingDirectories', added: [...], removed: [...] }
const changeSchema = z.discriminatedUnion('field', [
  z.object({ field: z.literal('workingDirectory'), from: z.string() }),
  z.object({ field: z.literal('isWorktree') }),
  z.object({ field: z.literal('isGitRepo') }),
  z.object({
    field: z.literal('additionalWorkingDirectories'),
    added: z.array(z.string()),
    removed: z.array(z.string()),
  }),
]);

export const environmentAttachmentSchema = z.object({
  type: z.literal('environment'),
  snapshot: snapshotSchema,
  changes: z.array(changeSchema).min(1).optional(),
});

export type EnvironmentSnapshot = z.infer<typeof snapshotSchema>;
export type EnvironmentChange = z.infer<typeof changeSchema>;

const WORKTREE_NOTICE =
  'This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT `cd` to the original repository root.';

// 【補足】`A & B` は交差型（intersection type）。AttachmentMessage のうち attachment が
// EnvironmentAttachment であるものを表す。isEnvironmentMessage() は型ガードで、
// 会話履歴から前回の環境メッセージを探すとき（environment-generators.ts）に使う。
export type EnvironmentMessage = AttachmentMessage & {
  attachment: EnvironmentAttachment;
};

export function isEnvironmentMessage(
  message: Message,
): message is EnvironmentMessage {
  return (
    message.type === 'attachment' && message.attachment.type === 'environment'
  );
}

// 【補足】全項目を箇条書き用の行配列にする（初回の告知用）。
function renderFull(snapshot: EnvironmentSnapshot): string[] {
  return [
    `Primary working directory: ${snapshot.workingDirectory}`,
    ...(snapshot.isWorktree ? [WORKTREE_NOTICE] : []),
    `Is a git repository: ${snapshot.isGitRepo}`,
    ...(snapshot.additionalWorkingDirectories.length > 0
      ? [
          `Additional working directories: ${snapshot.additionalWorkingDirectories.join(', ')}`,
        ]
      : []),
    `Platform: ${snapshot.platform}`,
    `Shell: ${snapshot.shell}`,
    `OS Version: ${snapshot.osVersion}`,
    `Architecture: ${snapshot.architecture}`,
    `Node.js version: ${snapshot.nodeVersion}`,
  ];
}

// 【補足】変化 1 件を行配列にする。新しい値は snapshot から取り、旧値は change 側に持つ
// （isGitRepo のような boolean は旧値を「新しい値の否定」として表示する）。
function renderChange(
  snapshot: EnvironmentSnapshot,
  change: EnvironmentChange,
): string[] {
  switch (change.field) {
    case 'workingDirectory':
      return [
        `Primary working directory: ${snapshot.workingDirectory} (was ${change.from})`,
      ];
    case 'isWorktree':
      return [
        snapshot.isWorktree
          ? WORKTREE_NOTICE
          : 'The primary working directory is no longer a git worktree.',
      ];
    case 'isGitRepo':
      return [
        `Is a git repository: ${snapshot.isGitRepo} (was ${!snapshot.isGitRepo})`,
      ];
    case 'additionalWorkingDirectories':
      return [
        ...(change.added.length > 0
          ? [`Additional working directories added: ${change.added.join(', ')}`]
          : []),
        ...(change.removed.length > 0
          ? [
              `Additional working directories removed: ${change.removed.join(', ')}`,
            ]
          : []),
      ];
    default:
      return [];
  }
}

/** A full snapshot is persisted even when only its changes are shown. （モデルに変化分だけを見せる場合でも、保存されるのは完全なスナップショット） */
export class EnvironmentAttachment extends BaseAttachment {
  readonly type = 'environment' as const;
  declare snapshot: EnvironmentSnapshot;
  declare changes?: EnvironmentChange[];

  constructor(data: AttachmentData<EnvironmentAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // Historical or malformed payloads must neither break request projection
    // nor establish an announcement baseline that the model never received.
    //
    // 日本語
    // 古い形式や壊れたデータが、リクエストへの変換を壊したり、モデルが実際には受け取って
    // いない告知を基準として確立したりしてはならない。
    // 【補足】そのため safeParse（例外を投げない検証）に通し、失敗したら何も送らない。
    const parsed = environmentAttachmentSchema.safeParse(this);
    if (!parsed.success) return [];
    const { snapshot, changes } = parsed.data;
    const lines = changes
      ? changes.flatMap((change) => renderChange(snapshot, change))
      : renderFull(snapshot);
    if (lines.length === 0) return [];
    return [
      systemReminder(
        [
          changes ? '# Environment update' : '# Environment',
          ...lines.map((line) => `- ${line}`),
        ].join('\n'),
      ),
    ];
  }
}
