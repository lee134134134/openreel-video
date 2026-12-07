import * as React from "react"

import { cn } from "../lib/utils"

export interface ToolcraftSegmentedOption<T extends string = string> {
  icon?: React.ReactNode
  label?: string
  value: T
}

export interface ToolcraftSegmentedControlProps<T extends string = string> {
  ariaLabel?: string
  className?: string
  disabled?: boolean
  onChange: (value: T) => void
  options: readonly ToolcraftSegmentedOption<T>[]
  value: T
}

export function ToolcraftSegmentedControl<T extends string = string>({
  ariaLabel = "Segmented control",
  className,
  disabled = false,
  onChange,
  options,
  value,
}: ToolcraftSegmentedControlProps<T>): React.JSX.Element {
  return (
    <div
      aria-label={ariaLabel}
      className={cn("lg-segmented min-w-0", className)}
      data-toolcraft-segmented-control=""
      role="radiogroup"
      style={{
        display: "grid",
        gridTemplateColumns: `repeat(${Math.max(options.length, 1)}, minmax(0, 1fr))`,
      }}
    >
      {options.map((option) => {
        const isSelected = option.value === value
        const label = option.label ?? option.value

        return (
          <button
            key={option.value}
            type="button"
            aria-checked={isSelected}
            aria-label={label}
            data-value={option.value}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            role="radio"
            className={cn(
              "inline-flex min-w-0 items-center justify-center gap-1.5",
              disabled && "cursor-not-allowed opacity-50",
            )}
          >
            {option.icon ? (
              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                {option.icon}
              </span>
            ) : null}
            {option.label ? <span className="truncate">{option.label}</span> : null}
          </button>
        )
      })}
    </div>
  )
}
