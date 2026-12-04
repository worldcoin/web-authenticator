import type { WalletRegion } from "../../config/environment";

/**
 * The region nearest this device, from its time zone. Reading it needs no permission, and a
 * wrong guess only costs latency: a failed regional account lookup retries in the US default.
 */
export function deviceWalletRegion(): WalletRegion {
  return walletRegionForTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone, -new Date().getTimezoneOffset());
}

export function walletRegionForTimeZone(timeZone: string | undefined, minutesEastOfUtc: number): WalletRegion {
  // Privacy modes report UTC, which says nothing about where the device is.
  if (!timeZone || timeZone === "UTC" || timeZone.startsWith("Etc/")) return "us";
  // The Americas (UTC−3 and west) → US; Europe, Africa and the Middle East → EU; South Asia eastward → AP.
  if (minutesEastOfUtc <= -180) return "us";
  if (minutesEastOfUtc < 300) return "eu";
  return "ap";
}
