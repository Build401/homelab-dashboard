export const marker = "homelab-edit-v1";
export function savedDevice() {
  try {
    return localStorage.getItem(marker);
  } catch {
    return null;
  }
}
