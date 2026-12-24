# StackHarbor Windows native helper

An independent Go module. No desktop source, package manifest, or workflow is
modified by this module. The desktop application must resolve npm shims and
invoke a native, same-architecture PE executable; this helper never invokes a
shell, searches PATH, elevates, or falls back to an ordinary process.

## Delivery status

**This is a real Windows implementation, not a production-validated sandbox.**
It has only been tested with platform-independent tests and cross-compilation
on macOS. The Windows tests must pass on non-elevated Windows amd64 and arm64
before enabling it in a release.

Storage supports native reads, CAS deletes, create-if-absent writes, and CAS
replacement of existing files. The storage directory, every ancestor, and the
application lock remain pinned without DELETE sharing. Only a write's existing
target shares DELETE, never WRITE. Immediately before commit the helper reopens
the name relative to the pinned directory, checks owner/DACL/type/link count,
compares the original file identity, and rereads the exact expected bytes.

Writes create a new private write-through file in that directory, flush it,
and use same-volume `MoveFileExW(MOVEFILE_WRITE_THROUGH)` with
`MOVEFILE_REPLACE_EXISTING` only for a matched existing target. No copy fallback,
delete-then-create, in-place overwrite, or `ReplaceFile` is used. The new file
keeps its own private DACL and does not retain the old alternate data streams.
The moved identity and contents are checked and file data flushed again. An
unconfirmed committed change returns `TEAM_DURABILITY_UNCERTAIN` with
`committed: true`; an inconclusive failed mutation omits `committed` and keeps
the possible committed file intact. Delete still checks directory flushing.
The Windows API write-through barrier is not a claim of tested power-loss
behavior on every storage stack.

## Requirements and build

- Go 1.26 or newer. `go get golang.org/x/sys/windows@latest` selected
  `golang.org/x/sys v0.51.0` and its Go 1.26 requirement; the dependency APIs were
  checked against the downloaded module, not guessed.
- A non-elevated interactive Windows user for `run`.
- Write scopes are existing private directories owned by that user with a DACL
  limited to that user, SYSTEM, and Administrators. Existing unsafe roots are
  rejected, not repaired. POSIX-style `mkdir(..., 0700)` alone is not evidence
  of a private Windows DACL. Normal internal files/directories can be replaced.
- Modern Windows 10/11 with LPAC, the job-list creation attribute, and supported
  `FileCaseSensitiveInfo` queries. Unsupported APIs or security queries fail
  closed; no older-Windows fallback is provided.
- Local, fixed, NTFS volumes. UNC paths, device paths, SUBST/short-name aliases
  that do not match the pinned final path, reparse points (including junctions),
  case-sensitive directories, and non-system files with multiple hardlinks are
  rejected. This deliberately rejects many symlink/pnpm-style installations.
- The executable must match the helper architecture (amd64 or arm64), must not
  be a DLL, and must not contain a CLR runtime header.

From this directory on macOS/Linux:

```sh
go test -count=1 ./...
go vet ./...
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o stackharbor-helper-amd64.exe .
GOOS=windows GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -o stackharbor-helper-arm64.exe .
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o helper-tests-amd64.exe .
GOOS=windows GOARCH=arm64 CGO_ENABLED=0 go test -c -o helper-tests-arm64.exe .
```

Cross-compiling a test executable does **not** execute its Windows tests. On each
actual Windows architecture, from this module directory with Go installed:

```powershell
go test -count=1 -timeout=3m ./...
```

The Windows integration test builds a synthetic native child from
`testdata/probe`; it needs no model, credentials, or user data. It checks LPAC and
capability state, inherited IO, explicit workspace writes, blocked original
file/SKILL reads, read-only enforcement despite a broad pre-existing LPAC grant,
a denied hardlink attempt, Git-style index replacement, ordinary file/directory
rename and deletion, nested existing/missing deny roots, removal of run-SID ACEs
from new and renamed descendants, exit-code propagation, and descendant termination.
A reparse fixture is skipped only if Windows refuses the fixture's
symlink creation; that skip is not a security-test pass. Windows tests also
cover unsafe ACL refusal without repair, hardlinks, lock contention, CAS, pin
rename protection, actual replacement identities, final CAS identity/content
checks, old-stream removal, refusing new source hardlink aliases during cleanup,
and removing only the current container SID's ACEs.

## Run protocol

```text
stackharbor-helper.exe run BASE64_JSON
```

`BASE64_JSON` is standard padded Base64 of UTF-8 JSON (at most 1 MiB decoded):

```json
{
  "command": "C:\\Staging\\cli\\cli.exe",
  "args": ["--example"],
  "cwd": "C:\\Staging\\work",
  "readPaths": ["C:\\Staging\\cli"],
  "writePaths": ["C:\\Staging\\work"],
  "denyReadPaths": ["C:\\OriginalProject", "C:\\Users\\example\\.codex"],
  "network": false
}
```

- All paths are explicit, absolute local DOS paths. Paths must exist except
  missing deny roots outside write scopes. `command` and `cwd` must be covered
  by explicit read/write scopes. A deny may be nested inside a writable root;
  a writable root equal to or below a deny is rejected. Missing nested denies
  are materialized as private empty directory anchors only inside checked
  private write roots, preventing later inheritance of a writable grant.
- The JS caller controls role authorization: only its network role may set
  `network: true`; every other role must set `false`. This wire schema does not
  contain a role identity, so the helper cannot independently authenticate a
  role. `true` adds only `internetClient`; `false` adds no network capability.
  The helper never adds loopback exemptions or registry/COM/runtime capabilities.
- JS must resolve `.cmd`/`.bat`/npm shims before calling the helper, e.g. use the
  actual native node executable and explicit script arguments plus read scopes.
- Only three duplicated stdin/stdout/stderr handles are inherited using
  `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`. No helper file, token, lock, or job handle
  is inherited. IO and the environment are passed to the CLI without helper
  logging. The caller must supply only the intended environment and must not
  log the Base64 payload. Child-produced diagnostics are passed through, not
  redacted by the helper.
- The helper returns the CLI's exit code after terminating/draining its job.
  Setup, probe, kill, or cleanup failure returns nonzero and one safe JSON error
  on stderr; it never prints arguments, paths, environment, raw OS errors, or keys.
- Killing the helper closes its non-inherited job handle and kills the entire
  job. Ordinary completion explicitly kills and drains descendants before ACL
  cleanup. An externally forced helper crash can leave dead-SID ACEs or its
  unique AppContainer profile; the SID is never intentionally reused.

### Native isolation sequence

1. Create a cryptographically random per-run AppContainer profile/SID. No
   existing application identity is reused. Windows creates the profile's own
   per-run scratch resources; the helper does not rewrite a user's real profile.
2. Pin explicit roots, cwd/executable, deny roots, discovered SKILL files, and
   all their ancestors without DELETE sharing. Ordinary writable files and
   internal directories instead share DELETE, supporting atomic replacements
   and renames. Retained handles still bind cleanup to the original identities.
   Open descendants relative to those handles with `OBJ_DONT_REPARSE` and
   `FILE_OPEN_REPARSE_POINT`; inspect file IDs, final paths, hardlinks, type, and
   directory case-sensitivity. Bound preflight trees to 50,000 objects/128 levels.
3. Add ACEs for only that SID to explicit scopes. Read/execute and data-write
   grants contain no `WRITE_DAC`/`WRITE_OWNER`; these rights are explicitly denied
   as well. Read-only scopes also deny data mutation for the SID, even if another
   pre-existing LPAC principal has a broader grant. Existing deny trees receive a
   full deny for this SID. Every found `SKILL.md` in readable trees is denied
   (deliberately stricter than installation
   roots alone, since the protocol does not label installation directories).
   Directory `DELETE_CHILD` is explicitly denied and never granted, so a
   writable parent cannot bypass the denied child's DELETE protection. Ordinary
   children get their own DELETE right. Anchor-only DELETE denies do not inherit
   onto writable children; ordinary Git lockfile replacement remains permitted.
4. Read-only OS runtime paths use existing LPAC permissions; Windows directories
   receive no grants. Any requested Windows write/deny grant fails. Runtime
   probes do not mutate system file permissions or integrity labels. A normal
   Program Files runtime that requires inaccessible WRITE_DAC is rejected with
   a safe request for a user-owned runtime/scope copy. No elevation or broad
   Program Files grants are attempted. The elevated-caller rejection is unchanged.
5. Configure an unnamed job with only `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and no
   breakaway flags. Create the native process **suspended**, with AppContainer
   capabilities, `PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT`, the three
   IO handles, and atomic `PROC_THREAD_ATTRIBUTE_JOB_LIST` membership.
6. Before `ResumeThread`, verify the actual token's AppContainer identity, LPAC
   state, low integrity, non-elevation, absence of enabled ALL_APPLICATION_PACKAGES,
   exact network capabilities, and job limits/membership. Duplicate that token
   only for thread-bound impersonation probes; verify explicit reads/writes,
   denied reads/ACL rights, newly created file rights, cwd/executable access, and
   default OS DLL access. Any inconclusive probe kills the suspended job.
7. Kill/drain the job, then re-read current ACLs and remove only this SID's ACEs
   through retained handles, even if an ordinary directory was renamed. Deleted
   or superseded identities with no live links/delete-pending state are not
   written back. Scan the anchored write roots by handle, including new files
   inside known renamed directories. Reject new reparse/hardlink aliases instead
   of writing a source's ACL through an alias. No saved
   whole-DACL snapshot is restored. ACL updates use `NtSetSecurityObject` on the
   pinned object, avoiding recursive path-following inheritance propagation.
   Cooperating helpers serialize each read/modify/write via a private per-user
   Windows mutex; unrelated existing ACE bytes/order and protection are retained.
   Unsupported ACE layouts are refused rather than guessed during grant/cleanup.
8. Delete the unique profile. Cleanup failures are reported, never treated as a
   successful sandbox run. A new reparse/hardlink that cannot be safely inspected
   is never followed during cleanup; a dead-SID ACE may remain after failure.

The security boundary is the launched LPAC process and its descendants, not an
administrator, kernel malware, or a separate unsandboxed process already acting
as the same user. Windows has no atomic ACL compare-and-swap against an unrelated
same-user writer with `WRITE_DAC`; that stronger concurrency model is not claimed.

## Storage protocol

```text
stackharbor-helper.exe storage
```

Supply one JSON object on stdin (at most 24 MiB wire size):

```json
{
  "operation": "write",
  "directory": "C:\\Users\\example\\AppData\\Local\\StackHarbor\\private",
  "name": "codex.enc",
  "expected": null,
  "data": "c3ludGhldGlj"
}
```

- Operations: `read`, `write`, `delete`. Unknown fields/trailing JSON are rejected.
- Allowed names: exactly `ai-team.json`, `codex.enc`, `claude.enc`, or
  `mcp-ID.enc`, where ID is 1-128 ASCII letters/digits/`_`/`-`, starting with a
  letter or digit. No paths, alternate streams, or helper-internal lock names.
- `expected` must be present. For mutations `null` means expected absence; a
  Base64 string means exact existing bytes. `""` means an existing empty file,
  not absence. Read accepts but does not apply `expected`.
- `data` is required only for writes. Both decoded data and expected values are
  limited to 8 MiB. Files larger than 8 MiB are never returned or compared.
- Read returns `{"data":"BASE64"}` or `{"data":null}`. A missing directory is
  treated as absent without creating it. Successful mutations return `{"ok":true}`.
- Read/delete never create a missing directory; write may create missing
  directories with explicit private protected DACLs and current-user ownership.
- The storage directory, existing target file, and internal lock must be owned
  by the current user and have a non-null effective DACL containing only ordinary
  allow/deny entries for that user, SYSTEM, and Administrators. Unsupported or
  unsafe existing ACLs are rejected, never repaired. Ancestors are pinned and
  checked for reparse/case/alias hazards; the root of the Windows volume or the
  whole user profile is **not** rewritten or required to have a private DACL.
- A private `.stackharbor-helper.lock` opened with sharing disabled plus an
  exclusive nonblocking byte lock serializes all cooperating app operations.
  Directories, ancestors, and read/delete targets remain pinned without DELETE
  sharing; write targets share READ/DELETE but never WRITE. The final CAS name
  recheck is adjacent to the atomic move. CAS deletes act on the checked handle,
  not a re-resolved path. A malicious unsandboxed same-user host process is not
  the sandbox boundary, just as it is not excluded by the app's in-memory CAS.
- `.enc` bytes are opaque; this module does not implement encryption or log data.
- Errors go to stderr with nonzero exit status, never stdout:

```json
{"code":"TEAM_UNSAFE_PATH","message":"The requested operation could not be performed safely."}
{"code":"TEAM_CONFLICT","message":"The protected contents no longer match the expected value."}
{"code":"TEAM_BUSY","message":"The protected resource is busy or cannot be locked safely."}
{"code":"TEAM_DURABILITY_UNCERTAIN","message":"The change was committed but its durability could not be confirmed.","committed":true}
```

Never blindly retry an uncertain mutation. Read and reconcile its state first.
If a native mutation's final state itself is unknown, the uncertain error omits
`committed`; the helper preserves the temporary/possibly renamed object instead
of risking deletion of a committed target. `committed: true` specifically means
the namespace mutation succeeded and a later durability check failed.

## Optional trusted ACL-only receipt

Adding/removing an ACE can change NTFS ChangeTime (Node's ctime). The helper
does not restore timestamps or drop ctime from the host's CAS. Instead, `run`
accepts this optional additional field, without changing CLI stdout/stderr:

```json
{
  "aclReceipt": {
    "path": "C:\\PrivateReceipts\\run-123\\receipt.json",
    "nonce": "58bef68c-5f28-4caa-a160-f699c1503853",
    "inputs": [
      "C:\\OriginalProject\\.git\\HEAD",
      "C:\\Users\\example\\.gitconfig",
      "C:\\PrivateRuns\\run-123\\task-worktree\\.git"
    ]
  }
}
```

- The trusted host creates the parent directory first. Its existing inherited
  DACL may be accepted, provided the current user owns it and only that user,
  SYSTEM, and Administrators have ordinary DACL entries. It is never repaired.
- The target basename is exactly `receipt.json`; the nonce is a hyphenated UUID
  string and is echoed exactly, including letter case. Duplicate input paths,
  missing input arrays, unsafe names, aliases, ADS path syntax, and more than
  30,000 inputs are rejected. An explicit empty array is permitted; the host
  must still require an exact match to its own complete expected input list.
- Receipt path and parent must not equal or be below any write scope. The
  helper pins canonical local fixed-NTFS parent/ancestor handles, refuses an
  existing target (including links/reparse points), and never overwrites it.
- Inputs are existing ordinary single-link files without named streams or
  reparse components. Per-file limit: 64 MiB. Combined limit: 256 MiB for each
  capture. Hashing streams bytes into SHA256, never logging/serializing contents.
- Source Git metadata, global configuration, hooks, and original read/deny-scope
  files may be inputs. Inside a write scope, only an ordinary file named `.git`
  with a single `gitdir: ...` pointer line is accepted; metadata such as
  `.git/HEAD` inside a write scope is refused. A pointer's complete bytes must
  still match after the run. The helper does not rewrite Git references.
- `readOnly` is computed from the helper's effective path policy, never supplied
  by the caller. The actual verified LPAC token must fail all mutation/ACL/delete
  permission probes for shared read-only inputs. Only writable `.git` pointers
  may report `false`; their actual read/write permission is also probed.
- The existing 1 MiB decoded run-request cap and Windows command-line argument
  limit still apply. 30,000 is a count ceiling, not a promise that a list of that
  length will fit in one Windows command line. There is no stdin protocol change.

Before any scope ACE changes, the helper captures the original identity,
metadata, ACL, and content hash through read handles that do not share WRITE or
DELETE. Those handles remain open through initial scope probes. Before testing
the receipt input's actual permissions, it releases the snapshot locks so a
sharing violation cannot be mistaken for policy-enforced denial. A final capture
after cleanup opens a fresh set of locked handles, held until the receipt is
written. Capture itself checks metadata/ACL stability around content hashing.

Only after the actual token and scope/input probes succeeded, CLI returned,
the job was terminated and drained, ACE cleanup succeeded, and profile deletion
succeeded may the outer `runSandbox` wrapper capture and publish the final
receipt. Inner named-return defers complete before this step. A normal nonzero
CLI exit (e.g. merge conflict) may still have a receipt. Setup/kill/drain/cleanup
failure does not create one. A crash before cleanup leaves no receipt; the host
must fail closed on missing, incomplete, invalid, or unauthenticated receipts.

The exact sidecar JSON schema is:

```json
{
  "version": 1,
  "nonce": "58bef68c-5f28-4caa-a160-f699c1503853",
  "verified": true,
  "jobDrained": true,
  "aclRestored": true,
  "files": [
    {
      "path": "C:\\OriginalProject\\.git\\HEAD",
      "volume": "1234567890",
      "fileId": "281474976711111",
      "before": {
        "changeTime": "134000000000000000",
        "lastWriteTime": "133999999999999999",
        "size": 21,
        "contentHash": "lowercase-hex-sha256",
        "aclHash": "lowercase-hex-sha256"
      },
      "after": {
        "changeTime": "134000000000000010",
        "lastWriteTime": "133999999999999999",
        "size": 21,
        "contentHash": "lowercase-hex-sha256",
        "aclHash": "lowercase-hex-sha256"
      },
      "readOnly": true
    }
  ]
}
```

`files` preserves the requested input order and original path spelling, after
canonical identity validation. Volume is the unsigned decimal NTFS volume serial;
fileId is unsigned decimal `(FileIndexHigh << 32) | FileIndexLow`. Both are strings
for lossless `BigInt` comparison with host dev/ino. FILETIME values are decimal
100 ns ticks since 1601, obtained from **FileBasicInfo.ChangeTime** and
**FileBasicInfo.LastWriteTime**, not CreationTime or floating-point milliseconds.
Exact Unix nanoseconds conversion is `(BigInt(filetime) - 116444736000000000n) *
100n`. Size is an integer JSON number, bounded well below the JS precision limit.

`aclHash` is SHA256 of the domain `StackHarbor.ACL.v1\0`, followed by: one byte
ACL revision; LE16 DACL_PRESENT/DACL_PROTECTED control bits; LE32 owner SID byte
length and binary SID; LE32 ACE count; then LE32 byte length and raw bytes for
each ACE in order. Allocation padding and self-relative offsets are excluded;
owner, exact ACE ordering/flags/masks/SIDs, and DACL protection are significant.

Identity, content hash, size, LastWriteTime, ACL hash, creation time, and file
attributes must be unchanged. ChangeTime must not move backwards; if it changes,
the helper must also have recorded its own ACL changes on that identity. Any
other mismatch returns a safe error with **no receipt**, without repairing,
restoring, or retrying the input. Receipt creation uses FILE_CREATE (O_EXCL),
an explicit private DACL, no sharing, FILE_WRITE_THROUGH and FlushFileBuffers.
An incomplete write is removed on ordinary error; forced crashes can leave
incomplete data, which the host must never accept just because a path exists.

Host integration remains required: verify the trusted helper invocation, nonce,
full input list, native completion flags, original expected ctime against
`before.changeTime`, current ctime against `after.changeTime`, and unchanged
identity/content/mtime/mode/ACL. Account only the proven ChangeTime transition;
never skip other CAS fields. Recheck publication CAS after consuming the receipt.
The boundary excludes an already-compromised same-user host; locks and snapshots
detect ordinary concurrent changes, not every malicious host race.

## Not yet verified

- Real Windows execution on both architectures, token/LPAC/handle inheritance
  and job behavior across supported Windows builds.
- The synthetic native integration suite, including writable-object ownership
  and inherited ACL rights, DELETE_CHILD protection, mutable directory renames,
  MoveFileEx replacement while targets are open with DELETE sharing, and final
  cleanup under the actual LPAC token.
- Native receipt tests and helper/host integration: exact FILETIME/volume/file-ID
  interoperability, stream enumeration, input locks, ACL-only receipts on nonzero
  CLI exits, and rejection of modified inputs or incomplete cleanup.
- Actual CLI/runtime/provider compatibility and outbound network behavior.
- Active reparse/hardlink races, noncooperating ACL writers, forced-crash cleanup,
  directory flush support, and power-loss durability. No security audit or
  native validation is implied by a cross-compiled executable.

## API references checked during implementation

- [Launch an AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer)
- [UpdateProcThreadAttribute](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)
- [CreateAppContainerProfile](https://learn.microsoft.com/en-us/windows/win32/api/userenv/nf-userenv-createappcontainerprofile)
- [TOKEN_INFORMATION_CLASS](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ne-winnt-token_information_class)
- [Nt/ZwSetSecurityObject](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-zwsetsecurityobject)
- [SetSecurityInfo inheritance behavior](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-setsecurityinfo)
- [FILE_RENAME_INFORMATION](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information)
- [MoveFileEx write-through semantics](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw)
- [File access rights](https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants)
- [FILE_BASIC_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_basic_info)
- [FILE_STREAM_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_stream_info)
