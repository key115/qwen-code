// 【補足】このファイルの役割: ./presentation-phase.ts のテスト。エージェントの進行状況イベント
// （ツール呼び出しなど）を「読み取り中」「実行中」などの表示フェーズに変換し、絵文字付きのラベル
// （英語 / 簡体字中国語）にする処理を確認する。
// 結果は ./DingtalkAdapter.ts や ./status-card-controller.ts が DingTalk のステータスカードや
// 「入力中」表示に使うため、対応表がずれると利用者に誤った進行状況が表示される。
// 中国語の期待値はテストデータそのもの（例: '读取中' = 読み取り中）なので訳さない。
import { describe, expect, it } from 'vitest';
import type { ChannelTaskLifecycleEvent } from '@qwen-code/channel-base';
import {
  lifecyclePresentationPhase,
  presentationPhaseLabel,
} from './presentation-phase.js';

// 【補足】ツール呼び出しの進行イベント（type: 'tool_call'）を作るヘルパー。kind（ツールの種類）と
// status（in_progress / completed / failed）だけを変えられる。
function toolEvent(
  kind: string,
  status = 'in_progress',
): ChannelTaskLifecycleEvent {
  return {
    channelName: 'dingtalk',
    chatId: 'chat-1',
    sessionId: 'session-1',
    identity: { id: 'channel:dingtalk', displayName: 'dingtalk' },
    memoryScope: {
      namespace: 'channel:dingtalk',
      mode: 'metadata-only',
    },
    type: 'tool_call',
    toolCall: {
      sessionId: 'session-1',
      toolCallId: `tool-${kind}`,
      kind,
      title: kind,
      status,
    },
  };
}

describe('lifecyclePresentationPhase', () => {
  // 【補足】ACP（Agent Client Protocol: エージェントとクライアント間の標準プロトコル）のツール種別 kind を、
  // 表示フェーズに対応付ける表。未知の種別（other）は汎用の 'working' になる。
  it.each([
    ['read', 'reading'],
    ['edit', 'editing'],
    ['delete', 'deleting'],
    ['move', 'moving'],
    ['search', 'searching'],
    ['execute', 'running'],
    ['think', 'thinking'],
    ['fetch', 'fetching'],
    ['switch_mode', 'switching'],
    ['other', 'working'],
  ] as const)('maps ACP kind %s to %s', (kind, phase) => {
    expect(lifecyclePresentationPhase(toolEvent(kind))).toBe(phase);
  });

  // 【補足】ツールの状態が終了系の場合は種別より優先する: 失敗（failed）なら 'failed'、
  // 完了（completed）なら次の思考に戻るので 'thinking' になる。
  it('prioritizes terminal statuses over ACP kinds', () => {
    expect(lifecyclePresentationPhase(toolEvent('fetch', 'failed'))).toBe(
      'failed',
    );
    expect(lifecyclePresentationPhase(toolEvent('delete', 'completed'))).toBe(
      'thinking',
    );
  });

  // 【補足】後から追加されたフェーズ（fetching / deleting / moving / switching）のラベルを、
  // 'zh-CN' / 'en-US' / 'zh' / 'en' といった各種ロケール表記で確認する。
  it('localizes the new ACP phases', () => {
    expect(presentationPhaseLabel('fetching', 'zh-CN')).toBe('🌐 获取中');
    expect(presentationPhaseLabel('deleting', 'en-US')).toBe('🗑️ Deleting');
    expect(presentationPhaseLabel('moving', 'zh')).toBe('📦 移动中');
    expect(presentationPhaseLabel('switching', 'en')).toBe('🔄 Switching mode');
  });

  // 【補足】全フェーズの簡体字中国語ラベルの対応表。
  it.each([
    ['thinking', '🤔 思考中'],
    ['reading', '📖 读取中'],
    ['searching', '🔎 搜索中'],
    ['running', '🖥️ 执行中'],
    ['editing', '🛠️ 编辑中'],
    ['deleting', '🗑️ 删除中'],
    ['moving', '📦 移动中'],
    ['fetching', '🌐 获取中'],
    ['switching', '🔄 切换模式中'],
    ['working', '🛠️ 处理中'],
    ['failed', '⚠️ 工具失败'],
    ['replying', '✍️ 回复中'],
  ] as const)('localizes %s to %s', (phase, label) => {
    expect(presentationPhaseLabel(phase, 'zh')).toBe(label);
  });

  // 【補足】失敗ラベルは「失敗した」ことだけを示し、「再試行中」のような事実と異なる表現をしない。
  it('labels a failed tool call without claiming a retry', () => {
    expect(presentationPhaseLabel('failed', 'en')).toBe('⚠️ Tool failed');
    expect(presentationPhaseLabel('failed', 'zh')).toBe('⚠️ 工具失败');
  });

  // 【補足】繁体字（zh-TW / zh-HK）向けの訳は用意していないため、簡体字を表示せず英語にフォールバックする。
  // 'zh_cn' のようにアンダースコア区切りでも簡体字と判定する。
  it('falls back to English for Traditional Chinese locales', () => {
    expect(presentationPhaseLabel('reading', 'zh-TW')).toBe('📖 Reading');
    expect(presentationPhaseLabel('reading', 'zh-HK')).toBe('📖 Reading');
    expect(presentationPhaseLabel('reading', 'zh_cn')).toBe('📖 读取中');
  });

  // 【補足】ACP の kind ではなく、旧来のブリッジが渡していたツール名（run_shell_command 等）も
  // 引き続き対応するフェーズに変換できることを確認する（後方互換性）。
  it('keeps legacy Bridge kind matching', () => {
    expect(lifecyclePresentationPhase(toolEvent('run_shell_command'))).toBe(
      'running',
    );
    expect(lifecyclePresentationPhase(toolEvent('web_search'))).toBe(
      'searching',
    );
    expect(lifecyclePresentationPhase(toolEvent('write_file'))).toBe('editing');
    expect(lifecyclePresentationPhase(toolEvent('read_file'))).toBe('reading');
    expect(lifecyclePresentationPhase(toolEvent('custom_tool'))).toBe(
      'working',
    );
  });
});
