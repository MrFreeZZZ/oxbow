// Settings previews reach the other webviews immediately; only persistence waits for a pause.
import { emit, listen } from "@tauri-apps/api/event";

export function createSettingSlider(
  event: string,
  { min, max }: { min: number; max: number },
  persist: (value: number) => Promise<boolean>,
  reload: () => Promise<void>,
) {
  const slider = $state({ value: null as number | null, saving: false });
  const origin = crypto.randomUUID();
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: number | null = null;
  let sends = Promise.resolve();
  let saving = Promise.resolve();
  const seen = new Map<string, number>();

  type Preview = { origin: string; sequence: number; value: number | null };
  listen<Preview>(event, async ({ payload }) => {
    if (payload.origin === origin || payload.sequence <= (seen.get(payload.origin) ?? -1)) return;
    if (payload.value !== null && (!Number.isInteger(payload.value) || payload.value < min || payload.value > max)) return;
    seen.set(payload.origin, payload.sequence);
    if (payload.value === null) {
      // The final settings event and this frontend event use different IPC paths. Read the
      // committed value before dropping the overlay, even if its event is still in transit.
      await reload();
      if (seen.get(payload.origin) !== payload.sequence) return;
    }
    slider.value = payload.value;
  }).catch(() => {});

  function preview(value: number | null) {
    slider.value = value;
    const payload = { origin, sequence: ++sequence, value };
    sends = sends.then(() => emit(event, payload)).catch(() => {});
  }

  function input(value: number) {
    pending = value;
    slider.saving = true;
    preview(value);
    clearTimeout(timer);
    timer = setTimeout(() => { void save(); }, 200);
  }

  /** Drop pending input before resetting a group. */
  function discard() {
    if (!slider.saving) return;
    clearTimeout(timer);
    pending = null;
    preview(null);
    const cleared = sequence;
    saving = Promise.all([saving, sends]).then(() => {
      if (cleared === sequence) slider.saving = false;
    });
  }

  /** Flush on change, blur and window close, including a write already in flight. */
  function save(): Promise<void> {
    clearTimeout(timer);
    if (pending === null) return saving;
    const value = pending;
    pending = null;
    const turn = sequence;
    saving = persist(value).then(async () => {
      if (turn !== sequence) return;
      preview(null);
      const cleared = sequence;
      // Closing Settings must also deliver the final clear event before its webview goes away.
      await sends;
      if (cleared === sequence) slider.saving = false;
    });
    return saving;
  }

  return {
    get value() { return slider.value; },
    get saving() { return slider.saving; },
    input, discard, save,
  };
}
