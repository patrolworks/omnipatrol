import { expect, test } from "bun:test";
import { tokensOf } from "./tokens.ts";

const read = "r".repeat(64);
const write = "o".repeat(64);

test("the two credentials the deploy pairs with the shell come from the environment", () => {
  expect(tokensOf({ PATROL_OMNIPATROL_READ_TOKEN: read, PATROL_OMNIPATROL_OPERATOR_TOKEN: write })).toEqual({
    read,
    operator: write,
  });
});

test("a service without its credentials refuses to start, and names neither", () => {
  expect(() => tokensOf({})).toThrow("PATROL_OMNIPATROL_READ_TOKEN");
  expect(() => tokensOf({ PATROL_OMNIPATROL_READ_TOKEN: read })).toThrow("PATROL_OMNIPATROL_OPERATOR_TOKEN");
  expect(() => tokensOf({ PATROL_OMNIPATROL_READ_TOKEN: "   ", PATROL_OMNIPATROL_OPERATOR_TOKEN: write })).toThrow(
    "PATROL_OMNIPATROL_READ_TOKEN",
  );
});

test("a token shorter than the deploy generates is refused, and its value never reaches the message", () => {
  const short = "short-secret";
  try {
    tokensOf({ PATROL_OMNIPATROL_READ_TOKEN: short, PATROL_OMNIPATROL_OPERATOR_TOKEN: write });
    throw new Error("a short token was accepted");
  } catch (error) {
    expect(String(error)).toContain("at least 32 characters");
    expect(String(error)).not.toContain(short);
  }
});
