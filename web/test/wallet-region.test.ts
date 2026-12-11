import { expect, test } from "bun:test";
import { walletRegionForTimeZone } from "../lib/wallet-region";

test.each([
  ["America/Los_Angeles", -480, "us"],
  ["America/New_York", -300, "us"],
  ["America/Sao_Paulo", -180, "us"],
  ["Pacific/Honolulu", -600, "us"],
  ["Atlantic/Azores", -60, "eu"],
  ["Europe/London", 0, "eu"],
  ["Europe/Berlin", 60, "eu"],
  ["Africa/Lagos", 60, "eu"],
  ["Asia/Dubai", 240, "eu"],
  ["Asia/Kabul", 270, "eu"],
  ["Asia/Karachi", 300, "ap"],
  ["Asia/Kolkata", 330, "ap"],
  ["Asia/Singapore", 480, "ap"],
  ["Australia/Sydney", 600, "ap"],
  ["Pacific/Auckland", 720, "ap"],
] as const)("%s (UTC%+d minutes) uses the %s indexer", (timeZone, minutesEastOfUtc, region) => {
  expect(walletRegionForTimeZone(timeZone, minutesEastOfUtc)).toBe(region);
});

test.each(["UTC", "Etc/UTC", "Etc/GMT+5", undefined])("an uninformative time zone (%s) keeps the US default", timeZone => {
  expect(walletRegionForTimeZone(timeZone, 0)).toBe("us");
});
