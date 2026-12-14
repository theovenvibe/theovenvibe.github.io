export interface OrderWindow {
  starts_at: string;
  ends_at: string;
}

/** Starts inclusive, ends exclusive. ISO timestamps carry the offset. */
export function inOrderWindow(window: OrderWindow, time: number): boolean {
  return time >= Date.parse(window.starts_at) && time < Date.parse(window.ends_at);
}

/** The preview can only exist in the local development build. */
export function christmasPreview(): string | null {
  if (!import.meta.env.DEV) return null;
  const key = 'oven-vibe.christmas-preview';
  const value = new URLSearchParams(location.search).get('christmas-preview');
  try {
    if (value === 'off') sessionStorage.removeItem(key);
    else if (value && Number.isFinite(Date.parse(value))) sessionStorage.setItem(key, value);
    return sessionStorage.getItem(key);
  } catch {
    return value && Number.isFinite(Date.parse(value)) ? value : null;
  }
}

export function orderClock(): Date {
  const preview = christmasPreview();
  return preview ? new Date(preview) : new Date();
}

/** Recheck open tabs at the boundary and when a suspended tab resumes. */
export function watchChristmas(onChange?: () => void, watch?: OrderWindow): void {
  const sections = [...document.querySelectorAll<HTMLElement>('[data-christmas-window]')]
    .map(el => ({ el, window: JSON.parse(el.dataset.christmasWindow!) as OrderWindow }));
  const dates = watch ? [watch, ...sections.map(section => section.window)] : sections.map(section => section.window);
  if (!dates.length) return;

  let timer: number | undefined;
  function paint() {
    window.clearTimeout(timer);
    const now = orderClock().getTime();
    for (const section of sections) section.el.hidden = !inOrderWindow(section.window, now);
    onChange?.();
    if (sections.length) document.dispatchEvent(new Event('christmasvisibility'));
    if (christmasPreview()) return;
    const next = Math.min(...dates.flatMap(({ starts_at, ends_at }) => [Date.parse(starts_at), Date.parse(ends_at)])
      .filter(time => time > now));
    if (Number.isFinite(next)) timer = window.setTimeout(paint, Math.min(next - now, 2_147_483_647));
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') paint();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) paint(); });
  paint();
}
