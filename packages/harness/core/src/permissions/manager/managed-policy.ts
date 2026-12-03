/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 企業/組織の管理ポリシー（policySettings、管理者が配布する設定ファイル）を読み、
// 権限ルール（deny/ask/allow）と「使用禁止モード」に変換する。
// permission-manager.ts で new SettingsManagedPolicy(settings) として生成され、セッションの判定で
// ユーザー設定より優先される管理ルールとして使われる。
// ポリシー文書の形の例:
//   { rules: [ { subject: { kind: 'tool', toolName: 'Bash', content: 'rm *' }, behavior: 'deny' },
//              { subject: { kind: 'mode', mode: 'yolo' }, behavior: 'deny', message: '禁止' } ] }
import type { SettingsService } from '@qwen-code/resource';
import { CoreEvent, coreEvents } from '../../utils/events.js';
import { PERMISSION_MODES } from './decision/index.js';
import type { PermissionMode, PermissionRules } from './decision/index.js';
import type { ManagedPolicy } from './types.js';

// 【補足】ポリシー文書中の 1 ルール。外部ファイル由来で信用できないので、すべて省略可能・型も緩く定義し、
// compileManagedDocument で 1 つずつ検証する。
interface ManagedRule {
  readonly subject?: {
    readonly kind?: string;
    readonly toolName?: string;
    readonly content?: string;
    readonly mode?: string;
  };
  readonly behavior?: string;
  readonly message?: string;
}

interface ManagedDocument {
  readonly rules?: readonly ManagedRule[];
}

// 【補足】解析済みのポリシー: 権限ルール（出所はすべて policySettings）と、モード → 禁止理由メッセージの Map。
interface CompiledPolicy {
  readonly rules: PermissionRules;
  readonly modeRestrictions: ReadonlyMap<PermissionMode, { message?: string }>;
}

function emptyRules(): PermissionRules {
  return { allow: {}, deny: {}, ask: {} };
}

const EMPTY_POLICY: CompiledPolicy = {
  rules: emptyRules(),
  modeRestrictions: new Map(),
};

// 【補足】ポリシー文書を CompiledPolicy に変換する。
// - kind='tool' のルール: 'ツール名' または 'ツール名(内容)' の文字列にして、該当 behavior の policySettings に追加
// - kind='mode' かつ behavior='deny' で既知のモード名: 使用禁止モードとして登録
// - それ以外（不明な behavior、subject なし等）は黙って無視する
function compileManagedDocument(document: ManagedDocument): CompiledPolicy {
  const rules = emptyRules();
  const modeRestrictions = new Map<PermissionMode, { message?: string }>();
  const modes = new Set<string>(PERMISSION_MODES);

  for (const rule of document.rules ?? []) {
    const behavior = rule.behavior;
    if (behavior !== 'allow' && behavior !== 'deny' && behavior !== 'ask') {
      continue;
    }
    const subject = rule.subject;
    if (!subject) continue;

    if (subject.kind === 'tool' && typeof subject.toolName === 'string') {
      const text =
        typeof subject.content === 'string'
          ? `${subject.toolName}(${subject.content})`
          : subject.toolName;
      const bucket = rules[behavior];
      bucket.policySettings = [...(bucket.policySettings ?? []), text];
      continue;
    }

    if (
      subject.kind === 'mode' &&
      behavior === 'deny' &&
      typeof subject.mode === 'string' &&
      modes.has(subject.mode)
    ) {
      modeRestrictions.set(subject.mode as PermissionMode, {
        message: rule.message,
      });
    }
  }

  return { rules, modeRestrictions };
}

/**
 * 开源版的托管策略：读取设置服务投影的企业策略文件。
 *
 * 投影每次访问都重新读文件，所以管理员改动在下一次判定即生效，不需要
 * 监听事件；解析失败保留 last-known，不因单次坏文件放宽限制。策略文件
 * 被移除/清空意味着策略撤回，不能继续沿用 last-known。
 *
 * 日本語
 * オープンソース版の管理ポリシー: 設定サービスが投影（projection）した企業ポリシーファイルを読む。
 *
 * 投影はアクセスのたびにファイルを読み直すので、管理者の変更は次の判定ですぐ有効になり、イベントを監視する
 * 必要はない。解析に失敗したら最後に正しく読めたもの（last-known）を保持し、1 回の壊れたファイルで制限を
 * 緩めない。ポリシーファイルが削除/空にされた場合はポリシーの撤回を意味するので、last-known を使い続けてはならない。
 */
export class SettingsManagedPolicy implements ManagedPolicy {
  private lastPolicy: CompiledPolicy = EMPTY_POLICY;

  constructor(private readonly settings?: SettingsService) {}

  getRules(): PermissionRules {
    return this.current().rules;
  }

  getModeRestriction(
    mode: PermissionMode,
  ): { readonly message?: string } | undefined {
    return this.current().modeRestrictions.get(mode);
  }

  /** 设置被重写时通知订阅方；读取路径仍直接取最新投影。 （設定が書き換えられたら購読者に通知する。読み取り側は引き続き最新の投影を直接取る） */
  subscribe(listener: () => void): () => void {
    coreEvents.on(CoreEvent.SettingsChanged, listener);
    return () => coreEvents.off(CoreEvent.SettingsChanged, listener);
  }

  dispose(): void {}

  // 【補足】現在のポリシーを返す。設定サービスなし → 空。ファイルなし → 空（撤回）。
  // 解析成功 → 更新して返す。解析失敗 → 前回の値（last-known）を返す。
  private current(): CompiledPolicy {
    if (!this.settings) return EMPTY_POLICY;
    const projected = this.settings.getPolicySettings();
    if (!projected) {
      this.lastPolicy = EMPTY_POLICY;
      return this.lastPolicy;
    }
    try {
      this.lastPolicy = compileManagedDocument(
        projected.value as ManagedDocument,
      );
    } catch {
      return this.lastPolicy;
    }
    return this.lastPolicy;
  }
}
