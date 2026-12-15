export type ProtocolEnvironment = "staging" | "production";
export const WALLET_REGIONS = ["us", "eu", "ap"] as const;
export type WalletRegion = typeof WALLET_REGIONS[number];
export const WEB_ENROLLMENT_CHALLENGE_PATH = "/api/v4/zkp/web-challenge/enrollment";

/** A reviewed `worldcoin/tee-apps` selfie-enrollment client release policy. */
export interface SelfieEnrollmentPolicy {
  /** `wss://` endpoint of the attested enrollment service. */
  readonly endpoint: string;
  /** Accepted Nitro measurements; more than one entry only while a release rolls out. */
  readonly releases: readonly Readonly<{ pcr0: string; pcr1: string; pcr2: string }>[];
}

export interface EnvironmentConfig {
  /** The only origin this build may be served from (plus loopback for staging). */
  readonly appOrigin: string;
  /** World ID RP registry on World Chain (chain 480). */
  readonly rpRegistry: `0x${string}`;
  /** Developer Portal for verifying an app's RP registration, where DeepFace is enabled. */
  readonly proofContextOrigin: string | null;
  /** Signup-service origin for capture submission and credential polling. */
  readonly signupServiceOrigin: string;
  /** Public proof-verification origin that issues signed web enrollment challenges. */
  readonly webChallengeOrigin: string | null;
  /** App backend's PostHog fuzzy batch endpoint. */
  readonly posthogBatchUrl: string;
  /** Origins the page may connect to besides 'self'; becomes CSP `connect-src`. */
  readonly connectSrc: readonly string[];
  /** Attested selfie-enrollment TEE policy, or null while extraction is off for this environment. */
  readonly selfieEnrollment: SelfieEnrollmentPolicy | null;
  /** Builds in the PoseGuard capture diagnostics panel, which keeps the captured face images in browser memory. */
  readonly poseGuardDiagnostics: boolean;
}

function indexerOrigin(environment: ProtocolEnvironment, region: WalletRegion): string {
  const domain = environment === "staging" ? "worldcoin.dev" : "world.org";
  return `https://indexer.${region}.id-infra.${domain}`;
}

// WalletKit opens WebSockets to the OPRF nodes in the browser.
const oprfNodes = (domain: string) => WALLET_REGIONS.flatMap(region =>
  [0, 1, 2, 3, 4].map(node => `wss://node${node}.${region}.${domain}`));

/** World Chain (chain 480) JSON-RPC; both environments' RP registries are deployed there. */
export const WORLD_CHAIN_RPC_URL = "https://worldchain-mainnet.g.alchemy.com/public";

/** Services that are the same for every environment. */
export const SHARED_CONNECT_SRC: readonly string[] = Object.freeze([
  "https://wld-ml-face-engine-public.worldcoin.org", // Public face-engine model CDN.
  new URL(WORLD_CHAIN_RPC_URL).origin,
  // Requests may arrive through either bridge; payloads are end-to-end encrypted.
  "https://bridge.worldcoin.org",
  "https://staging-bridge.worldcoin.org",
]);

/**
 * Everything that differs between staging and production. Each environment must name
 * all of its own services here; `tests/deployment/environment.test.ts` fails if production
 * references a staging host or the two environments share a protocol service.
 */
export const ENVIRONMENTS: Readonly<Record<ProtocolEnvironment, EnvironmentConfig>> = Object.freeze({
  staging: Object.freeze({
    appOrigin: "https://authenticator.toolsforhumanity.dev",
    // Source: world-id-deploy/developer-portal/stacks/web/parameters.ts.
    rpRegistry: "0x37d2462fE7B4a07987263AAd062C6593C4f567b9",
    proofContextOrigin: "https://staging-developer.worldcoin.org",
    signupServiceOrigin: "https://app.stage.face.worldcoin.org",
    webChallengeOrigin: "https://world-id-proof-verification-web.stage.orb.worldcoin.org",
    posthogBatchUrl: "https://app-backend.worldcoin.dev/public/v1/posthog/fuzzy-capture/batch",
    connectSrc: Object.freeze([
      "https://gateway.id-infra.worldcoin.dev",
      ...WALLET_REGIONS.map(region => indexerOrigin("staging", region)),
      ...oprfNodes("staging.world.oprf.taceo.network"),
    ]),
    selfieEnrollment: {
      endpoint: "wss://selfie-enrollment-stage.worldcoin.dev/v1/embeddings",
      releases: [{
        pcr0: "9eb2deac20165ce48d08e196bc362b8c6db69cae17be58855a05cf27193d739d36a77eb285eeab017d400b61597e808d",
        pcr1: "f70809d1f2a77517b2539960493b9e8d4bb6e2eb7bbd512f0d7ceca101f1b2d54ccdd4d4ea5ab21b872f2face6c1c16b",
        pcr2: "8d16d33334c16c603540085e85d5e14c079cc5488bc7c80876762cf2f231c375a1ac641a1e5ab8f22fe964fd73386a67",
      }],
    },
    poseGuardDiagnostics: true,
  }),
  production: Object.freeze({
    appOrigin: "https://web.world.org",
    rpRegistry: "0xD9A213A92Bca460D56cDbBF4d775b48fB5925BbC",
    proofContextOrigin: null,
    signupServiceOrigin: "https://app.face.worldcoin.org",
    webChallengeOrigin: null,
    posthogBatchUrl: "https://app-backend.toolsforhumanity.com/public/v1/posthog/fuzzy-capture/batch",
    connectSrc: Object.freeze([
      "https://gateway.id-infra.world.org",
      ...WALLET_REGIONS.map(region => indexerOrigin("production", region)),
      ...oprfNodes("world.oprf.taceo.network"),
    ]),
    // Off until worldcoin/tee-apps publishes a production client release policy.
    selfieEnrollment: null,
    poseGuardDiagnostics: false,
  }),
});

export const APP_ORIGINS = Object.freeze({
  staging: ENVIRONMENTS.staging.appOrigin,
  production: ENVIRONMENTS.production.appOrigin,
} as const);

/** CSP `connect-src` sources for one environment, including its TEE endpoint when enabled. */
export function connectSources(environment: ProtocolEnvironment): readonly string[] {
  const config = ENVIRONMENTS[environment];
  const endpoint = config.selfieEnrollment ? new URL(config.selfieEnrollment.endpoint) : undefined;
  const tee = endpoint ? [`${endpoint.protocol}//${endpoint.host}`] : [];
  const challenge = config.webChallengeOrigin ? [config.webChallengeOrigin] : [];
  const proofContext = config.proofContextOrigin ? [config.proofContextOrigin] : [];
  return [...SHARED_CONNECT_SRC, ...config.connectSrc, config.signupServiceOrigin, config.posthogBatchUrl, ...tee, ...challenge, ...proofContext];
}

export function parseAppEnvironment(value: unknown): ProtocolEnvironment {
  if (value === "staging" || value === "production") return value;
  throw new Error("APP_ENV must be staging or production.");
}

/** Validate where the configured build is served; the hostname never selects its network. */
export function isAllowedOrigin(environment: ProtocolEnvironment, origin: string): boolean {
  const url = new URL(origin);
  return url.origin === APP_ORIGINS[environment] || (environment === "staging" &&
    url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}

export function acceptsRequestEnvironment(value: unknown, environment: ProtocolEnvironment): boolean {
  return environment === "production" ? value === "production" : value === "staging" || value === "sandbox";
}
