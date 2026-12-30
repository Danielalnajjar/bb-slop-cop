# 🚨 SlopCop

A [BB](https://github.com/ymichael/bb) plugin that automatically reviews pull requests.

Define **rules** — a name, a prompt, a repo, and some conditions — and SlopCop watches
GitHub for PRs that match, dispatches a BB agent to review them, and posts what the
agent found with the `gh` CLI. Rules are configurable from a side panel or from the CLI, so other
BB agents can set them up for you.

```
GitHub  ←(gh)—  watcher  →  rule matcher  →  dispatcher  →  BB agent
                   │                                          │
             plugin SQLite  ←—— verified runs ——  final message, which
                                                   SlopCop checks and posts
```

## Install

Requires BB ≥ 0.42.0 and an authenticated [`gh`](https://cli.github.com) on the machine
running the BB server.

```sh
bb plugin install git:https://github.com/SawyerHood/bb-slop-cop.git@main
```

## Numeric settings upgrade

`pollSeconds` is an integer ≥15 (default 60); `maxConcurrentReviews` is an
integer ≥1 (default 3). Before upgrading, read these settings through
`bb plugin config slopcop --json`. Canonical strings such as `"60"` and `"3"`
need no write: BB 0.42 reads them as numbers without rewriting storage.
Non-canonical strings must first be saved as canonical decimal strings under
the old plugin, preserving its effective `parseInt` value and defaults.
After upgrading, read back the numbers and verify `bb slopcop status` before
enabling reviews. Invalid stored numeric values stop settings-dependent work
until corrected through Settings or the CLI; the plugin never rewrites them.

### Review provisioning limit

`maxConcurrentProvisionsPerHost` is an integer ≥1 (default 4). When a host
reaches the limit, SlopCop saves additional reviews and retries eligible
reviews in queue order as provisioning finishes. This applies to manual and forced
reviews; any live check remains non-terminal while the review waits. The queue
survives plugin reloads.

This is separate from `maxConcurrentReviews`, which limits running reviews
from polling. A provision stops counting when the thread is ready to run, fails,
or is cancelled; it does not hold a slot for the whole review.

## Quick start

New rules start in **shadow mode**: they run the full review and store the body, but
post nothing. Read the result, then promote to live.

```sh
bb slopcop rules add \
  --name security-sweep \
  --repo owner/repo \
  --project my-project \
  --paths "src/auth/**,src/payments/**" \
  --prompt "Review the diff for auth and payment issues."

bb slopcop check security-sweep 482   # would it match? if not, exactly why not
bb slopcop dispatch security-sweep 482
bb slopcop show                       # the review it would have posted
bb slopcop rules edit security-sweep --live
```

To put all new review threads in one BB section, set its name or ID:

```sh
bb plugin config slopcop set defaultThreadSection "Automated reviews"
```

Clear the setting to create review threads without a section.

## Design notes

Three decisions do most of the work.

### The trust gate stops it running strangers' code

Before a review thread starts, SlopCop pins its inputs: the PR head, the merge
base, and, from Git in the review machine's checkout, the exact list of changed
files and the full patch. It attaches the patch, up to 2 MiB; the reviewer reads
a larger one from Git with the exact command it is given. Then it requests a
fresh BB `git-worktree` at the captured head. Managed repository setup runs
there, so input preparation requires **write access**. A review whose inputs
cannot be prepared is `incomplete` and starts no thread. The agent checks HEAD
and tracked-file cleanliness before reading its review inputs.
Whatever starts a review (a new commit, readiness, or a dispatch),
SlopCop confirms that the latest GitHub-verified head (a live review whose
check succeeded) is an ancestor and that the merge base that review used is an
ancestor of the current one, then merges the captured PR merge base into that
older head to construct a comparison tree. The attached patch compares that tree
with the new head. It excludes work imported from the base branch but includes
any PR-owned changes or merge resolutions. An empty range completes the check
without launching a reviewer unless the base changed and the rule has open
findings to re-check. A patch over 2 MiB is not attached: the reviewer
reads the same range with `git diff` in its pinned worktree, recomputing the
comparison tree from the two commits if it is absent. If SlopCop cannot compute
the incremental patch, it reviews the full pinned PR diff, as it does when no
earlier head was verified. A forced dispatch always reviews the full diff.
After a verified head, a run without an attached patch records why in its
`scope` note and the plugin log: `oversize`, `host_unavailable`, `missing_base`,
`git_error`, `history_changed`, `base_conflict`, `base_moved` or `forced`.
A failed input check returns plain
`Review incomplete: <reason>` and records an `incomplete` run, not a clean
summary. Missing head objects fail provisioning rather than falling back to the
owner's checkout. Setup hooks, include copying, and agent compliance remain limits;
this is not a hermetic input-integrity receipt.

GitHub's `authorAssociation` is the signal, and its naming is a trap: **`CONTRIBUTOR`
means "has had a commit merged before", not write access.** A literal "contributors
only" filter still runs on a drive-by who landed one typo fix a year ago. Only
`OWNER` / `MEMBER` / `COLLABORATOR` imply write access, so only those are trusted by
default. `--trust past_contributors` changes matching, but does not authorize managed
setup for other associations; forced dispatch does not bypass this preparation
boundary either. A `--trust anyone` rule reviews nothing at all: see
[Rules for any author](#rules-for-any-author).

Note that BB's permission modes are `full`, `auto`, and `accept-edits` — **none is
read-only**. There is no "run the agent sandboxed" option, so the trust gate is the
real protection rather than one layer of several.

### Rules for any author

A rule with `--trust anyone` can be saved, but it never starts a review on a
review machine: not from polling, not with `--force`, not as a commit review, and
in no permission mode, `accept-edits` included. Its runs are recorded as `skipped`
with the reason. An agent that reads a stranger's code can be told by that code to
run commands, and a review machine holds the owner's files, logins and network.

Such a review needs an isolated virtual machine, which SlopCop cannot start yet.
Before the block in `lib/matcher.ts` (`needsIsolation`) is lifted, the runner must
provide all of these:

- a fresh VM for each review, destroyed on every exit: finished, failed, timed out
  or cancelled;
- no secrets: no GitHub token, provider login, SSH agent or API key inside it;
- no access to a host Mac: no shared folder, no socket, no route to it or the
  private network;
- no `git push` and no GitHub write: the VM receives the prepared source and patch
  as files and returns only the reviewer's final message, which SlopCop treats as
  untrusted text;
- no general network. Model traffic goes through a separate relay outside the VM
  that holds the credential, reaches only the model provider, and has its own
  limits;
- preparation on the trusted side that never runs the submitted repository's setup
  hooks, Git hooks or filters.

### Nobody is asked, and nothing runs for hours

A review thread has no person watching it. SlopCop refuses every approval request
and cancels every question as soon as a review thread or one of its subagents
raises it, and every 15 seconds looks for any it was not told about. The refusal
goes back to the agent, which must read the same evidence another way. If it did,
its final message says so in the first line, which SlopCop removes; if that line is
missing, the review is `incomplete`. A request SlopCop cannot refuse ends the
review the same way.

A review has 15 minutes from its start, including retries, a format repair and a
finder-verifier's second stage. Time spent queued does not count. At the deadline
SlopCop records `incomplete`, completes the check, and stops and archives the
thread and stops its subagents. A thread that finished in time gets up to two more
minutes for its result to be read and posted.

An `incomplete` review never counts as a review of that head: it does not
deduplicate a later one, is not a baseline for an incremental review, and its check
conclusion is `cancelled`.

### Comments are identifiable, and verified against GitHub

Every posted body carries a visible header so humans know it is a bot and which rule
wrote it, plus a hidden marker so SlopCop can find its own comments later:

```markdown
🚨 `slopcop/security-sweep` — this compare is unauthenticated

<!-- slopcop:rule=security-sweep run=run_01J7X sha=a1b2c3d kind=inline -->
```

Only SlopCop publishes a review. The agent is told not to write to GitHub, which is an
instruction and not a sandbox. Its final message is its whole result: line
findings under `### Findings to post inline`, findings on lines outside the PR
diff under `### Findings outside the PR diff`, and the marker. Before posting,
SlopCop reads the PR again: if its head or merge base moved during the review, it
posts nothing and the run is `incomplete`. Otherwise it posts each line finding as
its own comment at the reviewed head, moves any that GitHub cannot anchor into the
off-diff list, and posts one Conversation comment (`kind=summary`) for off-diff
findings or a clean result. A publish interrupted by a restart continues without
posting a comment twice. A message without the marker, or with a line finding that
has no readable location, is `incomplete`. Later reviews receive the rule's prior
inline comments so they do not open duplicate threads.

When the review thread finishes, SlopCop **does not trust the agent's transcript**. It
polls GitHub's three separate comment surfaces (issue comments, inline review comments,
review bodies) and matches on the marker. A run whose comments do not appear there
is reported as `no_comment`, not as a success. If the header is present but the marker
is missing, the comment is still attributed, and flagged as prompt drift. Every rule
posts from the same account, so a body whose marker names a different rule, or that
has no marker and whose header names another rule on the repo, is never counted as this
run's. For the same reason, two rules cannot share a name. A body whose marker names
another run SlopCop recorded, such as this rule's review of an earlier or later head,
belongs to that run.

### Shadow mode makes a prompt change safe to test

A rule's prompt is the whole product, and prompts drift. Shadow mode runs the real
review against a real PR and stores the exact body it would have posted, so a prompt
change can be dry-run before it is ever visible to your team.

## Running under a bot identity

By default SlopCop reads and posts as whoever `gh` is logged in as — you. Point the
`botGhPath` setting at a wrapper that exports a bot `GH_TOKEN` and execs `gh`, and the
poller, the verifier, and every comment SlopCop posts switch to that identity. Your own
`gh` login is untouched, because the token never leaves the wrapper's process tree.
Review agents never use the wrapper, and review machines do not need it.

`scripts/slopcop-gh` is that wrapper for a GitHub App. It mints an installation token,
caches it in `~/.slopcop/token.cache.json` until ten minutes before expiry, and execs
`gh`. Any wrapper works; the plugin only cares that the command behaves like `gh`.

On the GitHub side. Own the app at the organization, not at a personal account —
an app owned by a person dies with that person's access:

1. Open `https://github.com/organizations/<org>/settings/apps/new`.
2. Clear the **Webhook → Active** checkbox. SlopCop polls, so it needs no webhook.
3. Grant repository permissions: Pull requests **Read and write**, Contents
   **Read-only**, Metadata **Read-only**, Checks **Read and write**. Checks is
   what puts a `SlopCop` row in the PR merge-box next to CI. Live reviews
   still post comments if the app lacks it; the check is simply omitted. The
   GitHub App avatar is what shows on that row — use the plugin icon, or
   whatever identity the bot should have.
4. Create the app. Record the App ID. Generate a private key and save the `.pem` file.
5. Install the app on every repo a rule watches. The poller reads through the same
   identity, so a missing installation fails the poll for that repo.
6. Record the installation ID from the install URL.

`gh` cannot create or install an app — neither action has a REST endpoint that a user
token can call. It can do everything after that, because `gh api` respects an explicit
`-H Authorization`:

```sh
gh api -H "Authorization: Bearer $JWT" /orgs/<org>/installation --jq .id
```

To skip the permissions form, use the [app manifest flow][manifest] instead of step 1.
You approve one browser page, then `gh api -X POST /app-manifests/$CODE/conversions`
returns the App ID and the private key in its response body.

[manifest]: https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest

On this machine:

```sh
mkdir -p ~/.slopcop && chmod 700 ~/.slopcop
mv ~/Downloads/slopcop.*.private-key.pem ~/.slopcop/slopcop.private-key.pem
chmod 600 ~/.slopcop/slopcop.private-key.pem
cat > ~/.slopcop/app.json <<'JSON'
{ "appId": "123456", "installationId": "78901234",
  "privateKeyPath": "~/.slopcop/slopcop.private-key.pem" }
JSON
cp scripts/slopcop-gh ~/.slopcop/slopcop-gh
~/.slopcop/slopcop-gh slopcop-login       # expect "<app-slug>[bot]"
```

An installation token is not a user, so `gh api user` returns 403 under the wrapper.
GitHub publishes no whoami for such a token. `slopcop-login` derives the bot login from
the app slug instead, and `authenticatedLogin()` falls back to it. Without that, the
account guard in `verifyLive` would disarm and count anyone's comment as possibly ours.

Then set `botGhPath` to `~/.slopcop/slopcop-gh` and check `bb slopcop status`.

Two consequences worth knowing:

- Comments post as `your-app[bot]`, so `--request-changes` now works on your own PRs.
  GitHub blocks that only when the reviewer is the PR author.
- On the machine that runs the plugin, an agent runs as your Unix user, so it can read
  the key if it tries. Pin review rules to another machine, or keep the key under a
  separate OS user.

## Commands

| | |
|---|---|
| `bb slopcop rules` | List rules |
| `bb slopcop rules add\|edit <rule>` | Create or update (see flags below) |
| `bb slopcop rules enable\|disable\|rm <rule>` | Toggle or delete |
| `bb slopcop check <rule> <pr> [--include-draft]` | Dry run — match, or the exact reason it did not |
| `bb slopcop dispatch <rule> <pr> [--force] [--include-draft] [--head <sha>]` | Run now; with `--head`, wait up to 60 seconds for GitHub to report that exact commit or refuse without creating a run. `--include-draft` lifts only the draft gate; trust and conditions still apply. |
| `bb slopcop runs [--rule <r>] [--limit N]` | Recent runs |
| `bb slopcop runs cancel <run-id>` | Cancel an unfinished run and stop its review thread if it started |
| `bb slopcop show [run-id]` | A run and the review body it produced |
| `bb slopcop verify [run-id]` | Re-check a finished live run against GitHub and complete its merge-box check (not a cancelled or incomplete one: a verdict would dedupe the PR away from its re-review) |
| `bb slopcop status` | gh auth, watched repos, poll interval |
| `bb slopcop commit-review start\|show\|cancel\|list` | Review an exact commit candidate with no pull request — see [Commit reviews](#commit-reviews) |

Plugin settings: `defaultThreadSection` accepts a BB thread section name or ID.
SlopCop fails a run with a clear error if that section no longer exists. `botGhPath`
switches every GitHub call to a bot identity — see above.

Rule flags: `--name --repo --project --machine --provider --model --reasoning --permission
--prompt --paths --base --label --skip-label --trust --dedupe --trigger --settle-minutes
--fallback --live --shadow --disabled --hidden --visible`. `--machine <host id|name>` pins the
BB machine the rule's review worktrees run on. Add `--json` to any command.

`check` explains the rule match and reports whether the head is waiting to settle
or a previous head was skipped or cancelled because it was superseded.

## Rules

| Field | Meaning |
|---|---|
| `repo` | One `owner/repo` per rule |
| `triggers` | `ready_for_review`, `new_commits` |
| `conditions` | Changed paths, base branch, labels, author, title regex, diff size — ANDed |
| `authorTrust` | `write_access` (default), `past_contributors`, `anyone` (saved, but [never runs](#rules-for-any-author)) |
| `mode` | `shadow` (default) or `live` |
| `dedupe` | `once_per_pr` (default) or `once_per_head_sha` |
| `settleMinutes` | Whole minutes a head must stay unchanged before a `new_commits` review; defaults to `0` (no wait) |
| `visibility` | `visible` (default) or `hidden` review threads |
| `fallback` | The [second reviewer](#a-second-reviewer); none by default |

### A second reviewer

`bb slopcop rules edit <rule> --fallback "<provider> <model> <reasoning> [machine]"`
names a reviewer that takes a review over, once, when the rule's own reviewer
gives no verdict. `--fallback none` removes it. It keeps the rule's prompt and
permission mode, and without a machine it runs on the rule's. It needs a
checkout of the project on its machine. Choose another provider and another
machine, so that one outage cannot stop both.

It takes over when the first reviewer:

- has not started its first turn 90 seconds after its thread was created, or its
  machine could not prepare the review;
- worked for 15 minutes, counted from its first turn;
- failed, or ended without a result SlopCop can use.

The first thread is stopped and nothing it says later counts, so a review still
has one ID and one result. The second reviewer gets the same prompt and
attachments and its own 15 minutes; if it was the verifier that failed, only the
verifier runs again. The last reviewer a review has may wait five minutes for
its first turn. When it gives no verdict either, the review is `incomplete` and
its detail says what each one met. A cancel ends the review at once. A review
with two reviewers can take about 40 minutes, so a caller should wait 45.

Changing `fallback` does not change the rule's policy: earlier commit verdicts
still carry.

For example, `bb slopcop rules edit security-sweep --settle-minutes 3` sets a
three-minute window. SlopCop measures it from the first poll that observes the
push. A different head restarts the wait; the old head is recorded as skipped
and is never dispatched. The wait survives a plugin reload. A live rule opens
a queued GitHub check while waiting and updates that check on dispatch.
`ready_for_review` and explicit `bb slopcop dispatch` do not wait; normal
matching and deduplication still apply.

When a newer head is admitted, SlopCop cancels and stops any unfinished reviews
of older heads for the same rule and PR. It completes superseded live checks
with the replacement SHA in the summary. Finished reviews and other rules'
reviews are untouched.

### Run statuses

`shadowed` · `commented` · `commented_partial` / `commented_unmarked` /
`commented_unattributed` (posted, attribution degraded) · `no_comment` (finished
without posting) · `no_pr_changes` (the pinned PR-owned patch was empty; no
thread dispatched) · `waiting` (head is settling or waiting for capacity after
settling) · `skipped` (not dispatched, e.g. blocked by the trust gate or
superseded while waiting) ·
`incomplete` (required evidence was missing: inputs could not be prepared or
read, a request was refused, the 15 minutes ran out, the head or base moved, or
the final message was unusable) ·
`cancelled` (the thread ended, errored, was retired, or was cancelled before
the review reached a verdict) · `failed` (the review ran and its own result or
posting failed).

`cancelled` and `failed` are kept apart because the merge box reads them
differently: `failed` puts a red `failure` on the head SHA, so it is reserved
for a review that produced something and then failed. A thread that errors
reached no verdict, whether SlopCop saw the event live or reconciled it on
start, so it completes its check as `cancelled` — and a cancelled run never
dedupes away a later re-review of the same PR.

Review admission is atomic in SQLite for polling, panel dispatch, and CLI
dispatch. Under `once_per_head_sha`, each head is reviewed once: a review of a
head in the same mode, or a GitHub-verified one in any mode, covers every later
attempt on that head, whether it came from a new commit, readiness, or a
dispatch, and whatever its scope or draft state. A draft-time dispatch is that
head's review, so marking the PR ready on the same head does not review it
again. Under `once_per_pr`, any run counts as the PR's one review. A duplicate
attempt records a `skipped` run naming the winner; it never starts a second
thread.
`--force` (or panel dispatch with `force`) bypasses dedupe as well as the rule
matcher. Cancelled, incomplete and failed runs do not prevent a later attempt.

Thread lifecycle events are process-local, so a review thread that ended while
the plugin was not loaded has no event left to fire. The watcher reconciles
against BB once on start: a thread that errored, or was archived or deleted
mid-review, cancels its run with the reason recorded, and an idle one is
verified as if it had just finished. A run whose thread BB can no longer
describe stays open for `runs cancel`, which cancels it with "cancelled by
operator" and stops the thread. Cancelling an already-finished run is refused.

### Baseline tags and fixed findings

The reviewer compares the same failure path at the pinned merge base and
head before proposing a `Pre-existing` tag. SlopCop checks the cited base
line before posting the tag. The comment includes the commit, path, line and
why the PR did not introduce or worsen the defect. Money, access, deletion
and privacy findings still appear in the blocking output. The commit-review
CLI used by local landing checks the same evidence against the candidate's
pinned base; an unverified tag cannot pass that review.

A follow-up review re-checks earlier findings, even if the current patch
does not touch their anchor. If the reviewer identifies the changed code that
prevents the failure, SlopCop edits its own verified inline comment to
`Fixed in <commit>` and keeps the reason in the follow-up summary. This does
not change GitHub's Resolve conversation state or require source-write access.
Moving a line is not evidence of a fix. A stale head, uncertain evidence, or
denied edit leaves the finding open. Shadow runs never edit GitHub.

## Development

```sh
pnpm install --frozen-lockfile
pnpm check        # types, tests, plugin contract, and bundle build
bb plugin install .
bb plugin dev      # rebuild + reload on save
```

`dist/` is generated and ignored, not a source artifact. `pnpm build` writes
it for local development; BB also builds path and Git-source plugins from source.
Do not commit bundles: a consumer build can produce different bytes and leave a
tracked change that prevents the consumer clone's fast-forward updater from running.

The interesting logic is pure and unit-tested: `lib/matcher.ts` (globs, trust gate,
trigger edges), `lib/marker.ts` (header/marker attribution), `lib/verify.ts` (the two
verification modes). `server.ts` is mostly wiring.

Two things worth knowing before changing storage or GitHub reads:

- **Migrations are keyed by statement index.** `MIGRATIONS` in `lib/db.ts` is strictly
  append-only — an inserted statement inherits an already-applied index and is silently
  skipped.
- **`gh pr list --json` has no `authorAssociation` field.** It only exists in the REST
  API, which is why all PR reads go through `gh api`.

## Commit reviews

A caller that lands commits without a pull request, such as a landing command,
can ask a rule to review one exact candidate and read back a verdict. It reuses
the rule's agent configuration and prompt and posts nothing: no comment, no
Check, no run row, and no dedupe against the rule's PR reviews.

```sh
bb slopcop commit-review start <rule> --head <sha> --base <sha> --branch <branch> \
  --change-key <key> [--patch-id <id>] [--test-growth <text>] --json
bb slopcop commit-review show <id> --wait 120 --json   # repeat until status is not running
bb slopcop commit-review cancel <id>
bb slopcop commit-review list [--limit N]
```

`start` refuses (exit 1, reason on stderr) before any thread starts unless:

- both SHAs are full 40-character lowercase SHAs, and every flag has a value;
- the rule is enabled and has an agent configuration on an existing machine
  with a checkout of the project;
- the branch exists in the rule's repository with its tip at `--head`;
- on the review machine, in that checkout, whose `origin` must be the rule's
  repository: head and base are present or fetch from `origin` by SHA, `--base`
  is an ancestor of `--head`, and the range changes at least one path;
- the checkout has no Git replacement refs (`refs/replace/`), which the review
  worktree shares and which would show other contents there;
- no other commit review for the same rule and `--change-key` is running;
- no changed path has a control character, quote, backslash, backtick, invalid
  UTF-8 or leading or trailing whitespace, so the reviewer can list every path
  verbatim.

The review machine, not the reviewer, lists the changed paths and produces the
patch. Every comparison, on the machine and in the reviewer's commands, uses
`--no-renames --no-ext-diff --no-textconv --ignore-submodules=none`, so a
user's diff config cannot hide a path (a submodule update, for example) from
one side only. The worktree is
created at the head commit itself, so a later push to the branch does not
change what is reviewed. The branch is still required: only a push with write
access can create it, so a commit that exists only in a fork cannot be
reviewed.

The patch is attached to the review thread when it is 2 MiB or smaller
(`diffDelivery: "attached"`). A larger patch is not attached; the reviewer is
told to read it from Git in parts (`diffDelivery: "worktree"`).

### Test-growth advisory

`--test-growth` is one optional argument of at most 6144 UTF-8 bytes: the lines
`Base: <sha>`, `Head: <sha>` and `Tree: <sha>` (lowercase, 40 hex), then the text.
A landing command passes the exact `--base`, the exact `--head` and that head's
tree. For a `finder-verifier` rule's `full` review, the host reads `<head>^{tree}`
and, only when all three match, appends the text to the pre-pack attachment as a
final `## Land test-growth advisory` section, in a code fence, as read-only data.
Anything else (missing, oversize, a bad header, a different base, head or tree, a
single-pipeline rule, a `follow-up` or `carried` review) adds nothing and fails
nothing. The text is not stored, not part of the policy hash, verdict reuse or
carry lookups, and not in any prompt text.

### One full review per change

`--change-key` names the change across its candidates, and only one review
per rule and key runs at a time, so the earlier verdict a candidate is compared
with cannot change underneath it. A landing command passes
the branch it was given, because a squashed candidate's patch id changes with
every fix. `--patch-id` is only recorded and returned. `start` compares the
candidate with the latest `pass` or `findings` verdict for the same rule and
key, given under the same prompt and agent request; after the rule's prompt or
agent changes, the next candidate gets a full review (editing a rule with
active priors prints a warning). Before running Git preparation, `start` also
checks across change keys for a terminal `pass` or `findings` verdict with the
exact same `(rule, repo, policy, baseSha, headSha)` and carries it directly.
Otherwise preparation runs on the review machine, in the project checkout the
worktree comes from, fetching the earlier candidate from `origin` if needed: it
replays the earlier candidate's change onto the new base
(`git merge-tree --write-tree -z --name-only --merge-base <old base> <new base> <old head>`).
On a clean replay, the new candidate's difference from that tree is the fix; on
a base-merge conflict, SlopCop keeps the prior verdict and scopes the follow-up
to the conflicted paths (diffed against the new base) plus non-conflicted paths
modified or reverted since the replay tree, provided all affected paths lie
within the branch diffs and the scoped delta fits the follow-up caps.

| Comparison | `mode` | What happens |
|---|---|---|
| Same `(rule, repo, policy, base, head)` on any change key, or empty fix on a clean replay | `carried` | No thread. The earlier verdict, its open must-fix findings and its body are recorded on this head and base, with `scopeNote` naming the review it was carried from. |
| No earlier verdict for the key | `full` | Full review of `base..head` |
| Clean fix changes ≤200 non-test lines, or ≤600 non-test lines covering ≤40% of branch files (no binary files) | `follow-up` | The reviewer marks every earlier open must-fix finding `resolved` or `open` and checks only the fix, at the rule's follow-up bar. |
| Conflict-scoped fix covering ≤40% of branch files and ≤600 non-test lines (no binary or unmapped paths) | `follow-up` | The reviewer settles earlier findings and checks only the conflicted files against the new base plus newly modified/reverted fix files, with `scopeNote` set to `conflict_scoped: ...`. |
| A larger or binary fix, an oversized/structural replay conflict, an earlier base not an ancestor of the new base, a missing prior commit, or an unlistable fix path | `full` | Full review of `base..head`, with the reason in `scopeNote`. The reviewer still settles earlier open must-fix findings. |

The cutoff excludes files named `*.test.*` or `*.spec.*`, and files under
`test/`, `tests/`, `__tests__/`, or `e2e/` at any depth. Those files still
belong to the review and its patch.

When a review has an earlier verdict, its marker names the prior review.
An incremental follow-up also names the replay tree, which the reviewer must
reproduce. In incremental follow-ups (clean or conflict-scoped), cleanly merged
files outside the follow-up scope are not re-audited for interactions with new
base commits; SlopCop's incremental PR reviews have the same limit.

### Result

The reviewer gets the rule's prompt verbatim inside a wrapper. The wrapper
requires the worktree to be at `--head` and clean, requires
`git diff --name-only --no-renames` to print the scoped paths SlopCop listed
(the range, clean fix, or conflict-scoped union), and replaces posting with a
result contract. The final message must contain:

- `SlopCop commit verdict: pass|findings` before the first section (harmless,
  bounded plain-text preamble or whitespace around it is tolerated);
- when there is a prior review, `## Earlier findings`;
- `## Must-fix findings` (bullets, or only `None.`);
- optional `## Notes` (bullets, or only `None.`);
- `## Reviewed files`;
- a last line that is exactly
  `<!-- slopcop-commit:run=… head=… base=… [prior=…] [tree=…] verdict=… -->`.

Any unexpected heading outside a code fence, conflicting verdict or blocking
language in a preamble, an unclosed fence, prose where bullets are required, a
repeated or unknown marker field, or text after the marker fails strict
parsing. Only when the completed response already carries a valid matching
marker, consistent verdict, no `Review incomplete:`, and full `## Reviewed files`
coverage does SlopCop send at most one short format-repair turn on the same
thread (locking any `findings` verdict so repair cannot downgrade it to `pass`)
before recording `incomplete`.

`show --json` reports `status`: `running`, `pass`, `findings` or
`incomplete`. `verdict` is `pass` or `findings` only when all of these hold:

- the final message's marker matches this run;
- the verdict line, the marker and the open must-fix findings agree;
- every earlier finding is settled exactly once;
- the reviewed-files list is exactly the expected paths.

Anything else is `incomplete`, with the reason in `detail`: a failed input
check, a missing or malformed result, a path not listed, a failed, archived or
deleted thread, a thread that never started, a refused request the reviewer did not
read around, the 15-minute deadline, or a cancel. A rule with a
[second reviewer](#a-second-reviewer) tries that one first, except after a
cancel; `firstReviewer` then says what the first one met. The first terminal
status wins, so a late pass never overwrites a cancel.

A follow-up settles each earlier finding as `- <id> — resolved — <reason>` or
`- <id> — open — <reason>`; a missing reason or a state that is not exactly
`resolved` or `open` makes the result `incomplete`.

`findings` lists `{id, severity, state, path, title, text, raisedIn}`.
SlopCop assigns IDs: `<review id>.F<n>` for must-fix findings and
`<review id>.N<n>` for notes. An earlier finding keeps its ID through every
follow-up and carry until a follow-up resolves it. `openMustFix` lists the
open must-fix IDs, so a caller's override can name exactly what it waives. It
is `null` unless `status` is `pass` or `findings`: an incomplete review has no
verdict to override.
Notes never make a verdict `findings`.

A caller lands only on `status == "pass"` with matching `headSha` and
`baseSha`, or on its own override of every ID in `openMustFix`. `provider` is
the review thread's provider. `model` is the rule's model, or the fallback
model BB recorded (`modelSource: "fallback"`), and is null when the thread ran
on another provider.

Every 15 seconds, independently of GitHub and the PR watcher, SlopCop reads
the thread of every running commit review and records the verdict of one that
ended without an event reaching it: a thread archived or deleted before its ID
was bound, or one that finished while the plugin was not loaded. A start
interrupted before binding its thread, including by a plugin reload during
spawn, is matched to the thread by title, or recorded `incomplete` after two
minutes with no thread. Cancelling such a review stops the matched thread too. After five failed reads
of a thread or its output in a row, the review is `incomplete`.

SlopCop proves what the reviewer was given (the exact patch it produced, or the
exact Git command for a larger one) and that the reviewer listed every changed
path. It cannot prove the reviewer read every hunk; that is the trust placed in
the rule's agent, as for PR reviews.

## Deterministic check gates

Alongside agent review rules, SlopCop can evaluate deterministic shell commands
against each open non-draft pull request's exact head commit and post a separate
GitHub Check Run (`success` on exit 0, `failure` on nonzero exit) using the same
GitHub App identity — consuming zero hosted CI minutes.

```sh
bb slopcop gates add \
  --name startup-load \
  --repo owner/repo \
  --repo-dir ~/code/repo \
  --command 'python3 -B tools/check-startup-sizes.py --base-ref "$SLOPCOP_BASE_SHA"' \
  --live

bb slopcop gates
bb slopcop gates run startup-load 482 --include-draft
bb slopcop gates runs --gate startup-load
```

Each gate run verifies `authorTrust` (`write_access` by default), fetches
`+refs/pull/<pr>/head` and `+refs/heads/<base>` into temporary refs inside
`--repo-dir` without modifying its checked-out branch or working tree, verifies
the fetched commit matches `headRefOid`, runs `--command` in a detached temporary
worktree with `SLOPCOP_REPO`, `SLOPCOP_PR_NUMBER`, `SLOPCOP_HEAD_SHA`,
`SLOPCOP_BASE_REF`, `SLOPCOP_BASE_SHA`, and `SLOPCOP_REPO_DIR` set, and removes
the temporary worktree and refs on completion.

## License

MIT
