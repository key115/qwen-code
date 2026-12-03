// 【補足】このファイルの役割: skill-details-redaction.ts の単体テスト。クライアント（SDK・Web UI）へ送る
// available_commands_update イベントから `_meta.availableSkillDetails`（スキル本文などの詳細）を
// 取り除く処理を検証する。対象関数は routes/sse-events.ts（SSE 送信時）や routes/session.ts
// （セッションのロード応答に埋め込むリプレイ配列）から呼ばれる。
// 検証の観点: ラップ形式/フラット形式の両方で詳細だけが消えること、空になった _meta は丸ごと消えること、
// 対象外のイベントは同一参照のまま返ること（無駄なコピーをしない）、元のイベントを変更しないこと。

import { describe, expect, it } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  omitSkillDetailsForSdkSurface,
  omitSkillDetailsFromReplayArrays,
} from './skill-details-redaction.js';

// 【補足】テスト用のイベント形状の型。WrappedEvent は SSE で流れる形（data.update の中に更新がある）、
// FlatEvent は永続化トランスクリプト由来の形（data 直下に更新がある）。
// `interface X extends BridgeEvent` で data の型だけを具体化している（Java のインターフェース継承と同様）。
interface CommandsData {
  sessionUpdate: string;
  availableCommands: Array<{ name: string; description: string }>;
  _meta?: Record<string, unknown>;
}
interface WrappedEvent extends BridgeEvent {
  data: { sessionId: string; update: CommandsData };
}
interface FlatEvent extends BridgeEvent {
  data: CommandsData;
}

// 【補足】スキル詳細を含むラップ形式のイベントを毎回新しく作る（テスト間で状態を共有しないため関数にしている）。
// other: 'kept' は、詳細以外の _meta キーが残ることの確認用。
function wrappedCommandsEvent(): WrappedEvent {
  return {
    id: 1,
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'help', description: 'Help' }],
        _meta: {
          availableSkills: ['bugfix'],
          availableSkillDetails: [{ name: 'bugfix', body: 'skill body' }],
          other: 'kept',
        },
      },
    },
  };
}

// 【補足】同じ内容のフラット形式イベントを作る。
function flatCommandsEvent(): FlatEvent {
  return {
    id: 2,
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'help', description: 'Help' }],
      _meta: {
        availableSkills: ['bugfix'],
        availableSkillDetails: [{ name: 'bugfix', body: 'skill body' }],
      },
    },
  };
}

// 【補足】単一イベントに対する秘匿処理のテスト。
describe('omitSkillDetailsForSdkSurface', () => {
  // 【補足】ラップ形式で availableSkillDetails だけが除かれ、他のフィールドは残ること。
  it('strips availableSkillDetails from wrapped frames, keeping the rest', () => {
    const shaped = omitSkillDetailsForSdkSurface(wrappedCommandsEvent());
    expect(shaped).toEqual({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'help', description: 'Help' }],
          _meta: { availableSkills: ['bugfix'], other: 'kept' },
        },
      },
    });
  });

  // 【補足】永続化トランスクリプト由来のフラット形式でも同様に除かれること。
  it('strips availableSkillDetails from flat persisted-transcript frames', () => {
    const shaped = omitSkillDetailsForSdkSurface(flatCommandsEvent());
    expect(shaped).toEqual({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'help', description: 'Help' }],
        _meta: { availableSkills: ['bugfix'] },
      },
    });
  });

  // 【補足】除去後に _meta が空オブジェクトになるなら、_meta プロパティ自体を削除すること。
  it('drops _meta entirely when stripping leaves it empty', () => {
    const event = wrappedCommandsEvent();
    event.data.update._meta = {
      availableSkillDetails: [{ name: 'bugfix', body: 'skill body' }],
    };
    const shaped = omitSkillDetailsForSdkSurface(event);
    expect(shaped.data.update).not.toHaveProperty('_meta');
  });

  // 【補足】available_commands_update 以外のイベントは処理せず、同じオブジェクト参照（toBe）を返すこと。
  it('passes through non-available_commands_update events unchanged', () => {
    const event: BridgeEvent = {
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hi' },
        },
      },
    };
    expect(omitSkillDetailsForSdkSurface(event)).toBe(event);
  });

  // 【補足】詳細を含まないコマンド更新も、コピーせず同一参照を返すこと。
  it('passes through commands frames without availableSkillDetails unchanged', () => {
    const event = wrappedCommandsEvent();
    event.data.update._meta = { availableSkills: ['bugfix'] };
    expect(omitSkillDetailsForSdkSurface(event)).toBe(event);
  });

  // 【補足】元のイベントは変更しない（イミュータブルに新しいオブジェクトを返す）こと。
  // イベントは他の購読者やリプレイ用バッファと共有されるため、破壊的変更は禁物。
  it('never mutates the source event', () => {
    const event = wrappedCommandsEvent();
    omitSkillDetailsForSdkSurface(event);
    expect(event.data.update._meta?.['availableSkillDetails']).toEqual([
      { name: 'bugfix', body: 'skill body' },
    ]);
  });
});

// 【補足】セッションのロード応答に埋め込まれるリプレイ配列（compactedReplay / liveJournal / lifecycleReplay）
// に対する秘匿処理のテスト。
describe('omitSkillDetailsFromReplayArrays', () => {
  // 【補足】compactedReplay（圧縮済みターン）と liveJournal（実行中のジャーナル）の両方が処理されること。
  it('redacts both arrays when both are present', () => {
    const shaped = omitSkillDetailsFromReplayArrays({
      sessionId: 'sess-1',
      compactedReplay: [wrappedCommandsEvent()],
      liveJournal: [flatCommandsEvent()],
    });
    expect(shaped.sessionId).toBe('sess-1');
    expect(shaped.compactedReplay[0].data.update._meta).not.toHaveProperty(
      'availableSkillDetails',
    );
    expect(shaped.liveJournal[0].data._meta).not.toHaveProperty(
      'availableSkillDetails',
    );
  });

  // 【補足】片方の配列だけが存在する場合も処理されること。
  it('redacts a single present array', () => {
    const shaped = omitSkillDetailsFromReplayArrays({
      sessionId: 'sess-1',
      liveJournal: [wrappedCommandsEvent()],
    });
    expect(shaped.liveJournal[0].data.update._meta).toEqual({
      availableSkills: ['bugfix'],
      other: 'kept',
    });
  });

  // 【補足】lifecycleReplay（ライフサイクルの補足イベント）も秘匿され、元の配列と要素は変更されないこと。
  it('redacts the lifecycle supplement without changing its source', () => {
    const event = wrappedCommandsEvent();
    const session = { sessionId: 'sess-1', lifecycleReplay: [event] };
    const shaped = omitSkillDetailsFromReplayArrays(session);
    expect(shaped.lifecycleReplay[0].data.update._meta).toEqual({
      availableSkills: ['bugfix'],
      other: 'kept',
    });
    expect(event.data.update._meta).toHaveProperty('availableSkillDetails');
    expect(session.lifecycleReplay[0]).toBe(event);
  });

  // 【補足】リプレイ配列が 1 つも無い（undefined を含む）場合は入力をそのまま（同一参照で）返すこと。
  it('returns its input unchanged when no replay arrays are present', () => {
    const session = {
      sessionId: 'sess-1',
      displayName: 'Branch',
      compactedReplay: undefined,
    };
    expect(omitSkillDetailsFromReplayArrays(session)).toBe(session);
  });
});
