import { BASE } from "./base.js";

// Keep the shared PDF.js comment editor inside the viewport after rotation.
export const dialog = document.getElementById("commentManagerDialog");
function fitDialog() {
  if (!dialog?.open) return;
  const m = 8;
  dialog.style.maxWidth = `${innerWidth - 2 * m}px`;
  const r = dialog.getBoundingClientRect();
  if (r.right > innerWidth - m || r.left < m) dialog.style.left = `${Math.max(m, innerWidth - m - r.width)}px`;
  if (r.bottom > innerHeight - m || r.top < m) dialog.style.top = `${Math.max(m, innerHeight - m - r.height)}px`;
  window.__clientLog?.("comment-box-fit", { w: innerWidth, h: innerHeight, box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] });
}
if (dialog) new MutationObserver(() => requestAnimationFrame(fitDialog)).observe(dialog, { attributes: true, attributeFilter: ["open"] });
addEventListener("resize", () => requestAnimationFrame(fitDialog));
visualViewport?.addEventListener("resize", () => requestAnimationFrame(fitDialog));

// Dictation from the host inserts at the caret, just like typing.
const commentText = document.getElementById("commentManagerTextInput");
window.__pdfDictate = (text) => {
  const t = String(text ?? "").trim();
  // The Edit paragraph popup, when open, sits above everything and owns the cursor.
  const box = document.querySelector(".epText") || (dialog?.open ? commentText : null);
  if (!box || !t) return false;
  const v = box.value;
  const at = box.selectionStart ?? v.length;
  const end = box.selectionEnd ?? at;
  const before = v.slice(0, at);
  const after = v.slice(end);
  const add = (before && !/\s$/.test(before) ? " " : "") + t + (/^[^\s.,;:!?)]/.test(after) ? " " : "");
  box.value = before + add + after;
  box.selectionStart = box.selectionEnd = at + add.length;
  box.dispatchEvent(new Event("input", { bubbles: true }));
  box.focus();
  window.__clientLog?.("comment-dictate", { chars: t.length });
  return true;
};

// 🎤 in the comment box (2026-11-25): a voice note is transcribed and written into the comment. Tap to record, tap again to stop. The audio goes to
// /api/transcribe (server.py, speech-to-text on the host) and the words land at the cursor through
// __pdfDictate, as the side-key dictation does. The Jarvis app's WebView grants the mic to this origin.
if (dialog && navigator.mediaDevices?.getUserMedia && window.MediaRecorder) {
  const mic = document.createElement("button");
  mic.type = "button";
  mic.className = "secondaryButton pdfMic";
  mic.title = "Record a voice note; it is written into the comment";
  const show = (label, busy = false) => { mic.textContent = label; mic.disabled = busy; };
  show("🎤");
  const micRow = document.createElement("div");
  micRow.className = "pdfMicRow";
  micRow.append(mic);
  commentText?.after(micRow);
  let rec = null;
  let tick = null;
  mic.addEventListener("click", async () => {
    if (rec) { rec.stop(); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      console.error("pdf comment mic", err);
      window.__clientLog?.("comment-mic-denied", { msg: String(err?.message ?? err) });
      show("🎤 no mic");
      setTimeout(() => show("🎤"), 2500);
      return;
    }
    const chunks = [];
    const r = new MediaRecorder(stream);
    rec = r;
    r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const t0 = Date.now();
    const clock = () => { const s = Math.floor((Date.now() - t0) / 1000); show(`⏹ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`); };
    clock();
    tick = setInterval(clock, 500);
    mic.classList.add("recording");
    r.onstop = async () => {
      clearInterval(tick);
      stream.getTracks().forEach((t) => t.stop());
      mic.classList.remove("recording");
      rec = null;
      show("✍️ …", true);
      const blob = new Blob(chunks, { type: r.mimeType || "audio/webm" });
      try {
        const res = await fetch(BASE + "/api/transcribe", { method: "POST", body: blob, headers: { "Content-Type": blob.type } });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
        const text = String(out.text || "").trim();
        if (text && !window.__pdfDictate?.(text)) {
          commentText.value = (commentText.value ? commentText.value + " " : "") + text;
          commentText.dispatchEvent(new Event("input", { bubbles: true }));
        }
        window.__clientLog?.("comment-mic", { ms: Date.now() - t0, bytes: blob.size, chars: text.length });
        show(text ? "🎤" : "🎤 heard nothing");
      } catch (err) {
        console.error("pdf comment transcribe", err);
        window.__clientLog?.("comment-mic-failed", { msg: String(err?.message ?? err) });
        show("🎤 failed");
      }
      mic.disabled = false;
      if (mic.textContent !== "🎤") setTimeout(() => show("🎤"), 2500);
    };
    r.start();
  });
  // Closing the box mid-recording stops it; the words still arrive if the box is opened again.
  new MutationObserver(() => { if (!dialog.open && rec) rec.stop(); }).observe(dialog, { attributes: true, attributeFilter: ["open"] });
}
