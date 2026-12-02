import { isShellResultDisplay } from '../../../utils/shell-result-display';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CheckIcon,
  CircleCheckIcon,
  CircleXIcon,
  CopyIcon,
  LoaderCircleIcon,
} from 'lucide-react';
import type { ACPToolCall } from '../../../adapters/types';
import { useSharedNow } from '../../../hooks/useSharedNow';
import { parseShellLiveOutput } from './shellLiveOutput';
import { formatElapsed } from './toolDisplay';
import { useCopiedFlash } from '../../../hooks/useCopiedFlash';
import { useI18n } from '../../../i18n';
import { useTranscriptRenderMode } from '../../../transcriptRenderMode';
import { hasAnsi, parseAnsi } from '../../../utils/ansi';
import { writeClipboardText } from '../../../utils/clipboard';
import { Button } from '../../ui/button';
import {
  extractText,
  hasRecordedOutput,
  getToolDescription,
  isActiveToolStatus,
  localizeToolDisplayName,
  sanitizeControlChars,
} from '../toolFormatting';
import styles from './ToolChrome.module.css';

// 【補足】このファイルの役割: シェル実行ツール（run_shell_command 等）の展開カードを描画する。
// コマンド本文・出力（ANSI 色付き対応）・ステータス（実行中/成功/失敗/キャンセル/タイムアウト）・
// 経過時間・詳細情報（作業ディレクトリ、終了コード、出力ファイル、PGID など）を表示する。
// - 呼び出し元: messages/ToolGroup.tsx（シェルツールの展開表示）。
// - rawOutput は次の 3 系統があり、ここで吸収している:
//   (a) 文字列（旧形式の出力）
//   (b) shell_result 形式の最終結果（utils/shell-result-display.ts の isShellResultDisplay で判定）
//   (c) 実行中のライブ出力（shellLiveOutput.ts の parseShellLiveOutput で解析）
// - document モード（`/export html` 等の静的トランスクリプト）ではコピー等の操作 UI を出さない。
export function ShellToolOutput({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  // 【補足】コマンド用と出力用で別々の「コピー済み」一時表示フラグを持つ。
  const [copied, flashCopied] = useCopiedFlash();
  const [outputCopied, flashOutputCopied] = useCopiedFlash();
  const [copyFailed, setCopyFailed] = useState(false);
  // 【補足】クリップボードへ書き込み、成功ならチェックマーク表示、失敗なら代替メッセージを出す。
  const copy = (value: string, flash: () => void) => {
    setCopyFailed(false);
    void writeClipboardText(value)
      .then(flash)
      .catch(() => setCopyFailed(true));
  };
  const raw = tool.rawOutput;
  // 【補足】テキストとして表示する出力の決定:
  // - rawOutput が文字列ならそのまま
  // - type が 'shell_result' だが正式な形式（version 1 等）を満たさない古い/不完全なものは、
  //   text フィールドがあればそれ、無ければ JSON 文字列化して表示
  // - それ以外はツールの content からテキストを抽出（extractText）
  // 正式な shell_result とライブ出力は text を空にし、下の result / live 側で扱う。
  const text =
    typeof raw === 'string'
      ? raw
      : raw &&
          typeof raw === 'object' &&
          'type' in raw &&
          raw.type === 'shell_result' &&
          !isShellResultDisplay(raw)
        ? 'text' in raw && typeof raw.text === 'string'
          ? raw.text
          : JSON.stringify(raw, null, 2)
        : extractText(tool) || '';
  const active = isActiveToolStatus(tool.status);
  // 【補足】result: 実行完了後の構造化された最終結果（終了コード・ディレクトリ等を含む）。
  const result =
    !active && isShellResultDisplay(tool.rawOutput) ? tool.rawOutput : null;
  // 【補足】実行中だけ共有タイマー（useSharedNow）で現在時刻を更新し、経過時間を毎秒再描画する。
  const now = useSharedNow(active && !documentMode);
  // 【補足】live: 実行中かつテキスト出力が無いときのみ、ライブ出力として解析を試みる。
  const live = useMemo(
    () => (active && !text ? parseShellLiveOutput(tool.rawOutput) : null),
    [active, text, tool.rawOutput],
  );
  // 【補足】表示セグメントの生成。ライブ出力があればそのセグメントをそのまま使う。
  // 無ければ最終結果の output → テキスト → （実行中なら）rawOutput の JSON の順で出力文字列を選び、
  // ANSI エスケープを含む場合は utils/ansi.ts の parseAnsi で色・太字などのスタイル付き断片に分解する。
  const segments = useMemo(() => {
    if (live) return live.segments;
    const output =
      result?.output ??
      (text ||
        (active && tool.rawOutput !== null && typeof tool.rawOutput === 'object'
          ? JSON.stringify(tool.rawOutput, null, 2)
          : ''));
    return hasAnsi(output)
      ? parseAnsi(output).map((seg) => ({
          text: seg.text,
          style: {
            color: seg.color,
            fontWeight: seg.bold ? 'bold' : undefined,
            opacity: seg.dim ? 0.6 : undefined,
          },
        }))
      : [{ text: output }];
  }, [live, result, text, active, tool.rawOutput]);
  const output = segments?.map((seg) => seg.text).join('') ?? '';
  const emptyOutput = t(
    hasRecordedOutput(tool) ? 'shell.result.empty' : 'shell.result.unavailable',
  );
  const outputRef = useRef<HTMLPreElement>(null);
  // 【補足】自動スクロール追従フラグ。ユーザーが出力欄を上にスクロールしたら false になり
  // （onScroll で末尾から 24px 以内かを判定）、新しい出力が来ても勝手に最下部へ飛ばさない。
  // useRef は再描画を起こさない可変値の入れ物（Java のインスタンスフィールドに近い）。
  const following = useRef(true);
  // 【補足】useLayoutEffect は描画直後・画面反映前に同期実行されるため、スクロール位置の
  // ちらつきを防げる。実行中かつ追従中なら出力の最下部までスクロールする。
  useLayoutEffect(() => {
    if (active && !documentMode && following.current && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [output, documentMode, active]);
  const elapsed = active
    ? formatElapsed(tool.startTime, now)
    : tool.endTime !== undefined
      ? formatElapsed(tool.startTime, tool.endTime)
      : '';
  const command =
    typeof tool.args?.command === 'string' ? tool.args.command : '';
  // 【補足】旧形式の出力は先頭に "Command: <コマンド>" を含んでいるため、その場合は
  // コマンド欄を別途表示すると重複する。重複を避けるためのフラグ。
  const legacyOutputRepeatsCommand =
    !active &&
    !result &&
    command !== '' &&
    output.startsWith(`Command: ${command}`);
  // 【補足】タイムアウトはフォアグラウンド実行のコマンドにだけ意味があるため、
  // バックグラウンド実行（is_background / run_in_background / executionMode）では表示しない。
  // タイムアウト値は引数の timeout を優先し、無ければライブ出力が報告した timeoutMs を使う。
  const showTimeout =
    !!command &&
    !tool.args?.is_background &&
    !tool.args?.run_in_background &&
    tool.executionMode !== 'background';
  const timeout =
    typeof tool.args?.timeout === 'number' && Number.isFinite(tool.args.timeout)
      ? tool.args.timeout
      : live?.timeoutMs;
  // 【補足】失敗判定: ツール状態が failed、または最終結果が failed / timed_out、エラー文字列あり、
  // シグナルで終了、のいずれか。`!!x` は値を真偽値に変換する JavaScript の慣用句。
  const failed =
    tool.status === 'failed' ||
    result?.outcome === 'failed' ||
    result?.outcome === 'timed_out' ||
    !!result?.error ||
    !!result?.signal;
  const cancelled = tool.wasCancelled || result?.outcome === 'cancelled';
  // 【補足】ステータスアイコン: 実行中→回転ローダー、失敗→×、終了コード 0→チェック、
  // キャンセルや終了コード不明→アイコン無し。コンポーネント（関数）自体を変数に入れて <StatusIcon /> で描画する。
  const StatusIcon =
    active && !cancelled
      ? LoaderCircleIcon
      : !cancelled
        ? failed
          ? CircleXIcon
          : result?.exitCode === 0
            ? CircleCheckIcon
            : null
        : null;
  // 【補足】ステータス文言の優先順位: キャンセル > タイムアウト > 実行中（pending/running）>
  // 非 0 終了コード付き失敗 > その他失敗 > 成功（終了コード 0）> 完了（終了コード不明）。
  // `!= null` は null と undefined の両方を除外する（`!==` との違いに注意）。
  const status = cancelled
    ? t('shell.result.cancelled')
    : result?.outcome === 'timed_out'
      ? t('shell.result.timedOut')
      : isActiveToolStatus(tool.status)
        ? t(
            tool.status === 'pending'
              ? 'shell.result.pending'
              : 'shell.result.running',
          )
        : failed && result?.exitCode != null && result.exitCode !== 0
          ? t('shell.result.exited', { code: result.exitCode })
          : failed
            ? t('tool.status.failed')
            : t(
                result?.exitCode === 0
                  ? 'shell.result.success'
                  : 'shell.result.completed',
              );

  // 【補足】document モードで構造化結果が無い（旧形式など）場合は、見出しと出力だけの簡素なカードにする。
  // sanitizeControlChars は表示前に制御文字を除去する（端末制御シーケンスの混入対策）。
  if (documentMode && !result) {
    return (
      <div className={styles.expandedCard}>
        <div className={styles.expandedCardHeader}>
          <span className={styles.expandedCardTitle}>
            {localizeToolDisplayName(tool.toolName, t)}
          </span>
        </div>
        <div className={styles.expandedCardBody}>
          <pre className={styles.expandedOutput}>
            {output ? sanitizeControlChars(output) : emptyOutput}
          </pre>
        </div>
      </div>
    );
  }

  // 【補足】通常のカード構成: ヘッダー（ツール名・状態アイコン・状態文言・経過時間）→
  // コマンド欄（コピー可）→ 出力欄（自動スクロール追従、コピー可）→ 通知（notices）→
  // 切り詰め表示 → エラー / シグナル → 詳細（行数・バイト数・タイムアウト・ディレクトリ・
  // 終了コード・出力ファイル・PGID）。詳細の <details> は document モードでのみ最初から開いている。
  // PGID 欄には result.pid を表示している（シェルはプロセスグループとして起動されるため、
  // pid がプロセスグループ ID と同じになる【推測】）。
  return (
    <div className={styles.expandedCard} data-shell-command-card>
      <div className={styles.expandedCardHeader}>
        <div className={styles.shellHeading}>
          <span className={styles.expandedCardTitle}>
            {localizeToolDisplayName(tool.toolName, t)}
          </span>
          <span
            className={`${styles.shellStatus} ${failed ? styles.shellFailure : ''}`}
          >
            {StatusIcon && (
              <StatusIcon
                className={
                  active ? 'animate-spin motion-reduce:animate-none' : undefined
                }
                size={14}
                strokeWidth={1.5}
                aria-hidden="true"
              />
            )}
            {status}
            {elapsed && <span>{elapsed}</span>}
          </span>
        </div>
      </div>
      <div className={`${styles.expandedCardBody} ${styles.shellBody}`}>
        {!command && getToolDescription(tool) && (
          <div className={styles.expandedCardDetail}>
            {getToolDescription(tool)}
          </div>
        )}
        {command && !legacyOutputRepeatsCommand && (
          <div className={styles.shellSection}>
            <details open>
              <summary>{t('shell.result.command')}</summary>
              <pre className={`${styles.expandedOutput} ${styles.shellOutput}`}>
                {sanitizeControlChars(command)}
              </pre>
            </details>
            {!documentMode && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('shell.result.copy')}
                title={t('shell.result.copy')}
                onClick={() => copy(command, flashCopied)}
              >
                {copied ? (
                  <CheckIcon aria-hidden="true" />
                ) : (
                  <CopyIcon aria-hidden="true" />
                )}
              </Button>
            )}
          </div>
        )}
        {copyFailed && (
          <div role="status" className={styles.shellFailure}>
            {t('copy.failedFallback')}
          </div>
        )}
        <div className={styles.shellSection}>
          <details className={styles.shellDetails} open>
            <summary>{t('shell.result.output')}</summary>
            <pre
              ref={outputRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                following.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              }}
              className={`${styles.expandedOutput} ${styles.shellOutput}`}
            >
              {output
                ? segments?.map((seg, i) => (
                    <span key={i} style={seg.style}>
                      {sanitizeControlChars(seg.text)}
                    </span>
                  ))
                : active
                  ? t('shell.result.waiting')
                  : emptyOutput}
            </pre>
          </details>
          {!documentMode && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title={t('quickActions.copy')}
              aria-label={t('quickActions.copy')}
              disabled={!output}
              onClick={() =>
                copy(
                  segments ? segments.map((seg) => seg.text).join('') : output,
                  flashOutputCopied,
                )
              }
            >
              {outputCopied ? (
                <CheckIcon aria-hidden="true" />
              ) : (
                <CopyIcon aria-hidden="true" />
              )}
            </Button>
          )}
        </div>
        {result && result.notices.length > 0 && (
          <details className={styles.shellDetails} open>
            <summary>{t('shell.result.notices')}</summary>
            <pre className={`${styles.expandedOutput} ${styles.shellOutput}`}>
              {sanitizeControlChars(result.notices.join('\n\n'))}
            </pre>
          </details>
        )}
        {result?.truncated && (
          <div className={styles.expandedCardDetail}>
            {t('shell.result.truncated')}
          </div>
        )}
        {result?.error && (
          <pre className={styles.shellFailure}>{result.error}</pre>
        )}
        {!!result?.signal && (
          <div className={styles.shellFailure}>
            {t('shell.result.signal')}: {result.signal}
          </div>
        )}
        {(result ||
          showTimeout ||
          live?.totalLines !== undefined ||
          live?.totalBytes !== undefined) && (
          <details className={styles.shellDetails} open={documentMode}>
            <summary>{t('shell.result.details')}</summary>
            <dl>
              {live?.totalLines !== undefined && (
                <>
                  <dt>{t('shell.result.lines')}</dt>
                  <dd>{live.totalLines}</dd>
                </>
              )}
              {live?.totalBytes !== undefined && (
                <>
                  <dt>{t('shell.result.bytes')}</dt>
                  <dd>{live.totalBytes}</dd>
                </>
              )}

              {showTimeout && (
                <>
                  <dt>{t('shell.result.timeout')}</dt>
                  <dd>
                    {timeout !== undefined
                      ? t('shell.result.timeoutMs', { milliseconds: timeout })
                      : t('shell.result.defaultTimeout')}
                  </dd>
                </>
              )}
              {result && (
                <>
                  <dt>{t('shell.result.directory')}</dt>
                  <dd>{sanitizeControlChars(result.directory)}</dd>
                </>
              )}
              {result?.exitCode != null &&
                !cancelled &&
                result.outcome !== 'timed_out' &&
                !result.signal && (
                  <>
                    <dt>{t('shell.result.exitCode')}</dt>
                    <dd>{result.exitCode}</dd>
                  </>
                )}
              {result && result.outputFiles.length > 0 && (
                <>
                  <dt>{t('shell.result.outputFiles')}</dt>
                  <dd>{sanitizeControlChars(result.outputFiles.join('\n'))}</dd>
                </>
              )}
              {result?.pid && (
                <>
                  <dt>PGID</dt>
                  <dd>{result.pid}</dd>
                </>
              )}
            </dl>
          </details>
        )}
      </div>
    </div>
  );
}
