import { Link, useParams } from "react-router-dom";
import { mediaTypesLoaded, useMediaTypes } from "../hooks/useMediaTypes.js";
import { LibraryItemGrid, LibraryNotFound } from "./LibraryType.js";

/** Items of a grouped type (see mediaTypes.ts's `groupLevels` — no current type sets it, so this
 * page is unreachable today, but stays in place for a future type that does) that haven't been
 * filed under a group yet — reachable from the type's top-level group-browse page. */
export default function LibraryUngrouped() {
  const { type = "" } = useParams<{ type: string }>();
  const mediaTypes = useMediaTypes();
  const typeInfo = mediaTypes.find((t) => t.key === type);
  if (!typeInfo) return mediaTypesLoaded() ? <LibraryNotFound /> : <p className="empty">Loading...</p>;

  return (
    <div>
      <p>
        <Link to={`/library/${type}`}>← Back to {typeInfo.label}</Link>
      </p>
      <LibraryItemGrid type={type} typeLabel={`${typeInfo.label} — Ungrouped`} groupId="none" groupDetail={null} />
    </div>
  );
}
