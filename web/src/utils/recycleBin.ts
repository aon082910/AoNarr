import { api } from "../api/client.js";
import { notify } from "./notify.js";

/** Whether a deleted file goes to the Recycle Bin (true) or is deleted for good (false), read from
 * the saved settings so a confirmation can say which. Null when the settings could not be read: the
 * error is shown, and the caller stops rather than promise either. */
export async function recycleBinEnabled(): Promise<boolean | null> {
  try {
    const settings = await api.get<Record<string, string>>("/settings");
    // Unset means on, the same as the server's isRecycleBinEnabled.
    return settings.recycleBinEnabled !== "0";
  } catch (err) {
    notify.error((err as Error).message);
    return null;
  }
}
