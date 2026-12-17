import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import { ProtectedSecrets } from "./protected";
import { SecretRequests } from "./requests";

// Intent: INF-7917's approved plan, part 2 - a start the system refuses ends
// unavailable with its code, never an unknown outcome (docs/secrets.md, "Why a
// run failed"). Only a Mac refuses this one: Node starts a program with
// posix_spawn there, and on Linux with execvp, which runs a file with no #!
// line under /bin/sh. It sits apart from protected.test.ts so that file stays
// off the Mac-only list and keeps running on Linux for every change it reads.
describe("a protected run the system refuses to start", () => {
  it.runIf(process.platform === "darwin")(
    "ends unavailable with ENOEXEC when the program is no program this system runs",
    async () => {
      const cwd = realpathSync(scratchDir("secrets-project-"));
      mkdirSync(join(cwd, "scripts"));
      // A file with no #! line: Node's spawn throws this refusal rather than emitting it.
      writeFileSync(join(cwd, "scripts", "no-line"), "echo never\n", { mode: 0o755 });
      const backend = await ProtectedSecrets.open({
        dir: scratchDir("secrets-owner-"),
        custody: disposableCustody(),
        authentication: { available: async () => true, confirm: async () => true },
        environment: () => hostEnv({}),
        initialize: true,
      });
      await backend.putSecret(
        "staging-deploy",
        "Staging deploy token",
        Buffer.from("ghp_invented0StagingDeploy7Q2xV9mK4tR8wL1nB6cZ3"),
        { discoverable: true },
      );
      const requests = new SecretRequests(backend);
      const receipt = await requests.inject({
        id: "deploy-staging",
        reason: "Deploy the reviewed staging build",
        env: { STAGING_DEPLOY_TOKEN: "staging-deploy" },
        argv: ["scripts/no-line"],
        cwd,
      });
      expect(receipt.state).toBe("waiting");
      const pending = requests.pending(receipt.request);
      if (!pending) throw new Error("not waiting");
      const proof = await backend.confirmUse(
        receipt.request,
        pending.digest,
        pending.expires,
        "Run no-line",
      );
      await requests.approve(receipt.request, proof);
      const ended = { state: "unavailable", failure: { reason: "not-started", code: "ENOEXEC" } };
      expect(requests.status(receipt.request)).toMatchObject(ended);
      expect(backend.history()).toMatchObject([ended]);
    },
  );
});
