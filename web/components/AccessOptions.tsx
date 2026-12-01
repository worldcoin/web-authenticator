import { Button } from "../design/Button";
import { Spinner } from "../design/Spinner";

export function AccessOptions({ saved, progress, onOpen }: {
  saved: boolean;
  progress: string | null;
  onOpen: (mode: "open" | "create") => Promise<void>;
}) {
  return <div className="flex flex-1 flex-col justify-center py-9">
    <h1 className="text-h1">Your World ID,<br />in this browser.</h1>
    {progress !== null ? <div className="mt-8 flex items-center gap-3 text-b2 text-foreground-secondary" role="status" aria-live="polite">
      <Spinner className="shrink-0 text-accent-blue" />
      <span>{progress}</span>
    </div> : <div className="mt-8 grid gap-2">
      <Button buttonStyle="primary48" className="w-full" onClick={() => void onOpen("open")}>Sign in with passkey</Button>
      <Button buttonStyle="tertiary48" className="w-full" disabled={saved} onClick={() => void onOpen("create")}>Create a new World ID</Button>
      <Button buttonStyle="tertiary48" className="w-full" disabled>Link an authenticator (coming soon)</Button>
    </div>}
  </div>;
}
