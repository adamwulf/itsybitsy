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
4. Use [spikes/iroh](../../spikes/iroh) to exercise two fresh endpoints on loopback. Observe the **selected group on the inner peer TLS handshake** using native TLS diagnostics if exposed, or decode the final QUIC Initial `ServerHello.key_share.group` in a loopback capture. The expected value is **4588 (0x11EC)**. The client offer, a successful data transfer, and the AES/ChaCha cipher name each leave the selected group unproven. Keep the result with the build record.[^1]

## Tests that decide the design

| Experiment | Evidence to collect |
| --- | --- |
| Stock ↔ stock | Establish the classical control with fresh sessions. Confirm that the observation method identifies the selected group. |
| Candidate ↔ candidate | Record 0x11EC and exchange an application message. Exercise both pairing and the trusted link. Reconnect using the persisted identity and existing trust record. |
| Candidate → stock and stock → candidate | Record the selected classical group and successful pairing or trusted exchange in both dial directions. This establishes mixed-version behavior if preference is the release policy. |
| Direct and relay-only paths | Exercise direct UDP, then force the peer connection to stay relayed. Dial by ID through production-style discovery, verify the selected path, exchange data, and check the **peer** handshake. Record relay and discovery reachability separately so a failed lookup cannot be mistaken for peer TLS rejection. |
| Compiled Bun binary | Run `bun run build`. Repeat a handshake from a fresh directory without `node_modules`, as in the [original packaging spike, section B](iroh-spike-findings.md). Confirm the release binary embeds the candidate. Compare binary size, addon load time, and handshake latency against stock. Retain lazy loading for hooks and CLI commands. |

Use [pairing-real.test.ts](../../src/peers/pairing-real.test.ts) and [peer-link-real.test.ts](../../src/peers/peer-link-real.test.ts) for offline integration coverage. Keep live relay checks separate from the deterministic suite. Use the repo's isolated CLI fixtures when exercising CLI workflows. After implementation, run `bun test` and `bunx tsc --noEmit`.

## If every peer connection must require PQ

The preferred policy permits classical fallback. To test strict mode, follow Iroh's example and restrict the AWS-LC provider's `kx_groups` to `X25519MLKEM768`. Prove that upgraded peers exchange data and that a stock peer in either dial direction is rejected before pairing or trusted application data flows.[^10]

The pinned Iroh example documents that its provider also controls TLS to relay and discovery services, and reports incompatible n0 infrastructure at the time it was written. Recheck against the services and transports actually used by the candidate. If the shared strict provider prevents discovery or relaying, investigate whether upstream can enforce the group on the inner peer handshake independently. A compatible relay and discovery deployment is another option with an ongoing operational cost. Bring the verified options and tradeoffs back for a decision before committing to strict mode. A strict build must fail closed, including on reconnect.[^10]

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
