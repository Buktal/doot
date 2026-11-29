/**
 * Single-point Tauri `invoke` wrapper decoding structured host IPC rejections into `CommandFailure`.
 */
import { invoke } from "@tauri-apps/api/core";
import { decodeCommandFailure } from "../errors";

// Invokes one desktop host Tauri command and decodes any rejection into a typed `CommandFailure`.
export async function invokeHostCommand<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw decodeCommandFailure(error);
  }
}
