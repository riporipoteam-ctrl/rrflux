# ADMIN_TOKEN — audit finding and rotation runbook

Date: 2026-12-23. Scope: `vm-server/` in the rrflux repo.
No credential value is recorded in this file, on purpose. Never add one.

## What was flagged

A scanner/audit flagged the `ADMIN_TOKEN` comment on line 7 of
`vm-server/start.sh` as an admin credential in git history.

History of that line (all 2026-12-23):

- `4bfc263` — vm-server parity commit: comment introduced.
- `abbd5fd` — launcher v1.1.81 commit: same comment carried onto the
  line that became `origin/main` (`ad99ec0`), so it is in the pushed tree.
- `0f2ba38` — local `vm-server-operation` branch: comment already reworded
  to say the value belongs in the console only, but that branch is not
  merged into `origin/main`, so the flagged wording stayed live.

## What the flagged text actually is

Verified by shape, without reproducing it here: the text inside the angle
brackets on that line is a 6-character lowercase English placeholder word,
followed by a parenthetical explaining the variable is optional and that
leaving it unset disables announcement admin. It is not a generated token:
no digits, no mixed case, no symbols, and the same word appears in hundreds
of unrelated files in this repo (for example GitHub Actions secret
references). Treat the finding as a false positive for a leaked credential,
but a real documentation hazard: a placeholder that looks like an
assignment invites someone to paste a real value next to it, and invites a
future operator to set the host variable to the placeholder word itself.

This change removes the assignment-shaped placeholder from the current tree
and replaces it with an explicit "console / secure entry only" instruction.

## Is a credential still used anywhere?

Checked on `origin/main` (`ad99ec0`), whole tree, every `ADMIN_TOKEN`
mention (7 total):

- `vm-server/server.mjs` reads the token only from the environment
  (`process.env.ADMIN_TOKEN`, empty-string default). There is no hardcoded
  fallback value in code.
- If the variable is unset, the admin announcement endpoints return
  `503 admin_disabled`. If set, requests must present it as a Bearer token;
  comparison is constant-time (`crypto.timingSafeEqual`).
- `vm-server/test.mjs` injects its own test-only token through the test
  harness environment. It is not a production credential and is never read
  by `server.mjs` outside tests.
- `vm-server/README.md` and the old `start.sh` comment only named the
  variable. No workflow, Dockerfile, `railway.toml`, backup or watchdog
  script sets or contains a value.
- Deployment state per `vm-server/README.md` / `PUBLIC-ROUTE.md`
  (2026-12-23): the server is localhost-only on the VM, Tailscale Funnel is
  not connected, and the Altare route is blocked on a phone-number gate.
  No `server.mjs` process was running on the VM at audit time, and
  `ADMIN_TOKEN` was not present in the audit shell environment.

Conclusion: no committed credential is in use. The only way a real token
exists is if someone set `ADMIN_TOKEN` in a host console (Altare, Railway,
or a local shell profile) outside this repo. That cannot be seen from git
and must be confirmed by Ripoyt in the console.

## The one case that would make this urgent

If the host variable was ever set to the literal placeholder word from the
old comment (copy-paste setup), then the admin token is effectively public
to anyone who can read this repo, and it must be rotated immediately using
the steps below. Same if a real value was ever pasted into chat, a commit,
an issue, or a screenshot.

## Rotation steps (Ripoyt / secure entry only)

These steps need Ripoyt, because the new value must be generated and stored
through secure entry and typed only into the host console. Nobody should
paste it into chat, this repo, or a shell command that gets logged.

1. Confirm current state in the host console (Altare / Railway / wherever
   vm-server actually runs; if it runs nowhere yet, skip to step 5):
   is `ADMIN_TOKEN` set at all? Do not copy the current value anywhere.
   - Not set: announcement admin is disabled, nothing to rotate. Done,
     unless admin announcements are wanted (then continue).
   - Set to the old placeholder word, or set to anything that has ever
     appeared in chat/repo/screenshots: rotate now (continue).
   - Set to a unique random value that only ever lived in the console and
     secure entry: no rotation required by this finding.
2. Generate a new token in secure entry / a password manager:
   at least 32 random characters. Store it there under a clear name
   (for example "Flux vm-server ADMIN_TOKEN") before touching the host.
3. In the host console only, replace the `ADMIN_TOKEN` environment
   variable with the new value from secure entry. Do not edit `start.sh`,
   the Dockerfile, or any repo file to carry it.
4. Restart / redeploy vm-server so the new environment is picked up
   (`server.mjs` reads the variable once at startup).
5. If vm-server is not deployed yet: when it is first deployed, set
   `ADMIN_TOKEN` from secure entry in the console at that time, or leave
   it unset to keep announcement admin disabled. Never use the old
   placeholder word as the value.
6. Update any legitimate caller (announcement tooling) through secure
   entry so it presents the new Bearer token. Search callers by the
   variable name `ADMIN_TOKEN`, never by pasting the old value around.
7. Verify, without printing the token anywhere:
   - request to the admin announcement list endpoint with no token
     returns `401` (or `503 admin_disabled` if intentionally unset);
   - the same request with the new token from secure entry succeeds;
   - the same request with the old value (only if it was ever a real one)
     returns `401`.
8. Delete the old value from secure entry / password manager once the new
   one is verified, so only one live copy exists.

## Git history: rewrite or not?

No history rewrite is recommended for this finding. The flagged text is a
placeholder word, not a credential; rewriting history would force-push
`main`, break every existing worktree/branch based on it, and remove
nothing sensitive. The fix that matters is the current-tree wording change
plus the console check above.

Rewrite history (for example `git filter-repo`) and force-push only if
Ripoyt confirms a real token value was committed at some point. In that
case rotation (steps above) comes first, because a rewritten repo does not
un-leak a value anyone already cloned.

## Standing rules

- `ADMIN_TOKEN` lives only in secure entry and the host console env.
- Never commit it, paste it in chat, or put it in `start.sh`, docs,
  screenshots, or shell history.
- Unset is a safe state: announcement admin stays disabled.
- Any future scanner flag on this variable gets checked by shape first
  (placeholder vs. generated token) before anyone rotates or rewrites.
