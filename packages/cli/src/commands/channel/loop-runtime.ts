// 【補足】このファイルの役割: チャネル経由で登録される「ループ」（cron 式で定期実行するプロンプト。
// チャットの /loop コマンドで作成）の永続ストア ChannelLoopStore を、channel-base が要求する
// ChannelLoopController インターフェースに適合させるアダプター。cron の検証・次回実行時刻の
// 計算には core のスケジューラ関数を使う。呼び出し元: start.ts と daemon-worker.ts。
import { nextFireTime, parseCron } from '@qwen-code/qwen-code-core';
import type {
  ChannelLoopController,
  ChannelLoopStore,
} from '@qwen-code/channel-base';

// 【補足】戻り値はオブジェクトリテラルで interface を実装している（Java の匿名クラスに近い）。
// 大半はストアへの委譲で、独自ロジックは次の 3 つ:
//   - listForChat: ストアに専用メソッドが無いので全件取得してチャネル名と chatId で絞り込む
//   - validateCron: 構文解析に加え、実際に次回時刻が計算できるか（到達不能な式でないか）まで確認し、
//     不正なら例外を投げる
//   - nextFireTime: 前回実行時刻（未実行なら作成時刻）を起点に次回実行時刻を計算する
export function createChannelLoopController(
  store: ChannelLoopStore,
): ChannelLoopController {
  return {
    create: (input) => store.create(input),
    createForTarget: (input, maxEnabledLoops) =>
      store.createForTarget(input, maxEnabledLoops),
    listForTarget: (channelName, target) =>
      store.listForTarget(channelName, target),
    listForChat: async (channelName, chatId) => {
      const jobs = await store.list();
      return jobs.filter(
        (job) =>
          job.channelName === channelName && job.target.chatId === chatId,
      );
    },
    disable: (id) => store.disable(id),
    validateCron: (cron) => {
      parseCron(cron);
      nextFireTime(cron, new Date());
    },
    nextFireTime: (job) =>
      nextFireTime(job.cron, new Date(job.lastFiredAt ?? job.createdAt)),
  };
}

// 【補足】チャネルでの cron（ループ）機能が有効かを判定する。環境変数 QWEN_CODE_DISABLE_CRON=1 が
// 最優先で無効化し、次に settings.experimental.cron が明示的に false なら無効。
// それ以外（未設定を含む）は有効。`?.` は experimental が未定義でも例外にならない
// オプショナルチェーン。
export function isChannelCronEnabled(settings: {
  merged: { experimental?: { cron?: boolean } };
}): boolean {
  if (process.env['QWEN_CODE_DISABLE_CRON'] === '1') return false;
  return settings.merged.experimental?.cron !== false;
}
