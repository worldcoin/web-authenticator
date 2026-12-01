import { Button } from "../design/Button";
import { Icon } from "../design/Icon";
import type { CredentialMetadata } from "../lib/walletkit";

export function CredentialsPanel({ records, onSetUpSelfieCheck, onLock }: {
  records: CredentialMetadata[];
  onSetUpSelfieCheck?: () => void;
  onLock: () => void;
}) {
  const hasSelfie = records.some(record => record.issuerSchemaId === 11n && !record.isExpired);
  const canSetUp = onSetUpSelfieCheck && !hasSelfie;
  return <div className="flex flex-1 flex-col pt-8">
    <h1 className="text-h2">Credentials</h1>
    <p className="sr-only">{records.length} credential{records.length === 1 ? "" : "s"} in your authenticator.</p>
    {records.length > 0 && <ul className="mt-4 grid gap-2">
      {records.map(record => <li key={record.credentialId.toString()} className="flex min-h-14 items-center gap-3 rounded-2xl bg-background-secondary px-4 py-3">
        <Icon icon={record.issuerSchemaId === 11n ? "presence-emblem" : "card-credential"} className="size-6 text-accent-blue" />
        <span className="flex-1 text-b1">{record.issuerSchemaId === 11n ? "Proof of Presence" : record.issuerSchemaId === 1n ? "Orb" : record.issuerSchemaId === 128n ? "Faux" : "Credential"}</span>
        {record.isExpired && <span className="text-b3 text-foreground-secondary">Expired</span>}
      </li>)}
    </ul>}
    {canSetUp && <Button buttonStyle="tertiary48" className="mt-4 w-full" onClick={onSetUpSelfieCheck}>
      <Icon icon="plus" className="size-4" />Set up Proof of Presence
    </Button>}
    {records.length === 0 && !canSetUp && <p className="mt-4 text-b2 text-foreground-secondary">No credentials</p>}
    <div className="mt-auto pt-6"><Button buttonStyle="ghost40" className="-ml-5" onClick={onLock}>Lock authenticator</Button></div>
  </div>;
}
