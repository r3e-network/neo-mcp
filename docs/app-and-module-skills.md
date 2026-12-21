# NeoOS App and Module Skills

NeoOS exposes declarative skills as discovery metadata. An app or game declares a
skill in its signed release manifest and groups one or more capability IDs from
that same release. A skill cannot create a capability, widen a permission, sign a
transaction, or broadcast one.

## Discovery contract

- `list_apps` discovers published apps and games.
- `list_skills` discovers the skills attached to those releases and supports
  `appId`, `query` and `network` filters. Each row includes the networks shared
  by every action in the skill.
- `get_app_capabilities` returns the complete capability and skill declaration,
  including release provenance. Check `capabilityNetworks[actionId]` for the
  networks that match the action, app, release and fixed contract address.
- `draft_app_intent` validates a user request against the declared capability
  schema and creates an unsigned review draft. Pass the user’s chosen `network`.
  If a default is unsupported, present the available networks for selection.

The MCP server validates catalog and manifest identity, capability parity, closed
input schemas, duplicate IDs, capability references, field limits, and release
digests before returning a skill. Invalid or divergent metadata fails closed.

For Neo Swap 1.3.1-rc.12, both quote and swap drafts check the exact signed
release's prefill rules. Use whole NEO, up to eight decimal places for GAS,
and up to six for USDT. Choose two different assets with at least one Neo N3
leg. Show the field in `validation.errors` to the user before proceeding.
A valid draft still requires a fresh provider quote and wallet confirmation
for an exchange.

The Wallet Health balance reader checks the N3 address supplied in
`accountAddress`. ProfitAnchor and TrustAnchor use `walletAddress` for
statistics, including their operator consoles. Ask the user to recheck an
invalid address. Never substitute a different recipient or account.

A Time Capsule title can contain up to 100 UTF-16 code units after trimming.
Some emoji use two or more units. Ask for a shorter title if necessary and
preserve the original text for review. These draft checks apply to matching
signed releases only. They do not establish ownership or authorize an action.

## Module skills

The same `skill-manifest.v1` schema supports platform modules. Module discovery
must use a separately published, content-addressed module catalog with the same
release identity checks. Until that catalog is published, module manifests are
schema-valid source material only and are not advertised as callable MCP skills.

## Trust boundary

Skills are a routing and explanation layer. Authorization remains in the AA and
platform contract layers; eligibility remains in DID and application policy
layers. A discovered skill is therefore safe to expose to an assistant without
turning catalog metadata into authority.
