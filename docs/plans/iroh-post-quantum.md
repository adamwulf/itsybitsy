# Post-quantum key exchange for ItsyBitsy peers

Design handoff, 2026-12-02. Baseline: ItsyBitsy `08564abf9850`. The dependency versions and endpoint construction below were checked in source. Building the addon, observing a handshake, and checking public relay compatibility are the first experiments.

**Proposed first release:** Prefer the TLS 1.3 hybrid group `X25519MLKEM768` for pairing and trusted peer connections. Two upgraded machines should use the hybrid on a fresh connection. An upgraded machine can still connect to a stock peer using classical key exchange. Whether ItsyBitsy should *require* the hybrid is a product decision. The earlier discussion of strict mode for a Swift project did not establish that requirement for ItsyBitsy.

## Security outcome

The hybrid combines ephemeral X25519 and ML-KEM-768. A passive observer recording a hybrid session would need to defeat both components to recover its session keys through the key exchange. This protects future sessions against the “harvest now, decrypt later” threat. Previously recorded classical sessions retain their original exposure. Endpoint authentication still relies on Ed25519. A design for quantum-resistant peer identity would need to address impersonation, trust, and pairing separately. The NSA advisory motivates this work. The acceptance criterion here is the negotiated group on the peer connection.[^1][^2][^3]

## Where the change belongs

| Layer | Starting point for the design |
| --- | --- |
| Dependency | [package.json](../../package.json) requests `@number0/iroh` `^1.2.0`. [bun.lock](../../bun.lock) resolves 1.2.0 and its platform-specific native packages. That npm release identifies `iroh-ffi` commit `66a8d619a4d791d458d582f312df6e0ab42bc541`. Its Cargo lock resolves Rust Iroh 1.4.1 and rustls 0.23.46.[^4][^5] |
| Endpoint | [src/peers/service.ts](../../src/peers/service.ts), `defaultPeerServiceDeps`, binds the production endpoint with the n0 preset. The service uses that endpoint for both `itsybitsy/pair/1` and `itsybitsy/peer/1`. [src/peers/iroh.ts](../../src/peers/iroh.ts), `wrap`, uses the addon's static bind in production and the minimal builder for direct-address loopback tests. Both end at the native `EndpointBuilder::bind`.[^6] |
| Crypto | The released JS binding exposes no provider selection. The default Rust Iroh build enables `tls-ring`. The n0 and minimal presets select ring when both ring and AWS-LC are compiled in. Stock ring prefers X25519 and offers only classical groups.[^6][^7][^8][^9] |
| Identity and trust | [src/peers/identity.ts](../../src/peers/identity.ts) loads the endpoint key. [src/peers/pairing.ts](../../src/peers/pairing.ts) handles initial trust. [src/peers/peer-link.ts](../../src/peers/peer-link.ts), `serveTrustedConnection`, checks the authenticated peer against the trust store. Read [SPEC.md §20](../../SPEC.md) before designing changes to these flows. Key exchange alone needs no new endpoint IDs, pairing codes, ALPN versions, or trust-store migration. |

## First experiment: build one preferred-hybrid addon

1. Start on macOS arm64, the target with an existing [native-addon packaging baseline](iroh-spike-findings.md). Recheck upstream releases for a prebuilt JS addon that provides the desired policy. If one exists, test it first. Otherwise use the pinned stable `iroh-ffi` source and a small, versioned patch to its `iroh-js` crate. Stable Iroh core already supports the group.[^2][^10]
2. In `iroh-js/Cargo.toml`, enable Iroh's `tls-aws-lc-rs` feature. Add rustls at the locked version with `default-features = false` and features `aws_lc_rs` and `prefer-post-quantum`. Preserve the existing Iroh networking features. In `iroh-js/src/endpoint.rs`, apply `builder.crypto_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))` in the shared bind path **after** preset application. This avoids the preset choosing ring if a transitive dependency enables it. Confirm the resolved features with `cargo tree -p number0_iroh -e features` and record the resulting lockfile.[^6][^8][^10][^11]
3. Build the release N-API package using the addon's own build script. Keep the JS loader, declarations, and matching platform binary together. For the spike, install the candidate package and an untouched stock control into separate fixtures. Each process should load exactly the artifact under test. Record the source revision, patch, target, toolchain versions, package digest, and reproduction commands.[^4]
4. Use [spikes/iroh](../../spikes/iroh) to exercise two fresh endpoints on loopback. On an established peer connection, call Rust Iroh's `Connection::handshake_data()`, downcast to the locked `noq::crypto::rustls::HandshakeData`, and read `negotiated_key_exchange_group`. Expose this in the spike binding for both dialed and accepted connections. A missing value after handshake completion makes the measurement inconclusive. Record the actual group alongside the ALPN and selected path. The hybrid result is **4588 (0x11EC)**. A loopback capture of the final `ServerHello.key_share.group` also works for the untouched stock control. Upstream's preferred-mode example provides a reference builder configuration, but its printed group list shows only what it offers.[^1][^12][^13][^14]

## Tests that decide the design

| Experiment | Evidence to collect |
| --- | --- |
| Stock ↔ stock | Establish the classical control with fresh sessions. Confirm that the observation method identifies the selected group. |
| Candidate ↔ candidate | Record 0x11EC and exchange an application message. Exercise both pairing and the trusted link. Reconnect using the persisted identity and existing trust record. |
| Candidate → stock and stock → candidate | Record the selected classical group and successful pairing or trusted exchange in both dial directions. This establishes mixed-version behavior if preference is the release policy. |
| Direct and relay-only paths | Exercise direct UDP. For the relayed run, apply `Builder::clear_ip_transports()` on both test endpoints after the n0 preset, keeping its relay and discovery settings. Dial by ID, confirm the selected path stays relayed through a data exchange, and read the negotiated group from that peer connection. Record lookup, relay reachability, and peer TLS outcomes separately.[^15] |
| Clean install and compiled binary | From a clean checkout and empty dependency directory, install from the candidate lock with `bun install --frozen-lockfile`, then run `bun run build`. In a second clean fixture, exercise the [bounce](../../bounce.sh) rebuild path through [build.sh](../../build.sh), which runs its own `bun install`. Check that the lock stays pinned and both builds embed the intended native artifact. Run each binary from a directory without `node_modules` and confirm an actual hybrid connection, as in the [original packaging spike, section B](iroh-spike-findings.md). Compare binary size, addon load time and handshake latency against stock. Retain lazy loading for hooks and CLI commands. |

Use [pairing-real.test.ts](../../src/peers/pairing-real.test.ts) and [peer-link-real.test.ts](../../src/peers/peer-link-real.test.ts) for offline integration coverage. Keep live relay checks separate from the deterministic suite. Use the repo's isolated CLI fixtures when exercising CLI workflows. After implementation, run `bun test` and `bunx tsc --noEmit`.

## If every peer connection must require PQ

Decide at which point a classical peer must be rejected. If the **TLS handshake itself must fail**, restrict the peer TLS provider's `kx_groups` to `X25519MLKEM768`, as in Iroh's strict example. Use known direct addresses for the control. Confirm that upgraded peers exchange data, then dial stock ↔ strict in both directions and record a TLS negotiation failure. This isolates the policy from discovery and relay failures.[^10]

The pinned example documents that its provider also controls TLS to relay and discovery services, and reports incompatible n0 infrastructure at the time it was written. Retest those services. If a shared strict provider breaks the production path, evaluate independent provider configuration for peer TLS or a compatible infrastructure deployment.[^10]

If the requirement is **hybrid protection for every application byte**, a different design can allow the handshake to complete, read the negotiated peer group, and close the connection on a classical or missing result. The check must precede any pairing or trusted stream read, write, or dispatch on both accept and dial, including reconnects. Verify that no early application data can bypass it. Record the successful classical TLS handshake and subsequent local rejection as distinct events. This option preserves the option of classical infrastructure TLS and needs explicit policy approval.[^12][^13]

## Release and ownership decisions

- **Distribution.** Identify ItsyBitsy's supported release targets and build the matching native artifact for each. Decide who maintains the patch and hosts the packages. Pin the exact JS and native artifacts in Bun's lockfile, and verify the loader cannot quietly select a stock platform binary. A new upstream release with equivalent behavior can replace the patch once it passes the same tests.
- **Rollout.** With preference, upgrade one machine, verify the mixed-version link, then upgrade the other and restart the endpoint-owning `ib watch` processes. Verify a fresh hybrid handshake with the same IDs. Rehearse rollback to the pinned stock build with test identities and record the resulting return to classical key exchange. Strict policy needs an explicit decision about the loss of contact with older peers and how operators recover.
- **User-visible behavior.** Decide whether anyone needs per-connection visibility. A “PQ” indicator would require evidence of the negotiated peer group. Account for existing retry and offline status if strict rejection reaches the dashboard. Exercise ordinary remote agent operations through the trusted link. Review hooks for lazy addon loading and the watchdog for any new retry responsibility. The proposed provider change lives in the dashboard-owned endpoint.

**Ready for a full design** when the next agent can supply a reproducible addon build, observed groups for the direct and mixed-version cases, a relay-only result, and a standalone Bun packaging result. Use those findings to recommend a policy, supported targets, artifact owner, rollout and rollback procedure, and any required change to SPEC.md §20.

[^1]: [IETF RFC 10024, hybrid key agreement and registered group](https://www.rfc-editor.org/rfc/rfc10024.html#section-7.1)
[^2]: [Iroh maintainers, post-quantum key exchange and Ed25519 authentication](https://www.iroh.computer/blog/iroh-post-quantum-handshakes)
[^3]: [NSA, December 2 advisory announcement on transition to post-quantum cryptography](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/)
[^4]: [npm registry, published addon 1.2.0 metadata, native package names, build script, and gitHead](https://registry.npmjs.org/@number0%2firoh/1.2.0)
[^5]: [iroh-ffi release source, Cargo.lock](https://github.com/n0-computer/iroh-ffi/blob/66a8d619a4d791d458d582f312df6e0ab42bc541/Cargo.lock)
[^6]: [iroh-js release source, Endpoint::bind and EndpointBuilder::bind](https://github.com/n0-computer/iroh-ffi/blob/66a8d619a4d791d458d582f312df6e0ab42bc541/iroh-js/src/endpoint.rs)
[^7]: [Iroh 1.4.1, Cargo default features](https://github.com/n0-computer/iroh/blob/v1.4.1/iroh/Cargo.toml)
[^8]: [Iroh 1.4.1, Minimal and N0 presets](https://github.com/n0-computer/iroh/blob/v1.4.1/iroh/src/endpoint/presets.rs)
[^9]: [rustls 0.23.46, ring key exchange groups](https://github.com/rustls/rustls/blob/v/0.23.46/rustls/src/crypto/ring/mod.rs)
[^10]: [Iroh 1.4.1, strict key exchange example and infrastructure caveat](https://github.com/n0-computer/iroh/blob/v1.4.1/iroh/examples/pq-only-key-exchange.rs)
[^11]: [rustls 0.23.46, AWS-LC default key exchange group order](https://github.com/rustls/rustls/blob/v/0.23.46/rustls/src/crypto/aws_lc_rs/mod.rs)
[^12]: [Iroh 1.4.1, Connection::handshake_data and the rustls downcast](https://github.com/n0-computer/iroh/blob/v1.4.1/iroh/src/endpoint/connection.rs)
[^13]: [noq-proto 1.4.0, HandshakeData::negotiated_key_exchange_group](https://github.com/n0-computer/noq/blob/noq-v1.4.0/noq-proto/src/crypto/rustls.rs)
[^14]: [Iroh 1.4.1, preferred hybrid key exchange example](https://github.com/n0-computer/iroh/blob/v1.4.1/iroh/examples/prefer-pq-key-exchange.rs)
[^15]: [Iroh 1.4.1, Builder::clear_ip_transports and endpoint_two_relay_only_no_ip](https://github.com/n0-computer/iroh/blob/v1.4.1/iroh/src/endpoint.rs)
