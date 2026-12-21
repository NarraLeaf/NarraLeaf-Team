/**
 * Which addresses count as this server's own network.
 *
 * The question is asked before the server posts to an address somebody else chose (a webhook, a
 * push endpoint), so every way of writing a private address has to get the same answer. An IPv6
 * address can carry an IPv4 one inside it, and several of those forms are routed to the IPv4
 * address they carry.
 */
import { describe, expect, it } from "vitest";

import { inCidr, isPrivateAddress, parseCidr, parseIp, type Cidr } from "../src/identity/policy.js";

describe("an IPv4 address written inside an IPv6 one", () => {
  it("is read as the IPv4 address when it is the mapped form, however it is spelt", () => {
    // What the URL parser turns `[::ffff:127.0.0.1]` into, which is how this was reached.
    expect(parseIp("::ffff:7f00:1")).toEqual({ family: 4, bytes: Uint8Array.from([127, 0, 0, 1]) });
    expect(parseIp("::ffff:127.0.0.1")).toEqual({ family: 4, bytes: Uint8Array.from([127, 0, 0, 1]) });
    expect(parseIp("0:0:0:0:0:ffff:a9fe:a9fe")).toEqual({ family: 4, bytes: Uint8Array.from([169, 254, 169, 254]) });
    expect(inCidr("::ffff:a00:1", parseCidr("10.0.0.0/8") as Cidr)).toBe(true);
  });

  it("is private when the address it carries is", () => {
    for (const address of [
      "::ffff:7f00:1", // loopback, mapped
      "::ffff:a9fe:a9fe", // link-local (a cloud's metadata address), mapped
      "::ffff:c0a8:101", // 192.168.1.1, mapped
      "::7f00:1", // the deprecated "compatible" form
      "64:ff9b::7f00:1", // through a NAT64 gateway
      "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::a00:1", // the local-use NAT64 prefix
      "2002:7f00:1::1", // 6to4
      "2002:c0a8:101::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it("is public when the address it carries is", () => {
    for (const address of ["::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1"]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it("leaves ordinary addresses as they were", () => {
    for (const address of ["8.8.8.8", "2606:4700:4700::1111", "2a00:1450:4001:81b::200e"]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
    for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "::", "fd00::1", "fe80::1", "not an address"]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });
});
