import { expect, test } from "bun:test";
import { connectSources, ENVIRONMENTS, SHARED_CONNECT_SRC, type ProtocolEnvironment } from "../../config/environment";
import { renderHeadersFile, securityHeaders } from "../../config/security-headers";

const environments = Object.keys(ENVIRONMENTS) as ProtocolEnvironment[];

/** Every URL an environment's build may contact. */
function urls(environment: ProtocolEnvironment): string[] {
  const config = ENVIRONMENTS[environment];
  return [config.appOrigin, config.signupServiceOrigin, ...config.connectSrc, ...(config.selfieEnrollment ? [config.selfieEnrollment.endpoint] : []),
    ...(config.debugReports ? [config.debugReports.apiOrigin, config.debugReports.uploadOrigin] : [])];
}

const STAGING_HOSTS = [
  /(^|[.-])stag(e|ing)([.-]|$)/, // selfie-enrollment-stage.…, staging.world.oprf…, staging-bridge…
  /(^|\.)worldcoin\.dev$/,
  /(^|\.)toolsforhumanity\.dev$/,
];

test("production never points at a staging service", () => {
  for (const url of urls("production")) {
    const host = new URL(url).hostname;
    for (const pattern of STAGING_HOSTS) expect({ url, staging: pattern.test(host) }).toEqual({ url, staging: false });
  }
});

test("production never builds in the PoseGuard capture diagnostics", () => {
  expect(ENVIRONMENTS.production.poseGuardDiagnostics).toBe(false);
});

test("staging and production share no protocol service", () => {
  const production = new Set(urls("production"));
  for (const url of urls("staging")) expect({ url, shared: production.has(url) }).toEqual({ url, shared: false });
});

test("only environment-neutral services are shared, and they are not staging-only", () => {
  for (const url of SHARED_CONNECT_SRC) {
    expect(new URL(url).protocol).toBe("https:");
    for (const environment of environments) expect(ENVIRONMENTS[environment].connectSrc).not.toContain(url);
  }
});

test("each environment's CSP allows exactly its own services", () => {
  for (const environment of environments) {
    const other = environments.find(candidate => candidate !== environment)!;
    const csp = securityHeaders(environment)["Content-Security-Policy"];
    const connectSrc = csp.split("; ").find(directive => directive.startsWith("connect-src "))!.split(" ").slice(1);
    expect(connectSrc).toEqual(["'self'", "blob:", ...connectSources(environment)]);
    for (const url of ENVIRONMENTS[other].connectSrc) expect(connectSrc).not.toContain(url);
    const signupOrigin = ENVIRONMENTS[environment].signupServiceOrigin;
    expect(signupOrigin).toBe(new URL(signupOrigin).origin);
    expect(connectSrc).toContain(signupOrigin);
    expect(connectSrc).not.toContain(ENVIRONMENTS[other].signupServiceOrigin);
  }
});

test("debug report uploads reach only their environment's presign API and bucket", () => {
  const staging = securityHeaders("staging")["Content-Security-Policy"];
  expect(ENVIRONMENTS.staging.debugReports).toEqual({
    apiOrigin: "https://app.stage.orb.worldcoin.org",
    uploadOrigin: "https://wld-ml-face-auth-debug-reports-eu-central-1-stage.s3.eu-central-1.amazonaws.com",
  });
  for (const origin of Object.values(ENVIRONMENTS.staging.debugReports!)) {
    expect(origin).toBe(new URL(origin).origin);
    expect(staging).toContain(` ${origin}`);
  }
  // Production uploads stay off, so its CSP allows neither host.
  expect(ENVIRONMENTS.production.debugReports).toBeNull();
  const production = securityHeaders("production")["Content-Security-Policy"];
  expect(production).not.toContain("orb.worldcoin.org");
  expect(production).not.toContain("amazonaws.com");
});

test("TEE policies, when enabled, use wss and full SHA-384 measurements", () => {
  for (const environment of environments) {
    const policy = ENVIRONMENTS[environment].selfieEnrollment;
    if (policy === null) continue;
    expect(new URL(policy.endpoint).protocol).toBe("wss:");
    expect(policy.releases.length).toBeGreaterThan(0);
    for (const release of policy.releases) {
      for (const pcr of [release.pcr0, release.pcr1, release.pcr2]) expect(pcr).toMatch(/^[0-9a-f]{96}$/);
    }
  }
});

test("the generated _headers file applies every security header within Cloudflare's line limit", () => {
  for (const environment of environments) {
    const lines = renderHeadersFile(environment).trimEnd().split("\n");
    expect(lines).toEqual([
      "/*",
      ...Object.entries(securityHeaders(environment)).map(([name, value]) => `  ${name}: ${value}`),
      // A request link's query holds the bridge key, and any path can serve the app.
      "  Cache-Control: no-store",
      "/assets/*",
      "  ! Cache-Control",
      "  Cache-Control: public, max-age=0, must-revalidate",
      "/fonts/*",
      "  ! Cache-Control",
      "  Cache-Control: public, max-age=0, must-revalidate",
    ]);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(2_000);
  }
});
