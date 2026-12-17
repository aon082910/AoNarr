import { api } from "../api/client.js";

/**
 * The "also delete the files" checkbox of a Remove dialog, saying what it will really take: the whole folder of a
 * title (files that are not in the library included) unless that is turned off. With the Recycle Bin off the delete is
 * for good, and the server then leaves a folder that holds anything but artwork, NFO and subtitle files.
 */
export async function deleteFilesLabel(many: boolean): Promise<string> {
  const settings = await api.get<Record<string, string>>("/settings").catch(() => ({}) as Record<string, string>);
  const binOff = settings.recycleBinEnabled === "0";
  const fate = binOff ? "deleted permanently: the Recycle Bin is off" : "moved to the Recycle Bin";
  if (settings.removeFolderOnDelete === "0") return `Also delete ${many ? "their" : "its"} files (${fate}; other files in the folder stay)`;
  if (binOff) {
    return `Also delete ${many ? "each title's files and folder" : "its files and its folder"} (${fate}; a folder that holds anything besides artwork, NFO and subtitle files is left in place)`;
  }
  return many
    ? `Also delete each title's folder and everything in it, including files that are not in the library (${fate})`
    : `Also delete its folder and everything in it, including files that are not in the library (${fate})`;
}
