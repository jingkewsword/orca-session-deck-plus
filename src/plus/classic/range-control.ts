import { DEFAULT_CONTROLS, parseMinutes, type readControls } from "./filter-settings";

export function rangeControl(select: HTMLSelectElement, editor: HTMLElement, input: HTMLInputElement,
  apply: HTMLButtonElement, save: () => void) {
  // The draft must not reach either the timer or a save triggered by another filter.
  let completed = DEFAULT_CONTROLS.completed;
  let customMinutes: number | undefined;

  function validate() {
    const minutes = parseMinutes(input.value);
    input.setAttribute("aria-invalid", String(minutes === undefined));
    apply.disabled = minutes === undefined || (completed === "custom" && minutes === customMinutes);
  }
  function reset() {
    select.value = completed;
    editor.hidden = completed !== "custom";
    input.value = String(customMinutes ?? DEFAULT_CONTROLS.completed);
    validate();
  }
  function commit() {
    const minutes = parseMinutes(input.value);
    if (minutes === undefined || apply.disabled) return;
    completed = "custom";
    customMinutes = minutes;
    reset();
    save();
  }
  apply.addEventListener("click", commit);
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    commit();
  });
  reset();
  return {
    restore(saved: ReturnType<typeof readControls>) {
      ({ completed, customMinutes } = saved);
      reset();
    },
    reset,
    shouldSave(target: EventTarget | null) {
      if (target === input) {
        validate();
        return false;
      }
      if (target === select) {
        if (select.value === "custom") {
          editor.hidden = false;
          return false;
        }
        completed = select.value;
        reset();
      }
      return true;
    },
    get preferences() { return { completed, customMinutes }; },
    // Include the duration in the inactive-Bot cache key.
    get value() { return completed === "custom" ? "custom:" + customMinutes : completed; },
  };
}
