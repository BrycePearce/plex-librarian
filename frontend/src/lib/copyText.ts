export async function copyText(
  value: string,
  trigger: HTMLButtonElement,
): Promise<void> {
  const document = trigger.ownerDocument;
  const clipboard = document.defaultView?.navigator.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(value);
      return;
    } catch {
      // Clipboard access can be unavailable when the app is served over HTTP.
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  textarea.style.opacity = "0";
  // A modal <dialog> makes nodes outside itself inert. Keep the fallback
  // selection inside the dialog so copying still works on insecure HTTP
  // origins where navigator.clipboard is unavailable (common on Unraid).
  const container = trigger.closest("dialog[open]") ?? document.body;
  container.appendChild(textarea);
  let copied = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    copied = document.execCommand("copy");
  } finally {
    textarea.remove();
    trigger.focus({ preventScroll: true });
  }
  if (!copied) throw new Error("Browser rejected the copy command");
}
