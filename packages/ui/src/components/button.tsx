import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@openreel/ui/lib/utils"

/**
 * Unified Apple-style button.
 *
 * The visual anatomy (pill radius, motion, focus ring, glass material)
 * lives in `styles/liquid-glass.css` so every OpenReel app renders the
 * exact same button regardless of its local Tailwind theme.
 */
const buttonVariants = cva("lg-btn", {
  variants: {
    variant: {
      // Apple Action Blue pill CTA
      default: "lg-btn--primary",
      primary: "lg-btn--primary",
      // Liquid-glass capsule (secondary surface)
      secondary: "lg-btn--secondary",
      glass: "lg-btn--glass",
      outline: "lg-btn--outline",
      ghost: "lg-btn--ghost",
      destructive: "lg-btn--destructive",
      link: "lg-btn--link",
    },
    size: {
      default: "",
      xs: "lg-btn--xs",
      sm: "lg-btn--sm",
      lg: "lg-btn--lg",
      icon: "lg-btn--icon",
      "icon-sm": "lg-btn--icon-sm",
      "icon-xs": "lg-btn--icon-xs",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
  },
})

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
