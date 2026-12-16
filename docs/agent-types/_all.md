---
name: _all
description: Permissions and prompt prefix applied to every agent
spawnable: false
# Uncomment here to prompt every agent, or set these fields on a specific type.
# autothreshold: [20, 10]
# autoprompt: "You have {CONTEXT}% context left. Record your progress and next steps."
permissions:
  allow: []
  deny: []
paths:
  # Verified static bootstrap floor — the minimum that boots Claude under
  # deny-by-default, provenance docs/SANDBOX-BASELINE-MINIMAL.md §(a)–(e) plus
  # the §6.11/§6.14 ~/.itsybitsy write floor. Runtime
  # AGENTDIR/WORKTREE/GITDIR/REPOAGENTS roots are injected separately for every
  # agent when sandboxing is enabled; the tmux socket is denied for non-spawners.
  # NOTE: "/" and "~" were dropped from allowRead (A3, Adam 2026-09-02): the
  # root DIRECTORY listing comes from sandbox.rawAllow
  # (allow file-read-data (literal "/")) below, not a whole-tree read, and home
  # is no longer a read ancestor. Known cost: `bunx tsc` in a worktree WITHOUT
  # node_modules scans several home locations and needs broad home read, so a
  # type that runs the dev gate on an uninstalled worktree adds "~" itself.
  allowRead:
    - "/usr"
    - "/System"
    - "/Library"
    - "/bin"
    - "/sbin"
    - "/opt/homebrew"
    - "/private/etc"
    - "/private/var"
    - "/dev"
    - "~/.claude"
    - "~/.claude.json"
    - "~/.local"
    - "~/.bun"
    - "~/.codex"
    - "~/.itsybitsy"
    - "~/.gitconfig"
    - "~/Library/Keychains"
    - "/Applications/Xcode.app"
    - "~/Library/Developer/CoreSimulator/RuntimeMap.plist"
    - "~/Library/Developer/Xcode/SDKToSimulatorIndexMapping.plist"
  allowWrite:
    - "~/.claude"
    # Claude auto-memory (~/.claude/projects/<main-repo>/memory). Redundant with
    # "~/.claude" above, but keeps memory writable when an installed _all.md adds
    # a read-only "~/.claude/**" glob: that glob ties "~/.claude" on specificity,
    # sorts after it (plain before glob), and so wins and denies every write.
    - "~/.claude/projects/*/memory/**"
    - "~/.claude.json"
    - "~/.bun"
    - "~/.codex"
    - "~/.itsybitsy/agents"
    - "~/.itsybitsy/teams"
    - "~/.itsybitsy/teams.json"
    - "~/.itsybitsy/teams.json.tmp"
    - "~/.itsybitsy/.teams.lock"
    - "/private/tmp"
    - "/private/var/folders"
    - "/dev"
    - "~/Library/Caches/org.swift.swiftpm/"
    - "~/.npm/_cacache"
    - "~/Library/Application Support/Instruments/Packages/"
  deny:
    - "~/.ssh"
    - "~/.aws"
    - "**/.env"
    # Sealed records (A4 G3, SPEC-SANDBOX 4C.3). The seal freezes each agent's
    # profile inputs (agentType, canSpawnChildren, paths, sandbox) so a later
    # meta edit is detected on resume. AGENTDIR is a kernel write root, but the
    # seal dir is NOT — deny both read and write here so a sandboxed non-spawner
    # can neither read its own seal nor forge one. Deny wins over the
    # ~/.itsybitsy read floor above and cannot be re-opened by any layer. The
    # seal is written by unsandboxed lifecycle ops (newAgent/refresh/rehire) or,
    # for a sandboxed spawner, through the unsandboxed tmux server.
    - "~/.itsybitsy/sealed"
    # This install's iroh peering secret key (docs/plans/iroh-peering.md).
    # Whoever reads it can act as this install to every paired peer, so deny
    # read and write; deny wins over the ~/.itsybitsy read floor above. Only
    # `ib peer id` (human-only) and `ib watch` use it. An installed _all.md gets
    # this line by hand; there is no migration.
    - "~/.itsybitsy/peer/secret.key"
    # The endpoint owner's `ib peer attach` socket (SPEC §20.4 "Remote
    # terminal"): a connect types into a paired peer's agent sessions. The
    # kernel blocks the connect with a network-outbound deny on the peer dir;
    # this entry lets the hooks refuse its spellings for unsandboxed agents.
    # An installed _all.md gets this line by hand; there is no migration.
    - "~/.itsybitsy/peer/terminal.sock"
    # Only the trusted CLI and the unsandboxed watchdog publish peer requests.
    - "~/.itsybitsy/peer-outbox"
sandbox:
  # Omitted enablement inherits; the final default is true. More-specific
  # types can set sandbox: false or sandbox.enabled: false, or turn it back on.
  # rawAllow (raw SBPL) and domains still union independently across layers.
  rawAllow:
    - (allow process*)
    - (allow sysctl-read)
    # Free-disk-space queries (statfs), which git, codex and df make many times
    # a minute; the kernel reports a denied one as `system-info vfs.disk-space`.
    # info-type limits the allow to that one query (Apple's own profiles use the
    # same rule): it shows volume sizes, no file names or data.
    - (allow system-info (info-type "vfs.disk-space"))
    - (allow file-read-metadata)
    # Mandatory root-directory listing (docs/SANDBOX-BASELINE-MINIMAL.md §(a)):
    # bisection proved Bun/Node readdir the "/" node at init; without this line
    # the process SIGABRTs before logger init. file-read-data on the literal
    # root node grants the listing only, NOT a whole-tree read — it replaces the
    # dropped allowRead "/" entry. resolvePathAccess models only the paths
    # table, so a read of "/" resolves to deny while the kernel lists root: the
    # one sanctioned divergence (SPEC-SANDBOX.md 4A.8).
    - (allow file-read-data (literal "/"))
    - (allow file-ioctl)
    - (allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.securityd") (global-name "com.apple.security.agent") (global-name "com.apple.SecurityServer") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.logger") (global-name "com.apple.diagnosticd") (global-name "com.apple.logd") (global-name "com.apple.logd.events") (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.system.DirectoryService.libinfo_v1") (global-name "com.apple.dnssd.service") (global-name "com.apple.mDNSResponder"))
    - (deny network*)
    - (allow network-outbound (remote ip "localhost:*"))
    # Local servers can listen on loopback and on Unix sockets in the macOS user temp directory.
    - (allow network-bind network-inbound (local ip "localhost:*"))
    - '(allow network-bind network-inbound (local unix-socket (regex #"^/private/var/folders/[^/]+/[^/]+/T/")))'
    - (allow network-outbound (literal "/private/var/run/mDNSResponder"))
    - (allow network-outbound (remote unix-socket))
    - (allow mach-lookup (global-name "com.apple.FileCoordination"))
    # Terminal programs allocate PTYs and signal their process groups during interrupt and shutdown.
    - (allow pseudo-tty)
    - (allow signal (require-all (require-any (target children) (target same-sandbox)) (require-any (signal-number 2) (signal-number 9) (signal-number 15))))
    - (allow signal (require-all (target children) (signal-number 1)))
    # Xcode workspace detection
    - (allow mach-lookup (global-name "com.apple.lsd.mapdb"))
    # iOS Simulator tests and Instruments profiling
    - (allow mach-lookup (xpc-service-name "com.apple.CoreSimulator.CoreSimulatorService") (global-name "com.apple.CoreSimulator.CoreSimulatorService"))
    - (allow mach-lookup (global-name "com.apple.CoreSimulator.simdiskimaged"))
    - (allow mach-lookup (xpc-service-name "com.apple.CoreSimulator.SimLaunchHost-arm64") (global-name "com.apple.CoreSimulator.SimLaunchHost-arm64"))
    - (allow mach-lookup (global-name "com.apple.PowerManagement.control"))
    - (allow signal (signal-number 0))
    - (allow mach-lookup (xpc-service-name "com.apple.dt.instruments.dtarbiter.xpc") (global-name "com.apple.dt.instruments.dtarbiter.xpc"))
    - (allow mach-lookup (global-name "com.apple.testmanagerd.control"))
    - (allow signal (require-all (signal-number 9) (target-signing-identifier "com.apple.xctest")))
    - (allow mach-lookup (xpc-service-name "com.apple.dt.instruments.dtsecurity.xpc"))
    - (allow sysctl-write (sysctl-name-prefix "kperf."))
  domains:
    - "api.anthropic.com"
    - "*.anthropic.com"
    - "platform.claude.com"
    - "chatgpt.com"
    - "api.openai.com"
---
