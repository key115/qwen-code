import { describe, expect, it } from 'vitest';
import { SERVE_CAPABILITY_REGISTRY } from '@qwen-code/sdk/daemon';
import { DAEMON_CHAT_CAPABILITY_MAP } from './chat-capabilities.js';

// 【補足】このファイルの役割: daemon の機能タグ（ServeFeature）→ チャット UI 領域（ChatRegion）の
// 対応表 ./chat-capabilities.ts の DAEMON_CHAT_CAPABILITY_MAP を検証する。
// 1. 対応表のキーが SDK の正規レジストリ SERVE_CAPABILITY_REGISTRY と過不足なく一致すること
// 2. 空でない割り当てがすべて下の NON_EMPTY_DECISIONS と一致すること（意図しない変更を検出）
// 3. 通信系・daemon 専用のタグがチャット UI 領域に割り当てられていないこと

// Every non-empty decision, pinned literally: any assignment moving to []
// or to another region, and any empty tag gaining a region, flips this red.
// 空でない判断をすべて文字どおりに固定したもの: どの割り当てが [] になっても、別の領域へ
// 移っても、空だったタグが領域を得ても、このテストは失敗（red）になる。
const NON_EMPTY_DECISIONS = {
  session_side_task: ['tasks'],
  session_artifacts: ['artifacts'],
  session_artifacts_persistence: ['artifacts'],
  session_artifact_library: ['artifacts'],
  workspace_artifact_library: ['artifacts'],
  workspace_artifact_library_stream: ['artifacts'],
  session_set_model: ['modelSelection'],
  session_context_usage: ['contextUsage'],
  session_tasks: ['tasks'],
  session_agents: ['tasks'],
  session_agent_trace: ['diagnostics'],
  session_stats: ['usageStats'],
  session_resources: ['diagnostics'],
  session_close: ['sessionOps'],
  session_archive: ['sessionOps'],
  session_metadata: ['sessionOps'],
  session_organization: ['sessionOps'],
  session_export: ['sessionOps'],
  session_approval_mode_control: ['approvalSelection'],
  workspace_session_export: ['sessionOps'],
  workspace_archived_session_export: ['sessionOps'],
  workspace_session_metadata: ['sessionOps'],
  web_terminal: ['terminal'],
};

describe('daemon chat capability map', () => {
  // 【補足】型（Record<ServeFeature, ...>）でもキー網羅は保証されるが、実行時にもレジストリと
  // 突き合わせて二重に確認する。sort() で順序の違いを無視して集合として比較している。
  it('covers exactly the canonical registry tags', () => {
    expect(Object.keys(DAEMON_CHAT_CAPABILITY_MAP).sort()).toEqual(
      Object.keys(SERVE_CAPABILITY_REGISTRY).sort(),
    );
  });

  // 【補足】Object.entries → filter → Object.fromEntries で「領域が 1 つ以上あるタグ」だけの
  // オブジェクトを作り、期待値と丸ごと比較する（Java の stream().filter().collect(toMap()) に相当）。
  // `([, regions])` は分割代入で 1 番目の要素（キー）を読み飛ばす書き方。
  it('pins every non-empty region assignment', () => {
    const nonEmpty = Object.fromEntries(
      Object.entries(DAEMON_CHAT_CAPABILITY_MAP).filter(
        ([, regions]) => regions.length > 0,
      ),
    );
    expect(nonEmpty).toEqual(NON_EMPTY_DECISIONS);
  });

  // 【補足】health / require_auth などは通信や認証の都合で daemon だけが使うタグであり、
  // 共有チャット UI の領域を有効化してはいけない。代表的なものを個別に確認する。
  it('keeps transport and daemon-only tags out of the shared regions', () => {
    expect(DAEMON_CHAT_CAPABILITY_MAP.health).toEqual([]);
    expect(DAEMON_CHAT_CAPABILITY_MAP.require_auth).toEqual([]);
    expect(DAEMON_CHAT_CAPABILITY_MAP.realtime_voice).toEqual([]);
    expect(DAEMON_CHAT_CAPABILITY_MAP.workspace_local_terminal).toEqual([]);
    expect(DAEMON_CHAT_CAPABILITY_MAP.session_worktree_branch_v1).toEqual([]);
    expect(DAEMON_CHAT_CAPABILITY_MAP.session_worktree_handoff_v1).toEqual([]);
  });
});
