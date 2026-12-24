# Cross-platform controlled execution requirements

Status: scope and native-isolation prerequisites confirmed by the user.

## Scope

Complete the Windows and Linux implementations of the existing desktop execution
features, rather than treating installer generation as functional platform parity.
Keep the macOS implementation, existing authorization contracts, user data format,
application identity, and ordinary task behavior compatible.

## Acceptance criteria

### R1. Controlled roles

- When a user runs an authorized planning, execution, or review role on a supported
  Windows or Linux installation, the host shall enforce the existing role policy.
- When the model CLI starts, the host shall provide an isolated temporary profile
  and only the selected authentication and routing configuration.
- While the model CLI runs, OS-enforced isolation shall deny access to the source
  project, private host configuration, unapproved skills, and external writes.
- When a CLI attempts native tools, exceeds output or time limits, or loses
  authorization, the host shall terminate execution and retain auditable evidence.

### R2. Authorized commands

- When a role requests an approved command, the host shall run it under the
  platform's real isolation backend, not merely in a different working directory.
- While the command runs, filesystem writes shall remain confined to the approved
  worktree and explicit runtime locations; descendants shall inherit isolation.
- When a run stops or times out, its descendants shall stop without replaying
  potentially completed external operations.

### R3. Restricted team Git

- When creating, inspecting, committing, or combining managed team worktrees, the
  host shall validate ownership, branch identity, arguments, and metadata.
- While restricted Git or a repository hook runs, the host shall prevent writes to
  the original worktree, unrelated branches, existing repository objects, and
  unrelated host files.
- When integration conflicts or authorization changes occur, the host shall retain
  the worktree and require human review rather than silently broadening permissions.

### R4. Windows private storage

- When reading or replacing team configuration and credentials on Windows, the host
  shall enforce current-user ownership and private ACLs instead of POSIX mode bits.
- When links, reparse points, hard-link aliases, concurrent replacement, or unsafe
  ACLs are detected, the host shall reject the operation without overwriting data.
- When saving configuration, revision checks, exclusive locks, atomic replacement,
  and explicit durability errors shall retain their existing semantics.

### R5. Unavailable isolation

- When the selected system cannot establish or verify the required isolation, the
  host shall reject execution before launching an unconfined CLI or hook.
- When prerequisites are missing, diagnostics shall identify the missing component
  and the corrective action without disclosing credentials.
- The application shall not automatically install system components, request
  administrator elevation, change system policy, or switch to WSL or containers.

### R6. Verification

- Native Windows and Linux tests shall exercise allowed operations and real denied
  reads/writes, including symlink or reparse aliases, hooks, and child processes.
- Native tests shall cover cancellation, timeout, missing isolation, credential
  privacy, configuration persistence, and a task-to-acceptance Git flow.
- Tests shall use disposable projects and fixture CLIs, not paid models, user
  profiles, or production services.
- Mock-policy tests, cross-compilation, and native runtime tests shall be reported
  separately. Existing macOS regressions shall remain enabled.

## Non-goals

- Mobile platforms or a new AgentHub execution backend.
- An Electron upgrade, application rename, or persistence migration.
- Disabling isolation, silently skipping failing security checks, or granting the
  entire project, user profile, or shared Git directory write access.
- Automatic publishing, repository commits, pushes, or installations.

## Confirmed prerequisite direction

Platform-specific isolation prerequisites are acceptable: a system sandbox
component on Linux and an application-bundled native isolation helper on Windows.
The concrete backend and permission model must be reviewed before the runtime
restrictions above are replaced.
