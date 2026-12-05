import { Button } from "../design/Button";
import { Icon } from "../design/Icon";
import type { CredentialMetadata } from "../lib/walletkit";
import { screenTitle } from "./styles";

/** Signed in: the sign-in screen's emblem and title, now solid, over the wallet's credentials. */
export function CredentialsPanel({ records, onSetUpProofOfPresence, onLock }: {
  records: CredentialMetadata[];
  onSetUpProofOfPresence?: () => void;
  onLock: () => void;
}) {
  const hasPresenceCredential = records.some(record => record.issuerSchemaId === 11n && !record.isExpired);
  const canSetUp = onSetUpProofOfPresence && !hasPresenceCredential;
  return <div className="flex flex-1 flex-col gap-10 pt-6">
    {/* Same size and spacing as the signed-out emblem, so only its fill and the title change. */}
    <div className="flex flex-col items-center gap-6 text-center">
      <Icon icon="human-emblem" variant="solid" className="size-16 text-accent-blue" />
      <h1 className={screenTitle}>Your World ID</h1>
    </div>
    <section aria-labelledby="credentials-heading" className="flex flex-col gap-3">
      <h2 id="credentials-heading" className="px-1 text-s1">Credentials</h2>
      <p className="sr-only">{records.length} credential{records.length === 1 ? "" : "s"} in your authenticator.</p>
      {records.length > 0 && <ul className="grid gap-2">
        {records.map(record => <li key={record.credentialId.toString()} className="flex min-h-14 items-center gap-3 rounded-2xl bg-background-secondary px-4 py-3">
          <Icon icon={record.issuerSchemaId === 11n ? "presence-emblem" : "card-credential"} className="text-accent-blue" />
          <span className="flex-1 text-b1">{credentialName(record.issuerSchemaId)}</span>
          {record.isExpired
            ? <span className="text-b3 text-foreground-secondary">Expired</span>
            : <Icon icon="check" label="Active" className="size-5 text-accent-blue" />}
        </li>)}
      </ul>}
      {canSetUp && <div className="flex flex-col items-start gap-4 rounded-[20px] bg-background-secondary p-5">
        <Icon icon="presence-emblem" className="size-8 text-accent-blue" />
        <div className="flex flex-col gap-1.5">
          <h3 className="text-s1">Proof of Presence</h3>
          <p className="text-b2">Show apps you’re a real person, without sharing who you are.</p>
        </div>
        <Button buttonStyle="primary40" aria-label="Set up Proof of Presence" onClick={onSetUpProofOfPresence}>Set up</Button>
      </div>}
      {records.length === 0 && !canSetUp && <p className="px-1 text-b2 text-foreground-secondary">No credentials</p>}
    </section>
    <Button buttonStyle="tertiary48" className="mt-auto w-full" onClick={onLock}>Lock authenticator</Button>
  </div>;
}

function credentialName(issuerSchemaId: bigint): string {
  if (issuerSchemaId === 11n) return "Proof of Presence";
  if (issuerSchemaId === 1n) return "Orb";
  if (issuerSchemaId === 128n) return "Faux";
  return "Credential";
}
