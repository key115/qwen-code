import type { ChatCapabilities } from './contract.js';

// 【補足】このファイルの役割:
// チャット画面のどの「領域（region）」を表示できるかを表す ChatCapabilities を、
// 有効な領域名の一覧から組み立てるヘルパー。daemon 版（daemon/chat-capabilities.ts）と
// managed 版（components/managed/chat-capabilities.ts）のコントローラーが使う。

// 【補足】`keyof ChatCapabilities` は ChatCapabilities のプロパティ名のユニオン型
// （'contextUsage' | 'usageStats' | ...）。Java の enum に近い使い方をしている。
export type ChatRegion = keyof ChatCapabilities;

// 【補足】まず全領域を false にし、渡された領域だけ true にする。
// `Record<ChatRegion, boolean>` で型を付けているため、ChatCapabilities に領域を追加したのに
// ここの初期値を書き忘れるとコンパイルエラーになる（漏れ防止）。

export function regionsToCapabilities(
  regions: Iterable<ChatRegion>,
): ChatCapabilities {
  const capabilities: Record<ChatRegion, boolean> = {
    contextUsage: false,
    usageStats: false,
    modelSelection: false,
    approvalSelection: false,
    sessionOps: false,
    conversationSearch: false,
    goalDisplay: false,
    terminal: false,
    tasks: false,
    diagnostics: false,
    artifacts: false,
  };
  for (const region of regions) {
    capabilities[region] = true;
  }
  return capabilities;
}
