// 【補足】このファイルの役割: ローカルのスラッシュコマンド（/stats など、デーモンに送らず
// ブラウザ内で処理するコマンド）を会話履歴にどう反映するか、およびキュー内のプロンプトが
// コマンドかどうかの判定を担う。
import type { PromptImage } from '../adapters/promptTypes';

/**
 * Single choke point for echoing a local slash command into the transcript.
 *
 * Some local commands "echo": they append a local user message
 * (`store.appendLocalUserMessage`) and render their result inline. If one runs
 * while a turn is streaming, the injected user row acts as a turn boundary in
 * `applyTurnCollapse` (a turn spans one user message up to the next) and splits
 * the active turn into two — its tool/thinking/token counters are then computed
 * per fragment and come out wrong.
 *
 * Routing every echo through this helper means a command can never append to the
 * transcript mid-turn. While a turn is in flight the command is suppressed
 * instead of being added to the daemon pending-prompt queue, because local
 * commands must not be replayed as model-facing prompt text.
 *
 * The only call sites that should bypass this and append mid-stream are the
 * deliberate "busy acknowledgement" paths (e.g. clearing a goal while a turn
 * runs), which opt in by calling `append` directly. Read-only display
 * commands (/stats, /about, /context) go through the same helper but ignore
 * its suppression signal: they skip the echo mid-turn and still run
 * immediately.
 *
 * 日本語
 * ローカルのスラッシュコマンドを会話履歴（transcript）にエコー表示するための唯一の関所。
 *
 * 一部のローカルコマンドは「エコー」する。つまりローカルのユーザーメッセージを追加し
 * （`store.appendLocalUserMessage`）、結果をその場に表示する。これがターンのストリーミング中に
 * 実行されると、差し込まれたユーザー行が `applyTurnCollapse` でターンの区切りとして扱われ
 * （1 ターン = あるユーザーメッセージから次のユーザーメッセージまで）、実行中のターンが 2 つに
 * 分割される。するとツール数・思考・トークン数のカウンタが断片ごとに計算され、誤った値になる。
 *
 * すべてのエコーをこのヘルパー経由にすることで、コマンドがターンの途中で履歴に追加されることは
 * なくなる。ターン実行中は、コマンドをデーモンの保留プロンプトキューに追加するのではなく抑止する。
 * ローカルコマンドを、モデル向けのプロンプト文として再生してはならないためである。
 *
 * これを迂回してストリーミング中に追加してよいのは、意図的な「処理中の受付表示」の経路
 * （例: ターン実行中にゴールを解除する）だけで、それらは `append` を直接呼ぶことで明示的に選択する。
 * 読み取り専用の表示コマンド（/stats、/about、/context）も同じヘルパーを通るが、抑止シグナルは
 * 無視する。つまりターン中はエコーを省略しつつ、コマンド自体は即座に実行する。
 *
 * 【補足】呼び出し元: App.tsx のローカルコマンド処理。sink（受け皿）をインターフェースで渡すのは、
 * 実際の追加処理をストアから切り離してテストしやすくするため（Java の DI と同じ発想）。
 */
export interface LocalEchoSink {
  /** Append the command as a local user message (renders inline immediately). （コマンドをローカルのユーザーメッセージとして追加する。即座にその場に表示される） */
  append: (text: string) => void;
}

/**
 * Append a local command's echo, or suppress it if a turn is streaming.
 *
 * 日本語
 * ローカルコマンドのエコーを追加する。ターンがストリーミング中なら抑止する。
 * 【補足】_images 引数は現在使われていない（先頭の `_` は「未使用」を示す慣習で、lint 警告を避ける）。
 *
 * @returns `true` if the command was suppressed — the caller must stop and not
 *   run its inline side effects. `false` if it was appended and the caller
 *   should proceed. Read-only display commands are the deliberate exception:
 *   they ignore the signal and run mid-turn anyway (see the module docstring).
 *   （抑止された場合は `true`。呼び出し側は処理を中断し、その場での副作用を実行してはならない。
 *   追加された場合は `false` で、呼び出し側は処理を続行する。読み取り専用の表示コマンドは意図的な
 *   例外で、シグナルを無視してターン中でも実行する（冒頭の説明を参照）。）
 */
export function appendOrDeferLocalUserMessage(
  isStreaming: boolean,
  text: string,
  _images: PromptImage[] | undefined,
  sink: LocalEchoSink,
): boolean {
  if (isStreaming) {
    return true;
  }
  sink.append(text);
  return false;
}

/**
 * Whether a queued prompt is a slash (`/…`) or shell (`!…`) command rather than
 * model-facing prose.
 *
 * The queue's "insert" action injects the raw text into the running turn via
 * `enqueueMidTurnMessage` — it is NOT re-dispatched as a command, so a command
 * inserted this way reaches the model as the literal string "/context …" and
 * never runs. Callers use this to disable "insert" for command entries that may
 * still exist from daemon/custom command paths or from older sessions.
 *
 * 日本語
 * キューに積まれたプロンプトが、モデル向けの文章ではなくスラッシュ（`/…`）またはシェル（`!…`）
 * コマンドかを判定する。
 *
 * キューの「挿入（insert）」操作は、生のテキストを `enqueueMidTurnMessage` で実行中のターンに
 * 差し込む。コマンドとして再ディスパッチされるわけではないので、この方法で挿入したコマンドは
 * "/context …" という文字列のままモデルに届き、実行されない。呼び出し側はこれを使って、
 * デーモン/カスタムコマンドの経路や古いセッションから残っているコマンドのエントリについて
 * 「挿入」を無効化する。
 * 【補足】呼び出し元: hooks/useQueuedPrompts.ts、components/QueuedPromptDisplay.tsx。
 */
export function isCommandPrompt(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('/') || trimmed.startsWith('!');
}
