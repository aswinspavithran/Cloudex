/**
 * Current editor value holder. CodeMirror owns the document; this tiny
 * module lets the save path read the latest text without prop plumbing.
 */
export let currentValue = "";

export function setValue(value: string): void {
  currentValue = value;
}
