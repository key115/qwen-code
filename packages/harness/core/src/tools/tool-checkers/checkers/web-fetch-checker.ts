/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for fetching a URL.
 *
 * The default is to ask, offering to remember the host (`WebFetch(host)`) —
 * the same rule the confirmation dialog labels "Always allow <host>". A URL
 * matches a rule by its hostname, and by the hostname with its path; a bare
 * `*` rule remembers the whole tool and matches every URL.
 *
 * 日本語
 * URL 取得（WebFetch）の権限チェック。
 *
 * 既定は ask で、ホストを記憶する提案（`WebFetch(host)`）を出す。これは確認ダイアログが
 * 「Always allow <host>」と表示するのと同じルール。URL はホスト名、およびホスト名＋パスでルールに
 * 一致する。中身が `*` だけのルールはツール全体を記憶し、すべての URL に一致する。
 */

import type { ToolCheckContext } from '../../../permissions/manager/decision/index.js';
import { suggestAllow, type ToolPermissionReason } from '../checker-reasons.js';
import {
  checkContentRules,
  type HostToolChecker,
  type ToolPermissionResult,
} from '../rule-precedence.js';
import {
  stringField,
  webFetchRuleCandidates,
} from '../content-checkers.js';

// 【補足】このファイルの役割: WebFetch ツールのチェッカーを作る。checker-registry.ts で
// tools/web-fetch-preapproved.ts の isPreapprovedHost を渡して登録される。
// 判定手順:
// 1. url がなければ deny
// 2. webFetchRuleCandidates() で照合キー（ホスト名、ホスト名＋パス）を作り、`WebFetch(...)` の
//    コンテンツルールと照合。一致すればその結果
// 3. 事前承認済みのドキュメント系ホストなら allow（ユーザーのルールより後なので deny/ask が勝つ）
// 4. それ以外は fillableByAllow 付きの ask（ホスト名を記憶する提案付き）

/**
 * `isPreapprovedHost` stays with the tool rather than moving here: the list of
 * well-known documentation domains is WebFetch's own policy, and the tool passes
 * the verdict in through this checker's factory.
 *
 * 日本語
 * `isPreapprovedHost` はここへ移さずツール側に置いたままにする: よく知られたドキュメント系
 * ドメインの一覧は WebFetch 自身のポリシーであり、ツールはその判定関数をこのチェッカーの
 * ファクトリー関数経由で渡す。
 */
export function createWebFetchToolChecker(
  toolName: string,
  isPreapprovedHost: (hostname: string, pathname: string) => boolean,
): HostToolChecker {
  return {
    check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ): ToolPermissionResult {
      const url = stringField(input, 'url');
      if (!url) {
        return {
          kind: 'deny',
          extra: {
            decisionPoint: 'web_fetch.no_url.deny',
            denialReason: {
              message: 'No URL was provided, so it cannot be checked.',
              attribution: { type: 'other', reason: 'fetch without a url' },
              denialKind: 'permission-rule',
              decisionPoint: 'web_fetch.no_url.deny',
            },
          },
        };
      }

      const candidates = webFetchRuleCandidates(url);
      const byContentRule = checkContentRules(
        toolName,
        ctx,
        (content) => candidates.includes(content),
        {
          deny: 'web_fetch.rule.deny',
          ask: 'web_fetch.rule.ask',
          allow: 'web_fetch.rule.allow',
        },
      );
      if (byContentRule) {
        return byContentRule;
      }

      // Preapproved documentation hosts run after rules, so a user deny or ask
      // rule still wins over the built-in list.
      // 事前承認済みのドキュメント系ホストの判定はルールの後に行うので、ユーザーの deny や ask
      // ルールは組み込みの一覧より優先される。
      try {
        const parsed = new URL(url);
        if (isPreapprovedHost(parsed.hostname, parsed.pathname)) {
          return {
            kind: 'allow',
            extra: { decisionPoint: 'web_fetch.preapproved_host.allow' },
          };
        }
      } catch {
        // Unparseable URL: fall through to the prompt, where the user sees it.
        // 解析できない URL: そのままプロンプトへ進み、ユーザーに URL を見せて判断してもらう。
      }

      return {
        kind: 'ask',
        reason: {
          message: `Fetch ${url}?`,
          attribution: { type: 'other', reason: 'no rule covers this host' },
          decisionPoint: 'web_fetch.no_rule.ask',
        },
        // Nobody objected — the prompt exists only because nobody vouched. A
        // tool-level allow (`WebFetch`, from --allowed-tools / settings / the
        // legacy `WebFetch(*)` this prompt used to persist) therefore fills it.
        // 誰も反対していない。プロンプトは誰も保証していないから出ているだけ。そのためツールレベルの
        // allow（`WebFetch`。--allowed-tools・設定・以前このプロンプトが保存していた旧形式の
        // `WebFetch(*)` のいずれか由来）があれば、このすき間を埋めて許可にできる。
        extra: { fillableByAllow: true },
        // Persisting this suggestion must cover the same URL next time, so it
        // names the host the dialog says it will remember — not the whole tool.
        // この提案を保存したら次回も同じ URL に効かなければならないので、ツール全体ではなく、
        // ダイアログが「記憶する」と表示しているホストを指定する。
        // 【補足】candidates[0] はホスト名。URL が解析できず候補が空なら `*`（ルール解析時に
        // ツールレベルの `WebFetch` 扱いになる）にフォールバックする。
        suggestions: [
          suggestAllow({ toolName, ruleContent: candidates[0] ?? '*' }),
        ],
      };
    },
  };
}
