/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションに GitHub の Pull Request（PR）を手動で紐付けるダイアログ。
// 自動検出で拾えなかった PR を、URL か PR 番号（`123` / `#123`）で登録できる。
// 呼び出し元: components/SessionOverviewPanel.tsx と components/sidebar/WebShellSidebar.tsx。
// 入力の処理順:
//   1. URL として解釈できれば正規化した URL を onSubmit（状態はデーモンの定期更新が後で解決する）
//   2. 数字だけなら、デーモン経由で取得したワークスペースの「オープン PR 一覧」から番号を探して onSubmit
//   3. どちらでもなければエラー表示
// PR 一覧の取得は client.workspaceByCwd(cwd).workspaceGitHubPullRequests()（デーモンの REST API、内部で gh CLI を使う）。

import { useEffect, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonGitHubPullRequestList } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { DialogShell } from './DialogShell';

// 【補足】onSubmit で親に渡すペイロード。state は一覧から解決した場合のみ 'open' が入り、URL 指定時は省略される。
export interface BindSessionPrPayload {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
}

interface BindSessionPrDialogProps {
  workspaceCwd: string;
  busy: boolean;
  /** Daemon-side failure surfaced by the panel; resolution errors are internal. （親パネルが表示するデーモン側の失敗。PR 番号解決時のエラーはこのダイアログ内部で扱う） */
  error?: string;
  onSubmit: (pr: BindSessionPrPayload) => void;
  onClose: () => void;
}

// Mirrors the core pullRequestViewUrl rules without importing it (that
// module pulls node:fs into the client bundle): http(s), a [\w.-] owner/repo,
// lowercase /pull/<n>, optional subpath or .diff/.patch suffix. Rebuilding
// from the parsed URL drops userinfo (credentials) and query/fragment, and
// /PULL/ fails closed to the invalid-input message like every other core
// canonicalizer. The safe-integer check keeps an over-long number out.
//
// 日本語
// core の pullRequestViewUrl（packages/core/src/utils/github-prs.ts）の規則を、import せずに再現している
// （そのモジュールは node:fs をクライアントバンドルに持ち込んでしまうため）。規則: http(s)、[\w.-] からなる owner/repo、
// 小文字の /pull/<n>、その後ろに任意のサブパスまたは .diff/.patch 接尾辞。解析済み URL から組み立て直すことで
// userinfo（認証情報）とクエリ/フラグメントを落とす。/PULL/ のような大文字は、他の core の正規化処理と同様に
// 安全側に倒して（fail closed）「入力が不正」メッセージになる。安全な整数かのチェックで長すぎる番号を弾く。
// 【補足】BARE_NUMBER_PATTERN は「先頭が 1〜9 の最大 9 桁の数字」。0 始まりや巨大な番号は URL 指定を求める。
const PR_URL_PATH =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/|\.diff$|\.patch$|$)/;
const BARE_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;

// 【補足】入力文字列を PR URL として解釈し、`<protocol>//<host>/<owner>/<repo>/pull/<number>` の
// 正規形に直す。解釈できなければ undefined を返す（例外は投げない）。
function canonicalPrUrl(
  input: string,
): { number: number; url: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  const match = PR_URL_PATH.exec(parsed.pathname);
  const number = match ? Number(match[3]) : Number.NaN;
  if (!match || !Number.isSafeInteger(number) || number < 1) return undefined;
  const [, owner, repo] = match;
  return {
    number,
    url: `${parsed.protocol}//${parsed.host}/${owner}/${repo}/pull/${number}`,
  };
}

// The daemon answers a missing/unauthenticated gh with this code; surface the
// install guidance instead of "paste the URL" (a URL bind would persist a
// state the refresh sweep can never resolve without gh). Mirrors the
// module-private errorCode() in GitHubPrsDialog.tsx.
//
// 日本語
// gh CLI が無い/未認証の場合、デーモンはこのコードを返す。その場合は「URL を貼ってください」ではなく
// インストール案内を表示する（URL で紐付けても、gh が無ければデーモンの定期更新が状態を解決できない状態が残るため）。
// GitHubPrsDialog.tsx のモジュール内関数 errorCode() と同じ処理。
// 【補足】error は unknown 型なので、`typeof ... === 'object'` で絞り込んでから body.code を安全に取り出している。
function daemonErrorCode(error: unknown): unknown {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  return body && typeof body === 'object'
    ? (body as { code?: unknown }).code
    : undefined;
}

/**
 * Supplementary PR registration: binds an existing PR the automatic paths
 * missed. A URL binds normalized to its canonical /pull/<N> spelling (the
 * daemon's refresh sweep resolves its state); a bare number or #N resolves
 * through the workspace's open-PR list, so a number outside that list
 * (merged/closed or beyond the list cap) asks for the URL.
 *
 * 日本語
 * 補助的な PR 登録: 自動検出の経路が拾えなかった既存 PR を紐付ける。URL は正規の /pull/<N> 表記に
 * 正規化して紐付ける（状態はデーモンの定期更新が解決する）。数字だけ、または #N はワークスペースの
 * オープン PR 一覧から解決するので、一覧に無い番号（マージ済み/クローズ済み、または一覧の上限外）なら URL の入力を求める。
 */
export function BindSessionPrDialog({
  workspaceCwd,
  busy,
  error,
  onSubmit,
  onClose,
}: BindSessionPrDialogProps) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  const [value, setValue] = useState('');
  const [localError, setLocalError] = useState<string | undefined>();
  const [resolving, setResolving] = useState(false);
  const [prList, setPrList] = useState<DaemonGitHubPullRequestList | null>(
    null,
  );
  // A cancelled dialog must not submit the in-flight resolution: the
  // parent's guard reads a closure-captured target and runs unconditionally,
  // so the liveness check lives here, after every await.
  //
  // 日本語
  // キャンセルされたダイアログが、処理中の番号解決を送信してはならない。親側のガードはクロージャに
  // 捕捉された対象を読んで無条件に実行されるため、生存チェックはここで、各 await の後に行う。
  // 【補足】aliveRef はアンマウント時に false になる。非同期処理の完了後にアンマウント済みコンポーネントの
  // state を更新したり onSubmit したりしないためのフラグ（AbortController の代わりの簡易な方式）。
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 【補足】送信処理。先頭の `#` を除去してから URL → 数字の順に解釈する。
  // PR 一覧は一度取得したら prList に保持し、2 回目以降の送信ではデーモンに再問い合わせしない。
  const submit = async () => {
    const input = value.trim().replace(/^#/, '');
    setLocalError(undefined);

    const canonical = canonicalPrUrl(input);
    if (canonical) {
      onSubmit(canonical);
      return;
    }

    if (!BARE_NUMBER_PATTERN.test(input)) {
      setLocalError(t('sessionsOverview.bindPrInvalid'));
      return;
    }
    const number = Number(input);

    let list = prList;
    if (!list) {
      // A cwd-less legacy session has no workspace PR list to resolve
      // against; asking for the URL beats a request no route resolves.
      // （訳）cwd を持たない旧形式のセッションには照合すべきワークスペースの PR 一覧が無い。
      // どのルートも解決できないリクエストを送るより、URL の入力を求める方がよい。
      if (!workspaceCwd) {
        setLocalError(t('sessionsOverview.bindPrListFailed'));
        return;
      }
      setResolving(true);
      try {
        list = await client
          .workspaceByCwd(workspaceCwd)
          .workspaceGitHubPullRequests();
        if (!aliveRef.current) return;
        setPrList(list);
      } catch (err) {
        if (aliveRef.current) {
          setLocalError(
            daemonErrorCode(err) === 'github_cli_unavailable'
              ? t('githubPrs.cliUnavailable')
              : t('sessionsOverview.bindPrListFailed'),
          );
        }
        return;
      } finally {
        if (aliveRef.current) setResolving(false);
      }
    }
    if (!aliveRef.current) return;
    if (!list.available) {
      setLocalError(t('sessionsOverview.bindPrUnavailable'));
      return;
    }
    const match = list.pullRequests.find((pr) => pr.number === number);
    if (!match) {
      setLocalError(
        t('sessionsOverview.bindPrNotInList', { number: String(number) }),
      );
      return;
    }
    // The list only carries open/draft PRs; draft records as open.
    // （訳）一覧にはオープン/ドラフトの PR しか含まれない。ドラフトも 'open' として記録する。
    onSubmit({ number: match.number, url: match.url, state: 'open' });
  };

  // A fresh local validation message outranks the host's stale daemon
  // error; editing clears the local one so it never describes input the
  // user already replaced.
  // （訳）新しいローカル検証メッセージは、親から渡された古いデーモンエラーより優先する。入力を編集すると
  // ローカルのエラーは消えるので、ユーザーがすでに書き換えた入力についてのエラーが残ることはない。
  const shownError = localError ?? error;
  const disabled = busy || resolving || !value.trim();

  // Both phases stay dismissible: the aliveRef guard already prevents a
  // closed dialog from submitting, so trapping the user behind a slow list
  // fetch would be strictly worse. aria-busy conveys the in-flight state.
  //
  // 日本語
  // どちらの段階（送信中・一覧取得中）でもダイアログは閉じられる。aliveRef のガードが閉じたダイアログからの
  // 送信を既に防いでいるので、遅い一覧取得の間ユーザーを閉じ込めるのは純粋に悪化でしかない。
  // 処理中であることは aria-busy で伝える。
  // 【補足】Input の onKeyDown は、IME 変換中（isComposing または keyCode 229）の Enter でフォームが
  // 送信されないようにするための処理。日本語入力で変換確定の Enter が誤送信にならない。
  return (
    <DialogShell
      title={t('sessionsOverview.bindPr')}
      size="sm"
      onClose={onClose}
    >
      <form
        className="flex flex-col gap-4"
        aria-busy={busy || resolving}
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled) void submit();
        }}
      >
        <Input
          autoFocus
          aria-label={t('sessionsOverview.bindPr')}
          placeholder={t('sessionsOverview.bindPrPlaceholder')}
          maxLength={2048}
          value={value}
          disabled={busy || resolving}
          onChange={(event) => {
            setValue(event.target.value);
            if (localError) setLocalError(undefined);
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229)
            ) {
              event.preventDefault();
            }
          }}
        />
        {shownError && (
          <p role="alert" className="text-sm text-destructive">
            {shownError}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={disabled}>
            {t('sessionsOverview.bindPrSubmit')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
