import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { decryptJson, encryptJson } from "../src/lib/crypto";
import {
  digest,
  validCredentials,
  verifyLogin,
  type AccountControl,
  type Credentials,
  type DeviceChange,
} from "../src/panel/shared";

interface LocalAccount {
  privateKey: string;
  publicKey: string;
  fingerprint: string;
  active?: { version: string; credentials: Credentials };
  staged?: { version: string; credentials?: Credentials; status: string; changed: boolean; proof: string };
}

const encode = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64");
const decode = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));

export async function loadAccount(file: string, key: string): Promise<LocalAccount | undefined> {
  try {
    const box = JSON.parse(await readFile(file, "utf8"));
    return await decryptJson<LocalAccount>(box.ciphertext, box.iv, key);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot open the encrypted device account");
  }
}
async function saveAccount(file: string, key: string, account: LocalAccount) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + crypto.randomUUID();
  await writeFile(tmp, JSON.stringify(await encryptJson(account, key)), { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
}
export async function provisionDevice(file: string, key: string) {
  const existing = await loadAccount(file, key);
  if (existing) return existing;
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 3072,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["encrypt", "decrypt"],
  )) as CryptoKeyPair;
  const publicKey = encode((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer);
  const account: LocalAccount = {
    privateKey: encode((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer),
    publicKey,
    fingerprint: await digest(publicKey),
  };
  await saveAccount(file, key, account);
  return account;
}

async function openEnvelope(device: LocalAccount, change: DeviceChange) {
  const priv = await crypto.subtle.importKey(
    "pkcs8",
    decode(device.privateKey),
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["decrypt"],
  );
  const box = change.envelope;
  const rawKey = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, priv, decode(box.key));
  const value = await decryptJson<{ version: string; credentials: Credentials; proof: string }>(
    box.ciphertext,
    box.iv,
    encode(rawKey),
  );
  if (value.version !== change.version || !validCredentials(value.credentials))
    throw new Error("Invalid change");
  if (typeof value.proof !== "string" || value.proof.length !== 36) throw new Error("Missing receipt");
  return value;
}

// Persist the attempt before contacting UM. On a lost acknowledgement only the
// signed verdict is resent. A crash during login fails closed instead of retrying.
export async function reconcileAccount(
  file: string,
  key: string,
  device: LocalAccount | undefined,
  control: AccountControl,
  legacy: Credentials,
  report: (data: Record<string, unknown>) => Promise<void>,
  fetchImpl?: typeof fetch,
): Promise<Credentials | null> {
  if (!device) return control.version === "0" && !control.pending ? legacy : null;
  if (
    control.version !== device.active?.version &&
    device.staged?.version === control.version &&
    device.staged.status === "ok" &&
    device.staged.credentials
  ) {
    device.active = { version: control.version, credentials: device.staged.credentials };
    delete device.staged;
    await saveAccount(file, key, device);
  }
  const pending = control.pending;
  if (!pending) {
    if (device.staged) {
      delete device.staged;
      await saveAccount(file, key, device);
    }
    if (control.version === "0") return device.active ? null : legacy;
    return device.active?.version === control.version && device.fingerprint === control.deviceId
      ? device.active.credentials
      : null;
  }
  if (pending.deviceId !== device.fingerprint) return null;
  if (device.staged?.version !== pending.version) {
    const { credentials, proof } = await openEnvelope(device, pending);
    const previous = device.active?.credentials ?? legacy;
    const changed = previous.username !== credentials.username;
    device.staged = { version: pending.version, proof, changed, status: "FAILED" };
    await saveAccount(file, key, device);
    const status =
      changed && !pending.confirmed ? "CONFIRM" : await verifyLogin(credentials, "pooya", fetchImpl);
    device.staged.status = status;
    if (status === "ok") device.staged.credentials = credentials;
    await saveAccount(file, key, device);
  }
  const { version, status, changed, proof } = device.staged;
  await report({ action: "verified", version, deviceId: device.fingerprint, status, changed, proof });
  return null;
}
