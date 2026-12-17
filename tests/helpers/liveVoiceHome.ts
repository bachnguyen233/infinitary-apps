import type { AccountRecord } from "../../src/core/pi/accountVault";
import { openDatabase } from "../../src/core/storage/db";
import { SettingsStore } from "../../src/core/storage/settingsStore";
import { GROK_VOICE_MODEL, LIVE_VOICE_APPROVAL_VERSION } from "../../src/shared/liveVoice";
import { seedAccountAuth, seedAccountRegistry, seedAccountStore } from "../e2e/accountFixtures";
import { MOCK_MODEL_ID, MOCK_PROVIDER_ID } from "../e2e/mockModels";

/** A Grok subscription sign-in, on, whose session token is a made-up one, for the registry the caller seeds. */
export function seedGrokSubscription(userDataDir: string): AccountRecord {
  seedAccountStore(userDataDir, "xai", "acct-grok");
  seedAccountAuth(userDataDir, "xai", "acct-grok", {
    xai: {
      type: "oauth",
      access: "grok-session-made-up-for-tests",
      refresh: "r",
      expires: Date.now() + 30 * 24 * 60 * 60 * 1000,
    },
  });
  return {
    id: "acct-grok",
    providerId: "xai",
    kind: "subscription_oauth",
    label: "Personal",
    enabled: true,
    createdAt: Date.parse("2026-08-01T00:00:00Z"),
  };
}

/**
 * A first mate's computer where a person signed in to Grok and picked Grok
 * Voice, as Settings leaves it after the approval screen and test call
 * (docs/live-voice.md, "Settings"); the voice itself is the test's
 * `VoiceStandIn`. The first mate is kept on the mock provider: left to
 * choose, it takes the subscription and sends its turns to the real xAI.
 */
export function seedGrokVoicePicked(userDataDir: string): void {
  seedAccountRegistry(userDataDir, [seedGrokSubscription(userDataDir)]);
  const db = openDatabase(userDataDir);
  const settings = new SettingsStore(db);
  settings.setLiveVoice({
    version: 1,
    pick: { source: "xai", model: GROK_VOICE_MODEL },
    approvals: { xai: LIVE_VOICE_APPROVAL_VERSION },
  });
  settings.setFirstmateModel({ provider: MOCK_PROVIDER_ID, id: MOCK_MODEL_ID });
  db.close();
}
