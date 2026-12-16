import { useState } from "react";
import { MaximizeIcon, MinimizeIcon } from "./NavIcons.js";

const STORAGE_KEY = "aonarr_layout_width";

function getStoredWidth(): "centered" | "full" {
  return localStorage.getItem(STORAGE_KEY) === "full" ? "full" : "centered";
}

export default function LayoutWidthToggle({ className = "link-button", withLabel = false }: { className?: string; withLabel?: boolean }) {
  const [width, setWidth] = useState<"centered" | "full">(getStoredWidth());

  function toggle() {
    const next = width === "full" ? "centered" : "full";
    setWidth(next);
    localStorage.setItem(STORAGE_KEY, next);
    if (next === "full") document.documentElement.setAttribute("data-layout-width", "full");
    else document.documentElement.removeAttribute("data-layout-width");
  }

  const label = width === "full" ? "Switch to centered layout" : "Switch to full-width layout";

  return (
    <button type="button" className={className} onClick={toggle} title={label} aria-label={label}>
      {width === "full" ? <MinimizeIcon /> : <MaximizeIcon />}
      {withLabel && <span className="nav-label">{width === "full" ? "Centered layout" : "Full-width layout"}</span>}
    </button>
  );
}
