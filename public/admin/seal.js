const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export async function seal(device, version, credentials) {
  const key = await crypto.subtle.importKey(
    "spki",
    Uint8Array.from(atob(device.key), (c) => c.charCodeAt(0)),
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );
  const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const proof = crypto.randomUUID();
  const commitment = encode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof)));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aes,
    new TextEncoder().encode(JSON.stringify({ version, credentials, proof })),
  );
  const wrapped = await crypto.subtle.encrypt(
    { name: "RSA-OAEP" },
    key,
    await crypto.subtle.exportKey("raw", aes),
  );
  return { commitment, key: encode(wrapped), iv: encode(iv), ciphertext: encode(ciphertext) };
}
