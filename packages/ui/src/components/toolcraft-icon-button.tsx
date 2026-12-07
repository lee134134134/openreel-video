import * as React from "react"

import { cn } from "../lib/utils"

export interface ToolcraftIconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "disabled"> {
  disabled?: boolean
  icon: React.ElementType | React.ReactNode
  iconSize?: number
  isDisabled?: boolean
  label: string
  size?: "sm" | "md" | "lg" | string
  variant?: string
}

export const ToolcraftIconButton = React.forwardRef<
  HTMLButtonElement,
  ToolcraftIconButtonProps
>(
  (
    {
      className,
      disabled,
      icon,
      iconSize = 14,
      isDisabled = false,
      label,
      size = "sm",
      title,
      type = "button",
      variant = "ghost",
      ...props
    },
    ref,
  ) => {
    const resolvedDisabled = disabled || isDisabled

    return (
      <button
        ref={ref}
        type={type}
        aria-label={label}
        title={title ?? label}
        disabled={resolvedDisabled}
        className={cn(
          "lg-btn",
          iconButtonSizeClassName[size] ?? iconButtonSizeClassName.sm,
          iconButtonVariantClassName[variant] ?? iconButtonVariantClassName.ghost,
          className,
        )}
        {...props}
      >
        {renderIcon(icon, iconSize)}
      </button>
    )
  },
)

ToolcraftIconButton.displayName = "ToolcraftIconButton"

const iconButtonSizeClassName: Record<string, string> = {
  lg: "lg-btn--icon",
  md: "lg-btn--icon-sm",
  sm: "lg-btn--icon-xs",
}

const iconButtonVariantClassName: Record<string, string> = {
  destructive: "lg-btn--destructive",
  ghost: "lg-btn--ghost",
  primary: "lg-btn--primary",
  secondary: "lg-btn--secondary",
  glass: "lg-btn--glass",
}

function renderIcon(
  icon: React.ElementType | React.ReactNode,
  size: number,
): React.ReactNode {
  if (React.isValidElement(icon)) {
    return icon
  }

  if (
    typeof icon === "function" ||
    (typeof icon === "object" && icon !== null && ("render" in icon || "$$typeof" in icon))
  ) {
    return React.createElement(icon as React.ElementType, {
      "aria-hidden": true,
      size,
    })
  }

  return icon
}
