"use client";

import { type ChangeEvent, useId } from "react";

import styles from "./capture.module.css";

/**
 * The way a photograph gets into the app (FR-2.1, FR-12.2).
 *
 * `<input type="file" accept="image/*" capture="environment" multiple>` is
 * FR-12.2's "camera directly, without a separate save-then-upload step": on
 * a phone, `capture="environment"` opens the rear camera and hands the frame
 * straight to the page, so nothing is saved to the camera roll and chosen
 * again. Without `capture` the same input is the photo library, which is the
 * other half of FR-2.1 — half of any wardrobe is already photographed.
 *
 * `multiple` is on both, because FR-2.3's first session is 100 pieces and
 * picking them one at a time is 100 round trips through a picker.
 *
 * `accept="image/*"` filters the picker; it is **not** validation. The
 * server validates by decoding the bytes (NFR-4.9), because a filter the
 * browser applies is a convenience to the user and nothing more.
 */
export function CaptureButton({
  label,
  camera = false,
  onFiles,
}: {
  label: string;
  /** Opens the camera rather than the library. */
  camera?: boolean;
  onFiles: (files: File[]) => void;
}) {
  const id = useId();

  function handleChange(event: ChangeEvent<HTMLInputElement>): void {
    const chosen = Array.from(event.target.files ?? []);
    // Cleared so that choosing the *same* photograph again still fires a
    // change event — otherwise a retry by reselecting the identical file
    // silently does nothing, which is precisely the resumed-session case.
    event.target.value = "";
    if (chosen.length > 0) onFiles(chosen);
  }

  return (
    <label
      className={`${styles.picker} ${camera ? "" : styles.ghost}`}
      htmlFor={id}
    >
      {label}
      <input
        id={id}
        className={styles.fileInput}
        type="file"
        accept="image/*"
        {...(camera ? { capture: "environment" as const } : {})}
        multiple
        onChange={handleChange}
      />
    </label>
  );
}
