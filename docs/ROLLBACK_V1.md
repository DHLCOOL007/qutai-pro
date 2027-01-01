# Qutai Pro V1 rollback

How to go back from the Checkpoint 4 (V1) build to an earlier build,
and what happens to data. Bundle id stays `com.dhl.qutai.pro`,
`EXPO_PUBLIC_PRO_MODE=off`, entitlements stay the empty/free-sideload
set in every build named here, so a rollback IPA installs over the
current one with the same signing identity.

## Targets

| Target | Commit | What it is |
| --- | --- | --- |
| Phase 1 baseline | `3c8ddbb` | Clean baseline before the agent web view: no Agent Tab, no policy kernel, no QA screen. Last pre-agent IPA. |
| Checkpoint 2A | `6e78f39` | Dedicated agent WKWebView module only. |
| Checkpoint 2B | `ffcb4a4` | Bundled runtime, Agent Tab, local extraction. |
| Checkpoint 3 | `3637148` | Policy kernel, WAL ledger, privacy, protected transport. |
| Checkpoint 4 | (this build) | Workflows, Core 25, V1 Diagnostics & QA, startup credential copy. |

Checkpoints 2A/2B/3 were pushed with `[skip ci]`, so no IPA was built
for them; the only ready-made earlier IPA is the Phase 1 one from the
GitHub Release (`latest` before the Checkpoint 4 build replaced it —
check the release asset's date/size, or rebuild from the commit
below).

## Option A: reinstall the prior IPA

1. Download the earlier `Qutai-Pro-unsigned.ipa` (GitHub Release asset
   from before the V1 build, or an artifact you kept).
2. Sign/sideload it the same way as the current build, over the
   existing app. Do not delete the app first: deleting wipes the
   container (settings, keys in SecureStore, history, tabs).
3. Launch and confirm Settings shows no "V1 Diagnostics & QA" row
   (Phase 1) and ordinary/private browsing works.

## Option B: rebuild from a commit

```bash
git checkout 3c8ddbb   # or 6e78f39 / ffcb4a4 / 3637148
```

Then either push that commit to `main` (CI builds and publishes the
IPA exactly as for V1; the workflow is unchanged across these
commits) or build locally with the same steps CI uses
(`EXPO_PUBLIC_PRO_MODE=off npx expo prebuild --platform ios --clean`,
`pod install`, unsigned Release `xcodebuild`). To return to V1,
check out the Checkpoint 4 commit and repeat.

Do not edit `.github/workflows/build-ios-ipa.yml` as part of a
rollback; it is identical for every target above.

## Data safety

- **Settings and API keys (SecureStore):** untouched by rollback.
  Checkpoint 4 copies protected-provider keys into the native
  Keychain at startup and deliberately does not wipe the SecureStore
  copy, so the legacy assistant keeps working on any earlier build.
  The extra Keychain entries are inert on builds that never read
  them; they are this-device-only and are removed with the app.
- **Action ledger (SQLite WAL, Checkpoint 3+):** an earlier build
  simply does not open it. Rolling forward again reconciles any
  DISPATCHING/VERIFYING rows to UNKNOWN_OUTCOME before new work;
  nothing is replayed and no approval is reinstated. Do not delete
  the ledger file by hand — an UNKNOWN_OUTCOME row is the record
  that an action may already have happened.
- **Workflows:** stored as validated JSON data. Earlier builds ignore
  them; a later restore re-validates and drops anything invalid.
  No workflow can carry code, destinations or permissions, so a
  restored workflow is never more powerful than the schema allows.
- **Private data:** private tasks/sessions are memory-only with a
  non-persistent store in every checkpoint; there is nothing to roll
  back and nothing persists across the downgrade.
- **Browsing data:** ordinary/private browsing uses the shared
  system website data store, untouched by the agent module in every
  build. A rollback does not clear cookies or history; clearing is
  only via Settings › Privacy as usual.
- **QA reports / CSV exports:** plain files you shared out of the
  app; they contain fixture results and counts, no keys.

## After rolling back

- Confirm the app version/build in Settings › About matches the
  target.
- Confirm a provider key still works in the assistant (it reads
  SecureStore, which rollback never touched).
- If you roll forward to V1 again, startup credential migration is
  idempotent: providers already in the Keychain are skipped.
