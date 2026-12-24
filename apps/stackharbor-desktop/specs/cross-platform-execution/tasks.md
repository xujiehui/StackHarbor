# Cross-platform execution implementation plan

Status: implementation integrated and locally checked. Native Windows/Linux
acceptance is still pending; unchecked items include that platform verification.

- [x] 1. Define a host-only sandbox policy and prerequisite diagnostics.
  - Canonicalize allowed runtime, project, temporary, and denied paths.
  - Reject unsafe overlaps, links/aliases, unsupported capabilities, and missing
    isolation before starting any untrusted process.
  - Keep the existing macOS sandbox behavior unchanged.
  - _Requirements: R1, R2, R5_

- [ ] 2. Implement and test the Linux bubblewrap adapter.
  - Adapter and native test cases are implemented; native Linux execution pending.
  - Construct private namespaces and explicit read/write mounts without host IPC.
  - Exercise real permitted/denied accesses, aliases, and descendant termination.
  - _Requirements: R1, R2, R5, R6_

- [ ] 3. Implement the Windows native process helper.
  - Helper implemented; both architectures compile. Native Windows execution pending.
  - Build x64/ARM64 helpers with AppContainer capabilities and Job Objects.
  - Pin path identities; scope temporary access to a per-run security identity.
  - Test native executables, npm shims, network/runtime compatibility, suspended
    creation, cleanup, cancellation, and no-breakaway descendant isolation.
  - _Requirements: R1, R2, R5, R6_

- [ ] 4. Implement Windows private storage operations in the helper.
  - Reads/CAS replacement/delete and native tests implemented; actual NTFS tests pending.
  - Validate owner, DACL, reparse points, hard links, and handle identities.
  - Preserve locks, revision/CAS checks, durable replacement, and error semantics.
  - Connect team storage and encrypted-credential file access without plaintext
    fallback or broad changes to the existing profile's permissions.
  - _Requirements: R4, R5, R6_

- [ ] 5. Implement private staged Git execution for the new platforms.
  - Staging, publication and ACL receipts implemented; platform-independent tests pass.
  - Snapshot and lock relevant host metadata; use a read-only object alternate.
  - Sandbox Git and hooks; validate and publish only approved objects, task refs,
    and explicitly supported worktree metadata.
  - Reject concurrent changes, unsafe imports, and partial publication; retain
    evidence without automatically repeating hooks.
  - _Requirements: R3, R5, R6_

- [x] 6. Integrate roles, commands, verification, and team orchestration.
  - Route the existing call sites through the platform backends.
  - Preserve account selection, authorization rechecks, read-only roles, native
    tool detection, limits, and non-replay behavior after side effects.
  - _Requirements: R1, R2, R3, R4_

- [ ] 7. Add native security and complete-flow CI gates.
  - Gates and disposable standard-user Windows fixture are configured, not remotely run.
  - Build the runner's native helper and provision Linux test prerequisites.
  - Require actual Windows/Linux permitted and denied operations, malicious hook
    and alias cases, private storage, and a team-to-acceptance fixture flow.
  - Retain macOS regressions and distinguish cross-builds from native tests.
  - _Requirement: R6_

- [ ] 8. Verify and update the support documentation.
  - Documentation records prerequisites, limits and unverified native combinations.
  - Report locally executed checks, cross-compilation, CI checks, and remaining
    unverified runtime combinations separately.
  - Document prerequisites and unsupported configurations without weakening
    security rules to advertise platform parity.
  - Do not commit, push, publish, or install automatically.
  - _Requirements: R5, R6_
