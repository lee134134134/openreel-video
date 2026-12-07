import type { ButtonHTMLAttributes } from "react";
import { cn } from "../lib/cn";

type Variant = "default" | "primary" | "glass" | "ghost";
type Size = "default" | "sm";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: boolean;
}

const VARIANT: Record<Variant, string> = {
  default: "lg-btn--secondary",
  primary: "lg-btn--primary",
  glass: "lg-btn--glass",
  ghost: "lg-btn--ghost",
};

/**
 * Studio button. Anatomy (pill radius, Apple motion, focus ring,
 * liquid-glass material) comes from the shared `lg-btn` layer so it
 * matches web and image exactly.
 */
export function Button({ variant = "default", size = "default", icon = false, className, children, ...rest }: ButtonProps) {
  return (
    <button
      className={cn(
        "lg-btn",
        size === "default" ? "lg-btn--sm" : "lg-btn--xs",
        VARIANT[variant],
        icon && "lg-btn--icon-xs",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}
