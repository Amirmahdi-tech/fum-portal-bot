import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadAccount, provisionDevice, reconcileAccount } from "../../relay/account";
import { digest } from "../../src/panel/shared";
import { POOYA_MAIN_FRAME_URL } from "../../src/portal/auth";
// @ts-expect-error Native browser module has no TypeScript build step.
import { seal } from "../../public/admin/seal.js";

it("opens the actual browser envelope on the paired device and retries the receipt without a second login", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "portal-device-"));
  try {
    const file = path.join(folder, "test.enc.json"),
      key = btoa("a".repeat(32));
    const device = await provisionDevice(file, key);
    const version = crypto.randomUUID();
    const credentials = { username: "test-student", password: "private-new-value" };
    const previous = { username: "test-student", password: "private-old-value" };
    const envelope = await seal({ key: device.publicKey }, version, credentials);
    const control = {
      version: "0",
      deviceId: null,
      pending: { deviceId: device.fingerprint, version, envelope, confirmed: false },
    };
    const login = "https://oauth.um.ac.ir/openapi-oauth/login";
    let posts = 0;
    const fakePortal: typeof fetch = async (url, init) => {
      if (String(url) === POOYA_MAIN_FRAME_URL) {
        if (init?.method === "POST") return new Response("سال تحصیلی ۱۴۰۵");
        return new Response(null, { status: 302, headers: { location: login } });
      }
      if (String(url) === login && init?.method === "POST") {
        posts++;
        expect(new URLSearchParams(String(init.body)).get("password")).toBe(credentials.password);
        return new Response(
          '<form method="POST" action="' +
            POOYA_MAIN_FRAME_URL +
            '"><input type="hidden" name="code" value="ok"></form>',
        );
      }
      return new Response(
        '<form method="POST" action="/openapi-oauth/login"><input name="username" type="text"><input type="password" name="password"></form>',
      );
    };
    await expect(
      reconcileAccount(
        file,
        key,
        device,
        control,
        previous,
        async () => {
          throw Error("offline");
        },
        fakePortal,
      ),
    ).rejects.toThrow("offline");
    expect(posts).toBe(1);
    const disk = await readFile(file, "utf8");
    const reloaded = await loadAccount(file, key);
    let ack: Record<string, unknown> = {};
    await reconcileAccount(
      file,
      key,
      reloaded,
      control,
      previous,
      async (data) => {
        ack = data;
      },
      fakePortal,
    );
    expect(ack.status).toBe("ok");
    expect(Buffer.from(await digest(String(ack.proof)), "hex").toString("base64")).toBe(envelope.commitment);
    for (const value of [credentials.username, credentials.password, device.privateKey])
      expect(JSON.stringify([control, disk, ack])).not.toContain(value);
    const active = await reconcileAccount(
      file,
      key,
      reloaded,
      { version, deviceId: device.fingerprint },
      previous,
      async () => {},
      fakePortal,
    );
    expect(active).toEqual(credentials);
    expect(posts).toBe(1);
    expect((await loadAccount(file, key))?.staged).toBeUndefined();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 15000);
