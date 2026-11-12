import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react";

/**
 * Guarantees 44x44 of tappable area around a small control without changing
 * what is drawn (NFR-8.2).
 *
 * Filter chips, segmented switches and tabs are drawn 24-30px tall by design
 * and should stay that way — a 44px chip strip would eat the screen. So the
 * hit area is a transparent, centred overlay *inside* the control: a tap
 * anywhere in it lands on the control, and the control's own box is untouched.
 *
 * The geometry is inline rather than a class so the guarantee travels with the
 * component and cannot be lost to a stylesheet that failed to load or a build
 * that dropped a rule. Chips, tabs and switches use this; nothing
 * re-implements it.
 */

/** NFR-8.2. */
export const MIN_HIT_PX = 44;

const HIT_TARGET_STYLE = {
  position: "absolute",
  left: "50%",
  top: "50%",
  width: "100%",
  height: "100%",
  minWidth: MIN_HIT_PX,
  minHeight: MIN_HIT_PX,
  transform: "translate(-50%, -50%)",
} as const;

const WRAPPER_STYLE = {
  // The overlay is absolute; without this it would escape to whatever
  // positioned ancestor happened to be above it.
  position: "relative",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  // Suppresses the 300ms double-tap-to-zoom delay on touch.
  touchAction: "manipulation",
} as const;

export type HitAreaProps<T extends ElementType> = {
  children: ReactNode;
  /** The element to render. Defaults to `span`; pass the real control. */
  as?: T;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "children">;

export function HitArea<T extends ElementType = "span">({
  children,
  as,
  style,
  ...rest
}: HitAreaProps<T>) {
  const Component = (as ?? "span") as ElementType;
  return (
    <Component
      {...rest}
      style={{ ...WRAPPER_STYLE, ...(style as object) }}
    >
      {children}
      <span data-hit-target="" aria-hidden="true" style={HIT_TARGET_STYLE} />
    </Component>
  );
}
