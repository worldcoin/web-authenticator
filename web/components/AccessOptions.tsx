import { Button } from "../design/Button";
import { Icon } from "../design/Icon";
import { Spinner } from "../design/Spinner";
import { actions, body, centeredLayout, messageBlock, screenContent, screenTitle } from "./styles";

/** Signed out: the request screens' layout, an emblem over a title, with the actions pinned below. */
export function AccessOptions({ saved, progress, onOpen }: {
  saved: boolean;
  progress: string | null;
  onOpen: (mode: "open" | "create") => Promise<void>;
}) {
  return <>
    <div className={screenContent}><div className={`${centeredLayout} gap-6`}>
      {/* The outline emblem turns solid once signed in. */}
      <Icon icon="human-emblem" className="size-16 text-foreground-tertiary" />
      <div className={`${messageBlock} gap-3`}>
        <h1 className={screenTitle}>Sign in to World ID</h1>
        <p className={`${body} text-balance`}>Use your passkey, or create a new World ID.</p>
      </div>
    </div></div>
    {progress !== null ? <div className="flex min-h-26 items-center justify-center gap-3 text-b2 text-foreground-secondary" role="status" aria-live="polite">
      <Spinner className="shrink-0 text-accent-blue" />
      <span>{progress}</span>
    </div> : <div className={actions}>
      <Button buttonStyle="primary48" className="w-full" onClick={() => void onOpen("open")}>Sign in with passkey</Button>
      <Button buttonStyle="tertiary48" className="w-full" disabled={saved} onClick={() => void onOpen("create")}>Create a World ID</Button>
    </div>}
  </>;
}
