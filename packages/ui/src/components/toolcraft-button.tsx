import * as React from "react"

import { cn } from "../lib/utils"

export interface ToolcraftButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "disabled">,
    Pick<
      React.AnchorHTMLAttributes<HTMLAnchorElement>,
      "download" | "target" | "rel"
    > {
  as?: React.ElementType
  disabled?: boolean
  endContent?: React.ReactNode
  href?: string
  icon?: React.ReactNode
  isDisabled?: boolean
  isLoading?: boolean
  label?: React.ReactNode
  size?: "xs" | "sm" | "md" | "lg" | string
  variant?: string
}

export const ToolcraftButton = React.forwardRef<HTMLElement, ToolcraftButtonProps>(
  (
    {
      as,
      children,
      className,
      disabled,
      endContent,
      icon,
      isDisabled = false,
      isLoading = false,
      label,
      size = "md",
      type,
      variant = "secondary",
      ...props
    },
    ref,
  ) => {
    const Component = as ?? (props.href ? "a" : "button")
    const isButton = Component === "button"
    const resolvedDisabled = disabled || isDisabled || isLoading
    const labelText = getReactNodeText(label).trim()

    return React.createElement(
      Component,
      {
        ref,
        "aria-disabled": !isButton && resolvedDisabled ? true : undefined,
        "aria-label": props["aria-label"] ?? (labelText !== "" ? labelText : undefined),
        className: cn(
          "lg-btn",
          buttonSizeClassName[size] ?? buttonSizeClassName.md,
          buttonVariantClassName[variant] ?? buttonVariantClassName.secondary,
          resolvedDisabled && !isButton && "pointer-events-none opacity-50",
          className,
        ),
        disabled: isButton ? resolvedDisabled : undefined,
        type: isButton ? type ?? "button" : undefined,
        ...props,
      },
      children ?? (
        <>
          {isLoading ? (
            <span
              aria-hidden
              className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent opacity-80"
            />
          ) : icon ? (
            <span className="flex h-4 w-4 shrink-0 items-center justify-center">
              {icon}
            </span>
          ) : null}
          {label ? <span className="truncate">{label}</span> : null}
          {endContent ? (
            <span className="flex shrink-0 items-center justify-center">
              {endContent}
            </span>
          ) : null}
        </>
      ),
    )
  },
)

ToolcraftButton.displayName = "ToolcraftButton"

const buttonSizeClassName: Record<string, string> = {
  xs: "lg-btn--xs",
  lg: "lg-btn--lg",
  md: "",
  sm: "lg-btn--sm",
}

const buttonVariantClassName: Record<string, string> = {
  // DESIGN.md: primary CTA = Apple pill button with blue Action colour.
  primary: "lg-btn--primary",
  secondary: "lg-btn--secondary",
  glass: "lg-btn--glass",
  outline: "lg-btn--outline",
  destructive: "lg-btn--destructive",
  ghost: "lg-btn--ghost",
  link: "lg-btn--link",
}

function getReactNodeText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node)
  }

  if (Array.isArray(node)) {
    return node.map(getReactNodeText).join("")
  }

  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return getReactNodeText(node.props.children)
  }

  return ""
}
