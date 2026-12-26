# Mailflare integration review

**Keep Cmail on its current runtime and port fixes in groups.** A full merge is possible as a staged migration. At the reviewed tip it would conflict on 224 paths, shift mailbox creation to an external package and introduce 45 SQL files per dialect.

This review compares Cmail `789a013d` with [coworkinc/mailflare at 6bd59fee](https://github.com/coworkinc/mailflare/tree/6bd59fee315775aa9ff8c59474d6c45e390f45d8). Their common ancestor is `be89083e` (0.5.4). The [commit inventory](upstream-commits.csv) covers all 414 upstream commits, including 22 merges. It records the porting decision at that baseline and the specific behavior taken in this review separately.

## What can move independently

- **Already adapted.** Cmail `ffde8aed` and `682df55c` cite 20 upstream commits covering mail delivery, remote images, threading, domain access and routing rollback. Five of those contain significant additional work.
- **Selected in this review.** Cmail includes changes from 38 upstream commits in this pass. One overlaps the earlier set, giving 57 distinct commits with some code adapted across both passes. The CSV's `scope_in_this_review` column lists the changes to authentication, mailbox access, composer behavior, backup recovery, imports, DNS and D1 queries. A row may cover only a small part of a commit. For example, Cmail takes single-use challenge handling from `b90d61a3` while passkeys still require a schema upgrade.
- **Further candidates.** Evaluate IMAP import folder batching, UID matching, retry and folder decoding together (`b35b6bc4`, `e7d0292e`, `4e572de1`, `4452ad94`). Review draft visibility across reads, writes and moved messages as a group, including the ownership migration in `06309ad5`.

### Backports in this release

| Cmail commit | Scope |
| --- | --- |
| [efdc6e2e](https://github.com/MinhOmega/Cmail/commit/efdc6e2e) | Session origins, account recovery, import permissions, JMAP and storage keys |
| [eee9c879](https://github.com/MinhOmega/Cmail/commit/eee9c879) | Streaming backups, restore validation, recovery snapshots |
| [0c918fda](https://github.com/MinhOmega/Cmail/commit/0c918fda) | Composer, keyboard shortcuts, Safari avatar uploads, auto-reply and calendar attendees |
| [e88ead33](https://github.com/MinhOmega/Cmail/commit/e88ead33) | Mbox import and export, search filters and localized import warnings |
| [bbaaa258](https://github.com/MinhOmega/Cmail/commit/bbaaa258) | Bounded inbound processing, D1 batching, follow-ups and DNS checks |

The JMAP follow-up takes [437395af](https://github.com/coworkinc/mailflare/commit/437395af) and [ba6414de](https://github.com/coworkinc/mailflare/commit/ba6414de). The regression test verifies that 12 mailboxes produce queries of 5, 5 and 2 terms and that the final mailbox advances the sync state.

## Merge checkpoints

Each row measures an independent merge with the same Cmail baseline. Commits, changed files and new SQL files are cumulative. Conflicts count distinct paths reported by Git. A staged merge would need a fresh measurement after each resolution.

| Upstream | Version | Commits | Changed files | New SQL per dialect | Conflicting paths |
| --- | --- | ---: | ---: | ---: | ---: |
| `2fc18648` | 0.5.5 | 51 | 526 | 8 | 78 |
| `cb0b67e2` | 0.5.6 | 179 | 1,318 | 23 | 126 |
| `c31a9f8a` | 0.5.7 | 205 | 1,421 | 24 | 135 |
| `027a5c8d` | 0.5.8, before plugin merge | 321 | 1,766 | 40 | 158 |
| `e650082b` | 0.6.0, plugin host | 362 | 2,741 | 42 | 171 |
| `baf94cf1` | 0.6.0, external plugins | 369 | 2,268 | 42 | 212 |
| `c3a22921` | 0.6.1, provider plugins | 381 | 2,313 | 43 | 213 |
| `6bd59fee` | 0.6.5 | 414 | 2,468 | 45 | 224 |

## How to stage a full migration

1. **Rehearse through 0.5.8 on isolated bindings.** Start from a restorable Cmail backup. Preserve applied migrations. Upstream adds SQLite `0080–0124` and PostgreSQL/MySQL `0004–0048`. Cmail already uses `0004` in both server dialects. Allocate unused numbers, reconcile journals, triggers and backup groups, regenerate bundles and test both fresh installs and upgrades in all three dialects.
2. **Test the plugin transition separately.** [PR 593](https://github.com/coworkinc/mailflare/pull/593) introduces the host. At the tip, the build runs `db:bundle` to fetch and resolve [24 pinned plugins](https://github.com/coworkinc/mailflare/blob/6bd59fee315775aa9ff8c59474d6c45e390f45d8/mailflare.config.json). The [mailbox endpoint](https://github.com/coworkinc/mailflare/blob/6bd59fee315775aa9ff8c59474d6c45e390f45d8/src/app/api/mailboxes/route.ts) delegates to `app-email` 1.0.4. Review those external sources, verify a clean build and exercise D1, R2, mail delivery and mailbox retry/rollback before switching.
3. **Keep Cmail's production configuration.** Upstream defaults `CF_EMAIL_WORKER_NAME` to `mailflare`. Cmail sets `WORKER_NAME` to `cmail-app`. Preserve the Worker, zones, queues, service bindings, OTP extraction and PWA routes. Test all custom hosts, including `mail.annamlabs.com` and `mail.minhvo.site`, and a failed multi-zone mailbox creation. Keep deployments tied to the fork. Never dispatch `deploy-update.yml`, which replaces the tracked tree.

## Reading the inventory

The range is `git rev-list 789a013d..6bd59fee`. Checkpoints use `git merge-tree --write-tree --name-only -z`. For each non-merge commit, a binary diff against its parent was checked with `git apply --cached --check` on a temporary index at `789a013d`. Of 392 patches, 45 applied cleanly and 347 did not. This measures patch context only. Dependencies, tests and runtime compatibility require separate checks.

`Prior` and `Partial` refer to earlier Cmail adaptations. `Priority`, `Candidate` and `Adapt` guide review order and scope. `Schema`, `Dependent` and `Plugin` identify the main dependency. `Retain fork` keeps local policy or skips superseded work. `Merge` records integration changes. Paths and SQL numbers are relative to the first parent, including renames and branch-local numbering. The plugin flag marks the PR 593 range or direct plugin paths. Blank scope means no port recorded in this review.
