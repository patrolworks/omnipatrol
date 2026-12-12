import { expect, test } from "bun:test";
import { addressOf } from "./address.ts";

test("the address is the one the deploy gives this service", () => {
  expect(addressOf({ PATROL_OMNIPATROL_HOST: "127.0.0.1", PATROL_OMNIPATROL_PORT: "3204" })).toEqual({
    host: "127.0.0.1",
    port: 3204,
  });
});

test("the host defaults to the loopback and the port is required", () => {
  expect(addressOf({ PATROL_OMNIPATROL_PORT: "3204" }).host).toBe("127.0.0.1");
  expect(() => addressOf({})).toThrow("PATROL_OMNIPATROL_PORT must specify a TCP port");
  for (const value of ["", "0", "65536", "abc", "3204 ", "-1", "12.5"])
    expect(() => addressOf({ PATROL_OMNIPATROL_PORT: value })).toThrow("PATROL_OMNIPATROL_PORT");
});

test("a host that is not the loopback is refused", () => {
  for (const host of ["0.0.0.0", "192.0.2.10", "example.com", "::"])
    expect(() => addressOf({ PATROL_OMNIPATROL_HOST: host, PATROL_OMNIPATROL_PORT: "3204" })).toThrow("loopback");
});
