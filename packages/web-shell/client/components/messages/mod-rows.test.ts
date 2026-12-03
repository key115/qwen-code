// 【補足】このファイルの役割: mod-rows.ts の単体テスト。
// - ModRowAsker: Mod（セッションに読み込まれた拡張）に「この行の props をどう書き換えるか」を
//   問い合わせるクラス。同時 1 件の直列化、表示されなくなった行のスキップ、回答のキャッシュ、
//   失敗・未回答時の再問い合わせ、フックが無いと分かった後の問い合わせ停止を検証する。
// - modReplyRows: メッセージ列から「アシスタントの返信ブロック」とそれが返信の先頭かどうかを求める関数。
// デーモンへの実際の問い合わせ（POST /session/:id/mod-row）はモック関数 ask に置き換えている。
import { describe, expect, it, vi } from 'vitest';
import type { DaemonModRow, DaemonModRowAnswer } from '@qwen-code/sdk/daemon';
import type { Message } from '../../adapters/types';
import { ModRowAsker, modReplyRows } from './mod-rows';

// 【補足】アシスタント返信の行（DaemonModRow）を作るヘルパー。行は { component, props } の組。
const row = (text: string): DaemonModRow => ({
  component: 'AssistantMessage',
  props: { text, isFirstOfReply: true },
});

// 【補足】問い合わせ関数 ask のモックを作る。呼ばれるたびに未解決の Promise を返し、その resolve / reject を
// pending 配列に積む。テストは pending[i].answer(...) / fail() で、好きなタイミング・順序で回答や失敗を返せる
// （非同期処理の進行をテスト側から手動で制御するための仕組み）。
function asked() {
  const pending: Array<{
    row: DaemonModRow;
    answer: (answer: DaemonModRowAnswer) => void;
    fail: () => void;
  }> = [];
  const ask = vi.fn(
    (asked: DaemonModRow) =>
      new Promise<DaemonModRowAnswer>((resolve, reject) =>
        pending.push({
          row: asked,
          answer: resolve,
          fail: () => reject(new Error('daemon gone')),
        }),
      ),
  );
  return { ask, pending };
}

// 【補足】setTimeout(0) まで待つことで、then / finally に積まれた Promise の後続処理（マイクロタスク）を
// すべて実行させ、ModRowAsker の内部状態が落ち着いてから検証するためのヘルパー。
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('ModRowAsker', () => {
  // 【補足】3 行を登録しても問い合わせは同時に 1 件だけであること。順番待ちの間に表示されなくなった
  // （release された）行 'two' は問い合わせずに飛ばすこと。回答 'answered' はキャッシュされ、
  // props 付きなら書き換え後の props、props 無しなら null（元の props で描画）が answer() で返ること。
  it('asks one row at a time and skips a row released before its turn', async () => {
    const { ask, pending } = asked();
    const asker = new ModRowAsker(ask);
    const heard = vi.fn();
    asker.watch(row('one'), heard);
    const release = asker.watch(row('two'), () => {});
    asker.watch(row('three'), () => {});
    expect(ask).toHaveBeenCalledOnce();
    release();
    pending[0]!.answer({
      status: 'answered',
      props: { text: '一', isFirstOfReply: true },
    });
    await settle();
    expect(heard).toHaveBeenCalledOnce();
    expect(asker.answer(row('one'))).toEqual({
      text: '一',
      isFirstOfReply: true,
    });
    expect(ask.mock.calls.map(([asked]) => asked.props['text'])).toEqual([
      'one',
      'three',
    ]);
    pending[1]!.answer({ status: 'answered' });
    await settle();
    // Answered and left as it is: drawn from the cache, never asked again.
    // 回答済みで「そのまま描画」とされた行: キャッシュから描画され、二度と問い合わせない。
    expect(asker.answer(row('three'))).toBeNull();
    asker.watch(row('three'), () => {});
    expect(ask).toHaveBeenCalledTimes(2);
  });

  // 【補足】問い合わせが失敗（reject）した場合や、時間内に回答が無かった（unanswered）場合は結果を保持せず
  // （answer() は undefined のまま）、次に表示されたときに再び問い合わせること。
  it('asks again for a row that failed or went unanswered', async () => {
    const { ask, pending } = asked();
    const asker = new ModRowAsker(ask);
    asker.watch(row('one'), () => {});
    pending[0]!.fail();
    await settle();
    expect(asker.answer(row('one'))).toBeUndefined();
    asker.watch(row('one'), () => {});
    pending[1]!.answer({ status: 'unanswered' });
    await settle();
    expect(asker.answer(row('one'))).toBeUndefined();
    asker.watch(row('one'), () => {});
    expect(ask).toHaveBeenCalledTimes(3);
  });

  // 【補足】セッションから「この種類の行にはフックが無い」（unhooked）と返されたら、待ち行列の同じ
  // コンポーネントの行（'two'）も取り消し、以後の行（'three'）も問い合わせないこと。無駄な通信を避けるため。
  it('asks no more once the session says no hook hears the site', async () => {
    const { ask, pending } = asked();
    const asker = new ModRowAsker(ask);
    asker.watch(row('one'), () => {});
    asker.watch(row('two'), () => {});
    pending[0]!.answer({ status: 'unhooked' });
    await settle();
    asker.watch(row('three'), () => {});
    expect(ask).toHaveBeenCalledOnce();
  });

  // 【補足】unhooked はコンポーネント単位で記録されること。思考（Thinking）の行がフック無しと分かっても、
  // 返信（AssistantMessage）の行は引き続き問い合わせ、回答を得られること。
  it('keeps asking for reply rows once thinking rows are unhooked', async () => {
    const { ask, pending } = asked();
    const asker = new ModRowAsker(ask);
    const thought = (text: string): DaemonModRow => ({
      component: 'Thinking',
      props: { text },
    });
    asker.watch(thought('plan'), () => {});
    asker.watch(row('one'), () => {});
    pending[0]!.answer({ status: 'unhooked' });
    await settle();
    asker.watch(thought('another plan'), () => {});
    expect(ask.mock.calls.map(([asked]) => asked.component)).toEqual([
      'Thinking',
      'AssistantMessage',
    ]);
    pending[1]!.answer({
      status: 'answered',
      props: { text: '一', isFirstOfReply: true },
    });
    await settle();
    expect(asker.answer(row('one'))).toEqual({
      text: '一',
      isFirstOfReply: true,
    });
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

// 【補足】modReplyRows の検証。返信とみなされるのはメインエージェントの通常のアシスタント発言
// （およびバックグラウンド通知への応答）だけで、スラッシュコマンド結果・エージェント間メッセージ・
// ローカルコマンド結果は除外される。値 true は「返信の先頭」、false は「直前の返信の続き」。
// 思考（thinking）や Mod のログ（mod_log）は読み飛ばすので、'first' と 'continuation' の間に挟まっても
// 続き（false）のままになる。一方ツール呼び出しやシステム通知は返信を区切るので、その後は先頭（true）になる。
it('classifies main replies and preserves continuation across thoughts and Mod logs', () => {
  const reply = (id: string) => ({
    id,
    role: 'assistant' as const,
    content: id,
  });
  const messages: Message[] = [
    { id: 'user', role: 'user', content: 'prompt' },
    reply('first'),
    {
      id: 'log',
      role: 'system',
      variant: 'info',
      source: 'mod_log',
      content: 'log',
    },
    { id: 'thought', role: 'thinking', content: 'thought' },
    reply('continuation'),
    { id: 'tool', role: 'tool_group', tools: [] },
    reply('afterTool'),
    { ...reply('command'), source: 'slash_command' },
    { ...reply('agent'), agentMessage: { kind: 'agent_message' } },
    { ...reply('local'), localCommandId: 'local-command' },
    reply('afterNonReplies'),
    {
      id: 'background-start',
      role: 'system',
      variant: 'info',
      source: 'background_notification_turn_started',
      content: 'Processing background results',
    },
    {
      ...reply('background-answer'),
      source: 'background_notification_response',
    },
  ];
  expect([...modReplyRows(messages)]).toEqual([
    ['first', true],
    ['continuation', false],
    ['afterTool', true],
    ['afterNonReplies', true],
    ['background-answer', true],
  ]);
});
