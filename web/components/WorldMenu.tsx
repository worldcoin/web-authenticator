import { useEffect, useRef, useState } from "react";
import { iconButtonStyle } from "../design/buttons";
import { Icon } from "../design/Icon";

const externalLinks = [
  { label: "World ID", href: "https://world.org/world-id" },
  { label: "World App", href: "https://world.org/world-app" },
  { label: "Mini Apps", href: "https://world.org/ecosystem" },
  { label: "Build with World ID", href: "https://docs.world.org/world-id/overview" },
  { label: "Privacy", href: "https://www.toolsforhumanity.com/legal/privacy-notice" },
];
const menuItem = "rounded-lg px-4 py-2 text-b2 text-foreground-primary hover:bg-background-secondary focus-visible:outline-2 focus-visible:outline-accent-blue";

export function WorldMenu({ onCookieSettings }: { onCookieSettings?: () => void }) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setOpen(false); trigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape); };
  }, [open]);
  // Phones pin screen actions to the bottom edge, so the menu sits top-right there and bottom-right beside the desktop card.
  return <div ref={menu} className="fixed top-[max(10px,env(safe-area-inset-top))] right-[max(24px,env(safe-area-inset-right))] z-30 min-[600px]:top-auto min-[600px]:right-[max(16px,env(safe-area-inset-right))] min-[600px]:bottom-[max(16px,env(safe-area-inset-bottom))]">
      <button ref={trigger} type="button" aria-label="Menu" aria-expanded={open} aria-controls={open ? "world-menu" : undefined} className={`${iconButtonStyle("tertiary40")} min-[600px]:shadow-[0_4px_16px_color-mix(in_srgb,var(--color-foreground-primary)_12%,transparent)]`} onClick={() => setOpen(value => !value)}>
        <Icon icon="ellipsis" />
      </button>
      {open && <nav id="world-menu" aria-label="World links" className="absolute top-13 right-0 w-56 min-[600px]:top-auto min-[600px]:bottom-13 rounded-xl border border-stroke-secondary bg-background-primary p-2 shadow-[0_12px_32px_color-mix(in_srgb,var(--color-foreground-primary)_18%,transparent)]">
        <span id="world-menu-new-tab" hidden>Opens in a new tab</span>
        {externalLinks.map(({ label, href }) => <a key={href} className={`${menuItem} flex items-center justify-between gap-3`}
          onClick={() => setOpen(false)} href={href} target="_blank" rel="noopener noreferrer" aria-describedby="world-menu-new-tab">
          {label}
          <Icon icon="arrow-up-right" className="size-4 text-foreground-secondary" />
        </a>)}
        {onCookieSettings && <button className={`${menuItem} block w-full text-left`} onClick={() => { setOpen(false); onCookieSettings(); }}>Cookie settings</button>}
      </nav>}
    </div>;
}
