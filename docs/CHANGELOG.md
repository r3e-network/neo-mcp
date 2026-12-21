# Changelog

All notable changes to the Neo MCP project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.3.0-rc.36] - 2026-12-21

- Continue contract transfer history with a network and token scoped cursor. Check the previous event in the same request and ask callers to restart when the boundary cannot be recovered.

## [4.3.0-rc.35] - 2026-12-21

- Reject duplicate or out-of-order NEP-17 events within a contract transfer page. Keep distinct notifications from the same transaction and preserve exact amounts. Offset pages still reflect a moving chain tip.

## [4.3.0-rc.34] - 2026-12-21

- Check Neo N3 addresses for Wallet Health and the four Anchor readers before returning an unsigned draft. Report the affected field if the address checksum fails.
- Count Time Capsule title length the same way as the app, including emoji. Apply both checks only to the reviewed versions and release digests.

## [4.3.0-rc.33] - 2026-12-21

- Flag invalid Neo Swap amounts and pairs while drafting a quote or swap for signed release 1.3.1-rc.12. Keep large amounts as exact strings. Drafts remain unsigned and cannot broadcast.

## [4.3.0-rc.32] - 2026-12-21

- Report usable networks for each app action and respect contract bindings in the catalog and release manifest. Drafts require a compatible network and never switch networks implicitly.
- Use compact JSON for the capability response. Keep signed declarations intact and return the network map separately.

## [4.3.0-rc.31] - 2026-12-20

- Stop reading NeoFS gateway responses once the decoded stream exceeds 1 MiB. Cancel failed responses and honor the existing timeout during streaming, even without a reliable content length.
- Preserve the response format and status messages for callers of `query_neofs`.

## [4.3.0-rc.30] - 2026-12-20

- Share concurrent Neo X block, transaction, height and chain information reads within a listener. Each network, RPC endpoint order, transport and projection has its own scope. A later poll always reads the node again.
- Use the same receipt observation for shared transaction status lookups. Canceling one subscriber leaves the other subscribers active.

## [4.3.0-rc.29] - 2026-12-20

- Verify each fallback node's N3 network before reporting chain height or validators.
- Share pending chain reads across status resources, summaries and height tools. A later request samples a fresh tip even when a previous validator lookup is still running.
- Prefer `getnextblockvalidators` and bound a legacy fallback by the same validator deadline.

## [4.3.0-rc.28] - 2026-12-15

- Reuse scoped N3 reads for block, token, balance and transaction queries, including indexed transaction lookups and transfer history.
- Preserve contract, holder and account evidence when paginating public results.
- Deduplicate network labels and bound catalog text so repeated labels cannot crowd out published app entries.

## [4.3.0-rc.27] - 2026-12-14

- Share in-flight skill discovery across overlapping searches of the same catalog revision. Each caller receives independently filtered results in catalog order.
- Reuse validated release bindings during repeat lookups and keep single-app queries independent of the batch queue.
- Reject provider error envelopes before interpreting release identity fields. Retire cached and pending reads after a backward clock change.

## [4.3.0-rc.26] - 2026-12-14

- Share overlapping public balance, transaction and transfer reads within their network and RPC scope.
- Read an N3 block header for account activity. A node without the header method can still supply a full block. Each new history samples its own tip.
- Validate the account and integer amount before reporting unclaimed GAS. Preserve the sampled height when a header cannot be verified.
- Improve app catalog navigation and distinguish a release preview from a verified action.

## [4.3.0-rc.25] - 2026-12-13

- Rank exact app and game identities before partial matches across pages and localized names.
- Report matching action IDs for a requested network alongside the full capability declaration. Reuse verified catalog and manifest pairs while returning independent copies.
- Distinguish unverified app and game releases in capability and draft responses. Supply the matching public catalog identity for directory previews.
- Keep partial results and counts when global skill discovery encounters invalid releases. Continue to require the requested release for a targeted operation.

## [4.3.0-rc.24] - 2026-12-13

- Add scoped NEP-11 item snapshots to the N3 explorer catalog.
- Preserve exact raw identifiers and distinguish missing rows from zero balances.

## [4.3.0-rc.23] - 2026-12-13

- Allow explicit NEP-17 and NEP-11 selection on N3 token details and holder pages.
- Verify the returned standard before passing scoped statistics or a continuation to clients.

## [4.3.0-rc.22] - 2026-12-13

### Added
- Page N3 transfers by event across both token standards or filter by standard. Validate account, standard, event keys and continuation boundaries on both tools.

## [4.3.0-rc.21] - 2026-12-13

### Added
- Continue indexed N3 transaction history by address-scoped cursor. Both explorer tool paths request script-free pages and check ordering, roles and continuation boundaries.

## [4.3.0-rc.20] - 2026-12-13

### Fixed
- Use the indexed activity view for both N3 address summary tools. Count transactions once across sender and signer roles and keep transfer history separate from current balances.

## [4.3.0-rc.19] - 2026-12-13

### Fixed
- Request bounded NEP-17 account pages with both N3 explorer tools. Check the returned account, network and position before returning raw balances. Support continuation beyond direct offsets.

## [4.3.0-rc.18] - 2026-12-13

### Added
- Continue indexed N3 holder pages by cursor with both Explorer tools. Reject ignored continuations and out-of-range holder jumps.

## [4.3.0-rc.17] - 2026-12-13

### Fixed
- Keep large integers in Neo N3 contract event data exact when returning JSON to clients.

## [4.3.0-rc.16] - 2026-12-13

### Added
- Read sampled candidate pages and single-address registration from Fura, including exact votes, the observed block and explicit missing coverage.

## [4.3.0-rc.15] - 2026-12-13

### Added
- Read observed Neo N3 fee quartiles through `query_explorer` with the `fee_snapshot` endpoint. Preserve raw and exact GAS values and report sample coverage and index freshness.

## [4.3.0-rc.14] - 2026-12-13

### Changed
- Reuse up to 16 filtered lists per catalog revision in `list_apps`. Preserve ordering and pagination on repeated searches and discard matches when a catalog changes.

## [4.3.0-rc.13] - 2026-12-13

### Changed
- Add opt-in Neo N3 block summaries with transaction and witness counts. Cross-check indexed block hashes against the node before joining state evidence. Preserve full block responses by default.

## [4.3.0-rc.12] - 2026-12-13

### Changed
- Read N3 USD name and symbol matches from one paginated NEP-17 directory snapshot on both networks. Include coverage and freshness. Omit per-contract transfer statistics and keep unverified supply unknown.

## [4.3.0-rc.11] - 2026-12-13

### Fixed
- Send the supported days parameter for Neo N3 daily analytics. Validate the returned network and window. Exclude legacy combined fees from GAS burn totals.

## [4.3.0-rc.10] - 2026-12-13

### Fixed
- Describe directory entries as cached associations. Direct clients to `query_nns` to distinguish a live owner from a record. Skip ownership and pricing calls for subdomain records.

## [4.3.0-rc.9] - 2026-12-13

### Changed
- Run NNS availability and pricing concurrently. Reserved names return `restricted: true` and skip three unnecessary reads. A failed invocation cannot supply a price, owner or record. Mismatched property names and conflicting quotes return errors.

## [4.3.0-rc.8] - 2026-12-13

### Added
- The N3 REST `list_contracts` method accepts an optional `search` alongside `limit` and `offset`. The directory matches names and symbols by substring. Exact script hash lookup and totals beyond the last page require the updated Fura directory endpoint.

## [4.3.0-rc.7] - 2026-12-13

### Changed
- Revalidate each expired public catalog with its own ETag. A matching 304 keeps the validated digest and index. Failed requests still report an error.
- Reuse the combined MiniApps and MiniGames index until either publication changes. Unfiltered list pages now visit only the requested rows.

## [4.3.0-rc.6] - 2026-12-12

### Fixed
- Exclude withdrawn MiniApp packages from intent discovery using the app ID, version and complete release digest. New builds remain eligible. The parent checkout's `scripts/miniapp-releases.mjs` regenerates the data from release manifests and matching pointers.
- Exercise the identity generator in a temporary directory so parallel tests can import the checked-in artifact.

## [4.3.0-rc.5] - 2026-12-12

### Changed
- Share simultaneous public N3 and Neo X explorer GETs with independent caller cancellation. Keep the 12-second deadline through body reads.
- Support N3 token search, token and account transfer standard filters, and contract notification summaries in `query_explorer`.

### Fixed
- Read NEP-17 contract transfers from the Fura transfer table and preserve integer amount strings. A holder list cannot establish transfer history.

## [4.3.0-rc.4] - 2026-12-12

### Fixed
- N3 `get_balance` verifies the returned account and preserves raw token units as decimal integer strings. Both RPC routes reject fractional values and unsafe JavaScript numbers.

## [4.3.0-rc.3] - 2026-12-12

### Added
- Optional catalog selection and pagination in `list_apps`. Filtering precedes pagination and existing unpaged calls keep their response shape.
- Discovery now searches localized names and descriptions in English, Chinese, French, Japanese and Korean when supplied.

## [4.3.0-rc.2] - 2026-12-12

### Added
- N3 `query_explorer` search accepts optional `type` and `limit` (1–50). Existing keyword-only queries and Neo X search are unchanged.

## [4.3.0-rc.1] - 2026-12-12

### Changed
- Separate transaction inclusion from execution on Neo N3 and Neo X. Pending and unknown outcomes now return `succeeded: null`. Callers should test for explicit booleans.
- Handle partial receipts and transactions mined between node reads. Preserve known outcomes when the chain tip is unavailable.
- Validate transaction identity and N3 block counts. Use application execution evidence instead of verification results.
- Coalesce concurrent app discovery, filter archived entries and check active catalog identities.

## [4.2.1] - 2026-10-26

### Security
- Limit MCP tool arguments to 10,000 elements before application services initialize.
- Reduce the default MCP HTTP request body limit to 1 MiB.
- Refresh MCP protocol, validation, and brace expansion dependencies.

## [4.2.0] - 2026-08-29

### Added
- Added the opt-in `request_account_watch` MCP action for Neo N3. It validates
  the explicit network, address, and email, calls one fixed Explorer endpoint
  with an independent bearer, and returns a pending-confirmation boundary.

### Security
- Marked the Watch tool as non-read-only, non-destructive, and idempotent while
  keeping all remotely reachable transaction signing disabled.

## [4.1.0] - 2026-08-29

### Added
- Added `analyze_stablecoins`, a bounded Neo N3 and Neo X candidate discovery
  tool with network pinning and explicit issuer, reserve, redemption, bridge,
  and peg-evidence boundaries.
- Added bounded Neo X transaction, block, address, contract, and token intelligence
  tools that aggregate Blockscout evidence in parallel for mainnet and testnet.
- Added deterministic Neo value inspection, encoding conversion, and NeoVM
  script disassembly tools.
- Added network-correct NNS reads and unsigned writes, native Oracle price
  reads, bounded NeoFS reads, and official Neo X bridge integration metadata.
- Added a dedicated unsigned native NEO vote/unvote constructor with exact
  simulation and Boolean-success enforcement.
- Added deterministic transaction analysis with exact fee arithmetic,
  decimals-aware transfer amounts, signers, VM outcome, and contract events.
- Expanded the default non-custodial public surface to 57 tools.

## [4.0.2] - 2026-07-30

### Changed
- Replaced long-lived npm publish tokens and candidate dist-tags with npm
  Trusted Publishing over GitHub Actions OIDC.
- Upgraded release automation to Node.js 24, npm 11+, and the current major
  versions of GitHub and Docker actions.

## [4.0.1] - 2026-07-30

### Fixed
- Made the release workflow pass the validated npm tarball as an explicit local
  path, preventing npm from interpreting it as a Git dependency.
- Added a fail-closed local-file check before publishing the package candidate.

## [4.0.0] - 2026-07-30

### Breaking Changes
- Upgraded the server and clients to MCP `2026-07-28` and the split SDK v2
  packages.
- Removed initialization, session IDs, HTTP `GET`/`DELETE` lifecycle routes,
  sticky-session assumptions, and every older-protocol compatibility path.
- Replaced MCP form elicitation with signed `input_required` multi-round trips
  for state-changing tools.
- Added mandatory `NEO_MCP_REQUEST_STATE_KEY` validation when writes are
  enabled.

### Added
- Stateless per-request HTTP serving with explicit request, subscription,
  body-size, header, body, whole-request, and keepalive limits.
- Strict MCP routing-header validation, cache hints, and fail-closed protocol
  version enforcement.
- `analyze_address`, bringing the read-only public tool surface to 33 tools.

### Changed
- Split dependencies across `@modelcontextprotocol/server`,
  `@modelcontextprotocol/node`, and `@modelcontextprotocol/client`.
- Made horizontal MCP HTTP replicas independent of sticky routing or shared
  session storage.
- Updated the Neo Explorer client to pin MCP `2026-07-28`, enforce strict
  capabilities, honor tool-cache TTL hints, and refuse automatic write input.

## [3.1.0] - 2026-07-25

### Breaking Changes
- Renamed the package from `@r3e/neo-n3-mcp` to `@r3e/neo-mcp` and the binary to `neo-mcp`.
- Renamed `get_blockchain_info` to `get_chain_info`, `get_block_count` to `get_block_height`, and the read-only `invoke_contract` to `call_contract`.
- Tools that both chains implement now require an explicit `chain` argument, `n3` or `neox`, with no silent default.

### Added
- Neo X (EVM) read support across chain, block, transaction, balance, contract, and explorer tools.
- Neo X mainnet and testnet RPC configuration plus Blockscout-backed explorer analytics.
- `query_explorer_graphql` for Neo X, registered only when `NEOX_GRAPHQL_ENABLED=true`.
- A single tool registry that resolves every public tool to a chain-specific route.

### Changed
- Collapsed the tool surface to 32 public tools shared across both chains.
- Added durable write-operation recovery, idempotency, exact approval fingerprints, server-only signing, and fail-closed defaults.
- Kept the remote MCP HTTP surface read-only and write tools registered only when explicitly enabled.

## [3.0.0] - 2026-07-11

- Made all state-changing operations fail closed and disabled by default.
- Replaced request-supplied WIFs with one owner-only server signer file.
- Added durable idempotency journals, exact fingerprint approval, reconciliation, and byte-identical replay.
- Split the read-only contract call, then named `invoke_contract`, from `invoke_contract_write`.
- Removed model-facing wallet creation and import.
- Added independent HTTP write approval and intent status routes.
- Hardened RPC deadlines, response bounds, VM-state checks, network validation, fees, Docker, and release workflows.

## [2.0.0] - 2026-03-27

### Breaking Changes
- Replaced vendored neon-js 3.x with `@cityofzion/neon-js@5.x` from npm
- Configuration validation now rejects invalid values at startup
- Rate limiting now enforced (was previously configured but ignored)
- Package no longer bundles neon-js or ships config/examples in npm tarball

### Improvements
- Full TypeScript type safety — zero `any` types in production code
- Proper neon-js types flow through entire codebase
- Rate limiting integrated into HTTP and MCP request pipelines
- Log rotation (10MB max, 3 rotated files)
- Config validation at startup with clear error messages
- Clean npm package surface (only dist/, README, LICENSE)

### Fixes
- Fixed rate limiter config access (was reading wrong config path)
- Fixed logger config access (was casting config to any)

## [1.7.3] - 2026-03-10

### 🐛 Fixes
- Updated the Docker build contexts to copy the vendored NeonJS runtime before `npm ci`, so CI release workflows can build and publish from the patched dependency graph.
- Preserved the zero-vulnerability dependency graph while fixing the remaining `v1.7.2` workflow blocker.

## [1.7.2] - 2026-03-10

### 🐛 Fixes
- Added the vendored NeonJS runtime bundle files to source control so CI and npm installs can resolve the local `file:vendor/neon-js` dependency during build and publish workflows.
- Preserved the dependency vulnerability remediation from the previous patch while fixing the broken `v1.7.1` release packaging path.

## [1.7.1] - 2026-03-10

### 🐛 Fixes
- Remediated all GitHub-reported and `npm audit` dependency vulnerabilities in the published dependency graph.
- Vendored the NeonJS runtime bundle to remove the vulnerable published `@cityofzion/neon-js` transitive dependency chain while preserving the existing runtime API used by the server.
- Updated MCP protocol-compliance and stress tests to align with the current SDK error-response semantics after the dependency refresh.

## [1.7.0] - 2026-03-10

### 🚀 New Features
- Added exact-name contract resolution through `https://api.n3index.dev` so contracts can be addressed by local known name, exact remote name, Neo address, or script hash.
- Added a public `get_contract_status` MCP tool and matching HTTP status route for on-chain contract inspection.

### ✨ Enhancements
- Expanded the live MCP stdio surface to 27 tools and aligned the handler, HTTP, and stdio registrations.
- Hardened HTTP contract routes to support encoded contract names such as `Flamingo%20USD`.
- Refreshed the website and docs so active public pages reflect the shipped tool/resource counts and contract interaction flow.

### 🐛 Fixes
- Fixed unsafe fuzzy remote name matches by failing closed on ambiguous or partial contract names.
- Fixed N3Index metadata cache poisoning after transient upstream failures by allowing retry after rejected fetches.
- Fixed contract status handling so RPC/network failures are surfaced instead of being mislabeled as `not_deployed`.
- Fixed unresolved HTTP contract references to return a resource-level `404` response instead of a generic `500`.

## [1.6.4] - 2026-03-06

### ✨ Enhancements
- Hardened the published npm package surface with explicit entry metadata and a tight runtime file allowlist.
- Added a built-artifact MCP smoke test to CI so the compiled `dist/index.js` server is validated after each build.
- Extracted MCP resource registration into `src/handlers/resource-handler.ts` while preserving public resource URIs and payload shapes.

### 🐛 Fixes
- Fixed clean-checkout packaging by rebuilding `dist` during `prepack`, so `npm pack --dry-run` and releases always include compiled output.
- Refreshed release docs and scripts to reflect package-driven server versioning via `src/version.ts` instead of manual `src/index.ts` edits.

## [1.6.0] - 2025-06-25

### 🚀 Major Features Added
- **Enterprise-Grade CI/CD Pipeline**: Complete GitHub Actions workflow with multi-stage testing, building, and deployment
- **Comprehensive Docker Infrastructure**: Production and development Docker environments with multi-stage builds
- **Project Organization**: Restructured project with proper folder hierarchy (docker/, docs/, scripts/)
- **Automated Publishing**: NPM and Docker Hub publishing on releases with proper versioning

### ✨ New Features
- **Multi-Environment Docker Support**: Separate development and production Docker configurations
- **Automated Build Scripts**: Smart Docker build scripts with environment-specific .dockerignore handling
- **Monitoring Stack**: Prometheus and Grafana integration for production deployments
- **Security Auditing**: Automated vulnerability scanning and dependency checks in CI/CD
- **Modern Docker Compose**: Updated to use `docker compose` syntax (Docker Compose V2)

### 🔧 Infrastructure Improvements
- **GitHub Actions Workflow**: 
  - Matrix testing across Node.js 18.x, 20.x, 22.x
  - Multi-stage pipeline: Test → Build → Security → Docker → Publish → Deploy
  - Environment protection for production deployments
  - Automated Docker image building and testing
- **Docker Enhancements**:
  - Multi-stage production builds with security best practices
  - Development images with hot reload and debugging support
  - Optimized .dockerignore files for different build contexts
  - Health checks and proper signal handling with dumb-init
- **Build System**:
  - Automated build scripts with multiple options
  - Environment-specific configuration handling
  - Proper TypeScript compilation in Docker builds

### 📚 Documentation
- **Comprehensive Guides**: 
  - `DOCKER.md` - Complete Docker usage guide (318 lines)
  - `WORKFLOW.md` - CI/CD pipeline documentation (120 lines)
  - `EXAMPLES.md` - Practical usage examples (334 lines)
  - `PRODUCTION_CHECKLIST.md` - Deployment checklist (285 lines)
- **Project Structure**: Clear organization with docs/, docker/, scripts/ folders
- **API Documentation**: Updated with new deployment and usage patterns

### 🛠️ Technical Improvements
- **Test Infrastructure**: 
  - Separated unit tests from integration tests
  - Improved test validation (191 tests passing with robust error handling)
  - Coverage reporting integration with Codecov
- **Build Process**:
  - Fixed TypeScript compilation in Docker builds
  - Proper dependency management for production vs development
  - Optimized build caching and layer management
- **Configuration Management**:
  - Enhanced configuration with rate limiting and logging options
  - Environment-specific Docker configurations
  - Proper secrets management for CI/CD

### 🔒 Security Enhancements
- **Container Security**: Non-root user execution, minimal attack surface
- **Dependency Auditing**: Automated security scanning in CI/CD pipeline
- **Secrets Management**: Proper handling of NPM tokens and Docker credentials
- **Network Security**: Isolated container networking with proper port exposure

### 🐛 Bug Fixes
- **Docker Build Issues**: 
  - Fixed `tsc: not found` error in production builds
  - Resolved tests directory exclusion in development builds
  - Fixed `docker-compose: command not found` in GitHub Actions
- **Test Validation**: Corrected test scenarios to properly validate error conditions
- **Asset Hash Consistency**: Fixed Neo N3 testnet asset hash inconsistencies
- **Version Synchronization**: Aligned server version with package.json

### 📦 Dependencies
- **Updated MCP SDK**: Using @modelcontextprotocol/sdk ^1.9.0
- **Modern Docker**: Support for Docker Compose V2 syntax
- **Node.js Support**: Tested compatibility with Node.js 18.x, 20.x, 22.x
- **Build Tools**: Enhanced TypeScript and Jest configurations

### 🔄 Breaking Changes
- **Docker Compose**: Changed from `docker-compose` to `docker compose` command
- **File Structure**: Moved Docker files to `docker/` folder, documentation to `docs/`
- **Build Scripts**: Updated paths and references due to file reorganization

### 📈 Performance Improvements
- **Docker Builds**: Multi-stage builds reduce final image size
- **CI/CD Pipeline**: Parallel job execution and optimized caching
- **Test Execution**: Separated test types for faster feedback loops

### 🎯 Developer Experience
- **Automated Scripts**: One-command Docker builds and deployments
- **Hot Reload**: Development Docker environment with live code reloading
- **Debugging Support**: Development containers with debugging capabilities
- **Clear Documentation**: Step-by-step guides for all deployment scenarios

---

## [1.5.0] - Previous Release

### Features
- Neo N3 blockchain integration with MCP protocol
- Multi-network support (mainnet/testnet)
- Comprehensive tool and resource implementations
- Robust validation and error handling

### Technical Details
- MCP SDK 1.9.0 integration
- TypeScript implementation with comprehensive testing
- Neo N3 asset management and transaction handling
- Contract interaction capabilities

---

## Version Numbering

This project follows [Semantic Versioning](https://semver.org/):
- **MAJOR** version for incompatible API changes
- **MINOR** version for backwards-compatible functionality additions  
- **PATCH** version for backwards-compatible bug fixes

## Release Process

1. Update version in `package.json` and `package-lock.json`
2. Confirm `src/version.ts` still derives the server version from `package.json`
3. Update this CHANGELOG.md with new features and changes
4. Create a GitHub release with the version tag
5. Automated CI/CD pipeline handles building and publishing
6. Docker images are automatically published to Docker Hub
7. NPM package is automatically published to npm registry

## Contributing

See our contribution guidelines for information on how to contribute to this project and follow our release process.
