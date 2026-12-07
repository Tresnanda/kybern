import assert from "node:assert/strict";
import test from "node:test";
import {
  capabilityPart,
  commandText,
  composerTrigger,
  replaceComposerTrigger,
} from "../src/state/capabilities.ts";
import { parsePairingInvitation } from "../../../packages/kybern-client/src/address.ts";
test("plugins retain their native mention wire format and display name", () => {
  assert.deepEqual(
    capabilityPart({
      scope: "plugin",
      name: "figma",
      display_name: "Figma",
      path: "/plugins/figma",
      enabled: true,
    }),
    {
      type: "mention",
      name: "figma",
      display_name: "Figma",
      path: "/plugins/figma",
    },
  );
});
test("skills retain their file path and commands remain editable text", () => {
  assert.deepEqual(
    capabilityPart({
      scope: "project",
      name: "review",
      path: "/project/SKILL.md",
      enabled: true,
    }),
    { type: "skill", name: "review", path: "/project/SKILL.md" },
  );
  assert.equal(commandText("/review"), "/review ");
});
test("QR scanning accepts pairing links and rejects unrelated codes", () => {
  const link =
    "kybern://pair?url=" +
    encodeURIComponent("http://127.0.0.1:4199") +
    "&code=123456&environment=test-env";
  assert.equal(parsePairingInvitation(link)?.environmentId, "test-env");
  assert.equal(parsePairingInvitation("https://example.com"), null);
  assert.equal(parsePairingInvitation("kybern://pair?code=123456"), null);
});

test("typing triggers suggestions at the caret and preserves surrounding text", () => {
  const text = "Please use $review then continue";
  const end = text.indexOf(" then");
  const trigger = composerTrigger(text, { start: end, end });
  assert.deepEqual(trigger, {
    marker: "$",
    query: "review",
    start: 11,
    end: 18,
  });
  assert.deepEqual(replaceComposerTrigger(text, trigger), {
    text: "Please use  then continue",
    caret: 11,
  });
  assert.equal(
    composerTrigger("mail@company.com", { start: 16, end: 16 }),
    null,
  );
  assert.equal(composerTrigger("$review", { start: 0, end: 7 }), null);
  const file = "@src/features/Composer";
  assert.equal(
    composerTrigger(file, { start: file.length, end: file.length }).query,
    "src/features/Composer",
  );
  assert.equal(composerTrigger("/review", { start: 7, end: 7 }).marker, "/");
});

test("connector login links wait for complete lines and reject credential-bearing URLs", async () => {
  const { connectorLoginOutput } = await import("../../../packages/kybern-client/src/connectorLogin.ts");
  const read = connectorLoginOutput();
  const output = text => read(btoa(text));
  assert.equal(output("\x1b[32mOpen: https://auth.example.test/authorize?state="), null);
  assert.equal(output("abc&scope=read\x1b[0m\r\n"), "https://auth.example.test/authorize?state=abc&scope=read");
  assert.equal(connectorLoginOutput()(btoa("https://user:secret@example.test/\n")), null);
  assert.equal(connectorLoginOutput()(btoa("javascript:alert(1)\n")), null);
});

test("an attachment mentioned as @image1 rides after its mention; the rest lead the message", async () => {
  const { buildStructuredTextParts } = await import("../../../packages/kybern-client/src/composerTokens.ts");
  const { withAttachments } = await import("../src/state/capabilities.ts");
  const shot = { type: "attachment", asset_id: "a1", name: "shot.png", media_type: "image/png", size: 1 };
  const log = { type: "attachment", asset_id: "a2", name: "log.txt", media_type: "text/plain", size: 1 };
  const refs = [{ token: "@image1", part: shot }, { token: "@file1", part: log }];
  const parts = withAttachments([shot, log], buildStructuredTextParts("Why is @image1 blank?", new Set(), [], [], refs));
  assert.deepEqual(parts, [log, { type: "text", text: "Why is @image1" }, shot, { type: "text", text: " blank?" }]);
  // Nothing mentioned: every attachment leads, exactly once.
  assert.deepEqual(withAttachments([shot, log], buildStructuredTextParts("Look", new Set(), [], [], refs)), [shot, log, { type: "text", text: "Look" }]);
});
