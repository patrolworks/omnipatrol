import { expect, test } from "bun:test";
import { DATABASE_URL_ENV, loadDatabaseUrl, parseDatabaseUrl } from "./database.ts";

const VALID = "postgres://patrol:secret@127.0.0.1:5432/omnipatrol";

test("a postgres URL with a host and a database is accepted", () => {
  expect(parseDatabaseUrl(VALID)).toBe(VALID);
  expect(parseDatabaseUrl("postgresql://patrol@127.0.0.1/omnipatrol")).toBe("postgresql://patrol@127.0.0.1/omnipatrol");
  expect(loadDatabaseUrl({ [DATABASE_URL_ENV]: VALID })).toBe(VALID);
});

test("a missing or malformed URL is refused without repeating the value", () => {
  const bad = [
    undefined,
    "",
    "  ",
    "not a url",
    "mysql://patrol@127.0.0.1/omnipatrol",
    "postgres://127.0.0.1",
    "postgres://patrol@127.0.0.1/",
    `${VALID}?sslmode=require`,
    `${VALID}#fragment`,
    `${VALID} extra`,
  ];
  for (const value of bad) {
    let message = "";
    try {
      parseDatabaseUrl(value);
    } catch (error) {
      message = (error as Error).message;
    }
    expect([value, message.length > 0]).toEqual([value, true]);
    expect([value, message.includes("secret")]).toEqual([value, false]);
  }
});
