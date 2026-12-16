import { useEffect, useState } from "react";

const STORAGE_KEY = "aonarr_nav_hidden_links";

/**
 * The navigation links (by path) hidden on this device, kept in localStorage like the rest of the navigation layout
 * (see useCustomizableLayout). Hiding is only about what the menus show: the page itself stays where it is, for a
 * bookmark, the command palette or the Library overview to reach.
 */
export function useHiddenNavLinks() {
  const [hiddenLinks, setHiddenLinks] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
      return new Set(Array.isArray(saved) ? saved : []);
    } catch {
      return new Set();
    }
  });

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...hiddenLinks]));
  }, [hiddenLinks]);

  function toggleLinkHidden(to: string) {
    setHiddenLinks((prev) => {
      const next = new Set(prev);
      if (next.has(to)) next.delete(to);
      else next.add(to);
      return next;
    });
  }

  return { hiddenLinks, toggleLinkHidden };
}
