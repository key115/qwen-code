// 【補足】このファイルの役割: ./channel-memory-intent.ts の parseChannelMemoryIntent() の単体テスト。
// この関数は、チャット（DingTalk 等）で受け取った自然文が「チャネルメモリ（このチャット用のメモ）」の
// 操作要求かを LLM を使わず正規表現で判定し、{ kind: 'remember' | 'list' | 'inspect' | 'remove' | 'update' | ... }
// の意図に変換する。null は「メモリ操作ではない＝通常どおりエージェントへ渡す」を意味する。
// 呼び出し元は packages/channels/base/src/ChannelBase.ts の受信処理。
// 誤判定するとユーザーの普通の依頼がメモリ操作として横取りされるため、「受理すべき定型文」と
// 「受理してはいけない曖昧な文」の両方を中国語・英語で固定している。
import { describe, expect, it } from 'vitest';
import { parseChannelMemoryIntent } from './channel-memory-intent.js';

describe('parseChannelMemoryIntent', () => {
  // 【補足】中国語の「覚えて」系の接頭辞（记住：= 覚えて: / 帮我记一下 = メモしておいて / 以后记住 = 今後覚えておいて）を
  // 認識し、接頭辞と区切り記号を除いた本文を texts に入れることを検証。
  it('parses Chinese remember prefixes', () => {
    expect(parseChannelMemoryIntent('记住：默认使用 staging 环境')).toEqual({
      kind: 'remember',
      texts: ['默认使用 staging 环境'],
    });
    expect(
      parseChannelMemoryIntent('帮我记一下，发布前跑 npm run build'),
    ).toEqual({
      kind: 'remember',
      texts: ['发布前跑 npm run build'],
    });
    expect(parseChannelMemoryIntent('以后记住要先看 CI')).toEqual({
      kind: 'remember',
      texts: ['要先看 CI'],
    });
  });

  // 【補足】英語の `remember:` 接頭辞を認識することを検証（コロン必須。下の「曖昧な文」テストと対になる）。
  it('parses English remember prefixes', () => {
    expect(parseChannelMemoryIntent('remember: use staging')).toEqual({
      kind: 'remember',
      texts: ['use staging'],
    });
  });

  // 【補足】接頭辞だけで本文が空（空白のみ）の場合は意図として扱わない（null）ことを検証。
  it('does not parse empty remember text', () => {
    expect(parseChannelMemoryIntent('记住：   ')).toBeNull();
    expect(parseChannelMemoryIntent('remember:')).toBeNull();
  });

  // 【補足】一覧表示の要求（你现在记住了什么？= 今何を覚えている？ / 查看记忆 = メモリを見る）が 1 ページ目の list になることを検証。
  // 末尾にゼロ幅スペース（​、見えない文字）が付いていても除去されて一致する（コピペ由来の不可視文字対策）。
  it('parses list requests', () => {
    expect(parseChannelMemoryIntent('你现在记住了什么？')).toEqual({
      kind: 'list',
      page: 1,
    });
    expect(parseChannelMemoryIntent('查看记忆')).toEqual({
      kind: 'list',
      page: 1,
    });
    expect(parseChannelMemoryIntent('查看记忆\u200b')).toEqual({
      kind: 'list',
      page: 1,
    });
    expect(parseChannelMemoryIntent('what do you remember?')).toEqual({
      kind: 'list',
      page: 1,
    });
  });

  // 【補足】ページ指定の一覧、ID（m- + 12 桁の 16 進）指定の表示・削除（忘掉/删除/删掉 = 忘れて/削除して）・
  // 更新（把 … 改成 … = … を … に変えて / 更新 … 为 …）を、中国語・英語の両方で決定的に解析できることを検証。
  it('parses deterministic item intents', () => {
    expect(parseChannelMemoryIntent('查看第 2 页记忆')).toEqual({
      kind: 'list',
      page: 2,
    });
    expect(parseChannelMemoryIntent('show memory page 3')).toEqual({
      kind: 'list',
      page: 3,
    });
    expect(parseChannelMemoryIntent('查看记忆 m-a31f0d82c7e4')).toEqual({
      kind: 'inspect',
      id: 'm-a31f0d82c7e4',
    });
    expect(parseChannelMemoryIntent('show memory m-a31f0d82c7e4')).toEqual({
      kind: 'inspect',
      id: 'm-a31f0d82c7e4',
    });
    expect(parseChannelMemoryIntent('忘掉 m-a31f0d82c7e4')).toEqual({
      kind: 'remove',
      id: 'm-a31f0d82c7e4',
    });
    expect(parseChannelMemoryIntent('forget m-a31f0d82c7e4')).toEqual({
      kind: 'remove',
      id: 'm-a31f0d82c7e4',
    });
    for (const text of [
      '删除 m-a31f0d82c7e4',
      '删掉 m-a31f0d82c7e4',
      'delete m-a31f0d82c7e4',
      'remove m-a31f0d82c7e4',
    ]) {
      expect(parseChannelMemoryIntent(text)).toEqual({
        kind: 'remove',
        id: 'm-a31f0d82c7e4',
      });
    }
    expect(
      parseChannelMemoryIntent('把 m-a31f0d82c7e4 改成默认使用 production'),
    ).toEqual({
      kind: 'update',
      id: 'm-a31f0d82c7e4',
      text: '默认使用 production',
    });
    expect(
      parseChannelMemoryIntent('update m-a31f0d82c7e4 to use production'),
    ).toEqual({
      kind: 'update',
      id: 'm-a31f0d82c7e4',
      text: 'use production',
    });
    expect(
      parseChannelMemoryIntent('更新 m-a31f0d82c7e4 为默认使用 production'),
    ).toEqual({
      kind: 'update',
      id: 'm-a31f0d82c7e4',
      text: '默认使用 production',
    });
    expect(
      parseChannelMemoryIntent('change m-a31f0d82c7e4 to use production'),
    ).toEqual({
      kind: 'update',
      id: 'm-a31f0d82c7e4',
      text: 'use production',
    });
  });

  // 【補足】不正な引数（ID の形式違い、0 以下や小数のページ番号、空の更新内容、スラッシュコマンド形式）は
  // null になることを検証。`/` で始まる文はスラッシュコマンド（ChannelBase.ts 側で処理）なので、この関数は常に null を返す。
  it('rejects invalid item intent arguments', () => {
    expect(parseChannelMemoryIntent('忘掉 m-not-valid')).toBeNull();
    expect(parseChannelMemoryIntent('查看第 0 页记忆')).toBeNull();
    expect(parseChannelMemoryIntent('查看第 -1 页记忆')).toBeNull();
    expect(parseChannelMemoryIntent('show memory page 1.5')).toBeNull();
    expect(parseChannelMemoryIntent('把 m-a31f0d82c7e4 改成   ')).toBeNull();
    expect(parseChannelMemoryIntent('/forget m-a31f0d82c7e4')).toBeNull();
  });

  // 【補足】更新内容に「记忆清空（メモリを全消去）」という語が含まれていても、ID 指定の update が全消去要求より
  // 先に判定されることを検証（判定順序の回帰防止。逆だと 1 件の更新が全消去の確認フローに化ける）。
  it('parses item updates before broad clear requests', () => {
    expect(
      parseChannelMemoryIntent('把 m-a31f0d82c7e4 改成默认的记忆清空'),
    ).toEqual({
      kind: 'update',
      id: 'm-a31f0d82c7e4',
      text: '默认的记忆清空',
    });
  });

  // 【補足】全消去は 2 段階: 要求（清空记忆 = メモリを空に / 忘掉这个聊天的所有记忆 = このチャットの記憶を全部忘れて）と、
  // 確認（确认清空记忆 = メモリ全消去を確認）を別の意図として解析することを検証。
  it('parses clear request and clear confirmation', () => {
    expect(parseChannelMemoryIntent('清空记忆')).toEqual({
      kind: 'clear_request',
    });
    expect(parseChannelMemoryIntent('忘掉这个聊天的所有记忆')).toEqual({
      kind: 'clear_request',
    });
    expect(parseChannelMemoryIntent('确认清空记忆')).toEqual({
      kind: 'clear_confirm',
    });
    expect(parseChannelMemoryIntent('confirm clear memory')).toEqual({
      kind: 'clear_confirm',
    });
  });

  // 【補足】更新・削除の確認は操作名を含む明示的な文（确认更新记忆 / confirm memory removal 等）だけを受理し、
  // 「确认（確認）」「可以（いいよ）」「好的（わかった）」のような汎用の相づちは null にすることを検証。
  // 何に対する同意か曖昧な返事で破壊的操作が実行されないようにするため。
  it('parses action-specific update and removal confirmations', () => {
    expect(parseChannelMemoryIntent('确认更新记忆')).toEqual({
      kind: 'update_confirm',
    });
    expect(parseChannelMemoryIntent('confirm memory update')).toEqual({
      kind: 'update_confirm',
    });
    expect(parseChannelMemoryIntent('确认删除记忆')).toEqual({
      kind: 'remove_confirm',
    });
    expect(parseChannelMemoryIntent('confirm memory removal')).toEqual({
      kind: 'remove_confirm',
    });
    for (const text of ['确认', 'confirm', '可以', '好的']) {
      expect(parseChannelMemoryIntent(text)).toBeNull();
    }
  });

  // 【補足】「保存配置到本地（設定をローカルに保存）」「我想讨论一下记忆模块（メモリモジュールについて議論したい）」や、
  // コロンのない英文の Remember…、別のスラッシュコマンドなど、メモリ操作に見えるが定型でない文は null にすることを検証。
  it('leaves ambiguous prose alone', () => {
    expect(parseChannelMemoryIntent('保存配置到本地')).toBeNull();
    expect(parseChannelMemoryIntent('我想讨论一下记忆模块')).toBeNull();
    expect(
      parseChannelMemoryIntent('Remember that bug we fixed last week?'),
    ).toBeNull();
    expect(
      parseChannelMemoryIntent('remember this might be tricky later'),
    ).toBeNull();
    expect(
      parseChannelMemoryIntent('/remember-channel use staging'),
    ).toBeNull();
  });
});
