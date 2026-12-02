// 【補足】このファイルの役割: Managed エージェントの Session 要約に含まれる機能フラグ（capabilities）を、
// 共通チャット UI（chat-core）が使う「表示領域（ChatRegion）ごとの ON/OFF」（ChatCapabilities）に変換する。
// - 呼び出し元: use-managed-chat-controller.ts（managedCapabilitiesFromSummary でチャット画面の表示機能を決める）。
// - daemon 側には同等の対応表 ../../daemon/chat-capabilities.ts（DAEMON_CHAT_CAPABILITY_MAP）がある。
// - 例: サーバーが terminal: true を返せば 'terminal' 領域（端末ボタン）が表示される。
import type { ManagedAgentSessionSummary } from './managed-agent-provider.js';
import type { ChatCapabilities } from '../../chat-core/contract.js';
import {
  regionsToCapabilities,
  type ChatRegion,
} from '../../chat-core/capabilities.js';

// 【補足】`keyof T['capabilities']` は capabilities オブジェクトのプロパティ名のユニオン型
// （例: 'canSend' | 'canCancel' | ...）。Java でいえば enum の値集合を型から自動生成するイメージ。
export type ManagedCapabilityKey =
  keyof ManagedAgentSessionSummary['capabilities'];

// Exhaustive over the managed capability record; the key-set fixture test
// pins the same fact at runtime.
//
// 日本語
// Managed の capability レコードの全キーを網羅している（Record<キー, 値> 型なので、キーが欠けると
// コンパイルエラーになる）。キー集合のフィクスチャテスト（chat-capabilities.test.ts）が同じ事実を実行時にも固定している。
// 【補足】値が [] のキーは、チャット UI の表示領域には影響しない（送信可否など別経路で使われる）機能。
export const MANAGED_CHAT_CAPABILITY_MAP: Record<
  ManagedCapabilityKey,
  readonly ChatRegion[]
> = {
  canSend: [],
  canCancel: [],
  canRename: ['sessionOps'],
  sessionClose: ['sessionOps'],
  sessionArchive: ['sessionOps'],
  sessionUnarchive: ['sessionOps'],
  sessionDelete: ['sessionOps'],
  actions: [],
  childAgents: ['tasks'],
  tasks: ['tasks'],
  diagnostics: ['diagnostics'],
  artifacts: ['artifacts'],
  workspaceTurns: [],
  modelChange: ['modelSelection'],
  contextCompression: ['contextUsage'],
  approvalModeChange: ['approvalSelection'],
  inputAttachments: [],
  btw: [],
  recap: [],
  terminal: ['terminal'],
  clientFiles: [],
};

// The managed `terminal` capability is tri-state (boolean | null): null and
// undefined mean unknown, which hides the region rather than guessing.
// Managed の `terminal` capability は 3 値（boolean | null）である。null と undefined は「不明」を意味し、
// 推測で表示せずにその領域を隠す。よって厳密に true のときだけ ON とみなす。
export function isManagedCapabilityOn(
  value: boolean | null | undefined,
): boolean {
  return value === true;
}

const MANAGED_CAPABILITY_KEYS = Object.keys(
  MANAGED_CHAT_CAPABILITY_MAP,
) as readonly ManagedCapabilityKey[];

// 【補足】Session 要約の capabilities から ChatCapabilities を組み立てる。
// ON の capability ごとに対応する領域を Set に集め（重複は自動で 1 つに）、regionsToCapabilities で
// 全領域の boolean レコードに変換する。capabilities が無い（要約未取得）なら全領域 OFF。
// Partial<T> は T の全プロパティを省略可能にした型。
export function managedCapabilitiesFromSummary(
  capabilities: Partial<ManagedAgentSessionSummary['capabilities']> | undefined,
): ChatCapabilities {
  if (!capabilities) return regionsToCapabilities([]);
  const regions = new Set<ChatRegion>();
  for (const key of MANAGED_CAPABILITY_KEYS) {
    if (isManagedCapabilityOn(capabilities[key])) {
      for (const region of MANAGED_CHAT_CAPABILITY_MAP[key]) {
        regions.add(region);
      }
    }
  }
  return regionsToCapabilities(regions);
}
