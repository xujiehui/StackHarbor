# Cross-platform controlled execution design

Status: adapters and native helper implemented; native Windows/Linux acceptance
remains pending. Cross-compilation and macOS tests are not native acceptance.

## Preserve existing behavior

Keep the existing macOS Seatbelt profiles, CLI authentication preparation, role
JSON protocol, authorization rechecks, and data schema. Add platform adapters at
the existing process and storage boundaries instead of replacing the task engine.
Do not relax macOS rules to make other-platform tests pass.

## Linux backend

Use the system `bubblewrap` executable, with feature detection and an actual
isolation probe before protected execution. The user installs prerequisites;
the application does not invoke a package manager or change kernel policy.

Use the pinned Anthropic sandbox runtime for Linux namespace, network-proxy, and
seccomp setup rather than keeping the host network namespace. Override its shared
convenience write directories, require seccomp, and add private IPC/UTS namespaces.

Use a read-only filesystem view, private process/IPC/user namespaces, no retained
capabilities, a private `/proc` and `/dev`, and explicit writable mounts. Hide
host profile/configuration and source-project paths from model-only roles.
Do not expose host D-Bus, SSH-agent, or desktop sockets. Descendants inherit the
same restrictions, and the sandbox dies with its owning runner.

Read-only bind mounts alone are not sufficient isolation: they can expose host
sockets or writable hard-link aliases. Explicitly address those cases in the
policy builder and negative native tests. Reject unsupported namespaces or mount
policies rather than silently using a weaker command.

## Windows backend

Bundle an architecture-matched native helper, separate from the AgentHub Go
backend. Use AppContainer/low-privilege process capabilities and a Job Object;
`taskkill` alone is lifecycle handling, not a sandbox.

Create the protected child suspended, apply its capability policy and a
non-breakaway kill-on-close Job Object, and only then resume it. Use a unique
security identity for independent runs. Limit inherited handles to explicit
stdin/stdout/stderr pipes. No administrator elevation or WSL fallback.

Temporary profiles and approved runtime paths receive only the required rights;
untrusted children must not gain ACL/owner modification rights. Resolve native
executables and npm shims without interpolating untrusted prompts into a shell.
Keep source configuration and project paths inaccessible to model-only roles.

AppContainer network access, loopback services, TLS/runtime requirements,
filesystem aliases, and overlapping parallel runs require native tests. Unsupported
network or runtime configurations must be reported, not bypassed. API design and
compilation alone do not establish that this backend is usable or secure.

## Private Windows storage

Check current-user ownership, protected DACLs, reparse points, hard links, and
file identity using native handles, not `mode === 0600` or localized command
output. Keep directory/file handles pinned through each operation so path
replacement cannot redirect a write.

For atomic Windows replacement, the existing destination read handle shares
DELETE but not WRITE; ancestor/directory anchors and the private operation lock
remain fixed. Recheck destination identity and bytes immediately before the
write-through atomic move. This boundary does not claim to defeat an unrelated
malicious host process already acting as the same user.

Implement private reads and compare-and-swap replacement in the helper. Preserve
exclusive locks, revision conflicts, atomic replacement, and explicit uncertainty
after a committed replacement. Do not chmod an existing user profile, reset its
ACL recursively, or silently repair unsafe pre-existing storage.

## Restricted team Git on Windows and Linux

Do not grant the shared repository metadata directory writable access.

1. Validate the existing managed worktree, target branch, command arguments, and
   repository identities using host-only checks.
2. Acquire an operation lock and snapshot the relevant original metadata.
3. Build private Git metadata, with the original object database available only
   as a read-only alternate. Only the selected task worktree and temporary
   metadata are writable inside the sandbox.
4. Execute Git and its normal hooks inside that sandbox. Do not skip hooks or
   import hook/configuration changes into the host repository.
5. On success, recheck authorization, identities, and expected original state.
   Validate new loose objects, task references, and the explicit worktree
   metadata allowlist. Reject links, unsafe paths, unexpected references, or
   invalid content before publishing.
6. Publish only validated new objects and the approved task's reference/index/
   merge metadata using exclusive locks and compare-and-swap checks. Never
   overwrite existing objects, unrelated refs, source files, hooks, or config.

Windows ACL updates can change ChangeTime. A private nonce-bound native receipt
records original identity/content/ACL/mtime and exact FILETIME values, and is
emitted only after verified LPAC execution, Job drain, ACL restoration, and profile
deletion. The host accepts a ChangeTime difference only with that evidence and
keeps every other CAS check. Missing/invalid receipts, overlapping ACL mutations,
or command-line metadata exceeding native transport limits fail closed.

Cancellation or publication failure must not be reported as success. Preserve
uncertain state and actionable evidence; do not automatically repeat a Git hook
or other possibly completed side effect.

## Integration and verification

Route model roles, approved commands, verification, and restricted Git through
the relevant backend. Keep credential preparation in the trusted host and use
only the selected provider's credentials. Add diagnostics for missing helpers,
unavailable namespaces, unsafe ACLs, and unsupported runtime capabilities.

Use native Windows/Linux fixture tests for allowed operations and real denied
reads/writes, links/aliases, hooks, child processes, cancellation, CAS conflicts,
and the complete team flow. Preserve macOS regression tests. CI must build the
helper for the runner and run those security tests; cross-compilation and mocks
are supplemental, not a substitute for native execution.

Update platform documentation only to match verified implementation status.
Do not mark all-platform parity complete while a backend or its native tests
remain missing.
