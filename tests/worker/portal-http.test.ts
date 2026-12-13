import { expect, it } from "vitest";
import { CookieJar } from "../../src/portal/cookie-jar";
import { PortalHttpClient } from "../../src/portal/http";

it.each(["https://vu.um.ac.ir/my/", "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php"])(
  "calls workerd fetch with its native receiver for %s",
  async (url) => {
    const page = await new PortalHttpClient(new CookieJar()).get(url);
    expect(page.text).toBe(new URL(url).hostname);
  },
);

it("reports the transport cause without logging query secrets or raw exception details", async () => {
  const client = new PortalHttpClient(new CookieJar(), {
    fetchImpl: async () => { throw new TypeError("Illegal invocation: cookie=private"); },
  });
  await expect(client.get("https://vu.um.ac.ir/my/?sesskey=secret")).rejects.toMatchObject({
    code: "NETWORK",
    message: "Network error fetching vu.um.ac.ir (ILLEGAL_INVOCATION)",
  });
});
