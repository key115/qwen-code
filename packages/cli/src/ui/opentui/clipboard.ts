/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** Clipboard write: OSC 52 (terminal-native) + platform fallback spawn. （クリップボード書き込み: OSC 52（端末ネイティブ）+ プラットフォームのコマンド起動によるフォールバック。） */
// 【補足】このファイルの役割: OpenTUI 版 UI 向けのクリップボード書き込みヘルパー。
// OSC 52 は端末に「この文字列をクリップボードへ入れて」と依頼するエスケープシーケンスで、
// SSH 越しでも手元の端末のクリップボードに届く。実処理は ../utils/commandUtils.ts の copyToClipboard() に委譲する。
// 【推測】現時点で packages/cli/src 内の import は clipboard.test.ts のみ確認できた（今後の利用を想定した部品）。
import { copyToClipboard } from '../utils/commandUtils.js';

/**
 * OSC 52 sequence for `text`, adapted to the surrounding multiplexer
 * (opencode writeOsc52 parity). Under tmux both the bare sequence and the
 * `\x1bPtmux;` DCS passthrough are emitted: tmux relays a bare app OSC 52
 * only with set-clipboard=on (the default external drops it) and relays
 * the passthrough only with allow-passthrough=on (default off), so each
 * form covers one opt-in (verified on tmux 3.6a). GNU screen swallows a
 * bare OSC 52 and its DCS passthrough forwards the payload verbatim
 * (verified on screen 4.00.03), so the OSC is wrapped raw in a plain DCS —
 * the tmux-only `tmux;` tag would reach the outer terminal as literal
 * text.
 *
 * 日本語
 * `text` 用の OSC 52 シーケンスを、外側の端末多重化ソフト（multiplexer）に合わせて生成する
 * （opencode の writeOsc52 と同等）。tmux 下では、素のシーケンスと `\x1bPtmux;` の DCS パススルーの
 * 両方を出力する: tmux はアプリが出した素の OSC 52 を set-clipboard=on のときだけ中継し（既定の
 * external では捨てる）、パススルーは allow-passthrough=on（既定は off）のときだけ中継するので、
 * それぞれの形式が片方の設定をカバーする（tmux 3.6a で確認）。GNU screen は素の OSC 52 を飲み込み、
 * DCS パススルーはペイロードをそのまま転送する（screen 4.00.03 で確認）ので、OSC をそのまま
 * 普通の DCS で包む — tmux 専用の `tmux;` タグを付けると外側の端末に文字列として表示されてしまう。
 *
 * 【補足】形式: ESC ] 52 ; c ; <Base64 テキスト> BEL。env の TMUX / STY 環境変数で tmux / screen を判定する。
 * env を引数にしているのはテストで環境を差し替えるため。
 */
export function osc52Sequence(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const sequence = `\x1b]52;c;${b64}\x07`;
  if (env['TMUX']) {
    return sequence + `\x1bPtmux;\x1b${sequence}\x1b\\`;
  }
  if (env['STY']) {
    return `\x1bP${sequence}\x1b\\`;
  }
  return sequence;
}

/**
 * Write text to the system clipboard.
 * Never throws.
 *
 * copyText delegates to copyToClipboard — the existing utility already
 * has the TTY gate, the OSC 52 fallback (via writeOsc52 / wrapForMultiplexer),
 * and the platform command path. A self-written OSC 52 here would
 * double-emit on the no-xclip Linux/SSH path exactly this feature targets.
 *
 * 日本語
 * テキストをシステムのクリップボードに書き込む。
 * 決して例外を投げない（成功なら true、空文字列や失敗なら false）。
 *
 * copyText は copyToClipboard に委譲する — 既存のユーティリティが、TTY 判定、OSC 52 への
 * フォールバック（writeOsc52 / wrapForMultiplexer 経由）、プラットフォームのコマンド経路を
 * すでに備えている。ここで独自に OSC 52 を書くと、この機能が対象とする xclip の無い
 * Linux/SSH の経路で二重に出力されてしまう。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    await copyToClipboard(text);
    return true;
  } catch {
    return false;
  }
}
