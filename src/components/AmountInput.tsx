"use client";

import { useState } from "react";
import { cn, formatDisplayAmount } from "@/lib/utils";

interface AmountInputProps {
  /** Exact amount string. Quotes and transactions use this, never the shortened display. */
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

const DISPLAY_DECIMALS = 4;

/**
 * Token amount field. While it is not focused, an amount with more than four
 * decimals (for example after MAX) is shown with the same precision as the
 * output; focusing it, or hovering over it, shows the exact amount.
 */
export function AmountInput({ value, onChange, disabled }: AmountInputProps) {
  const [isFocused, setIsFocused] = useState(false);
  const decimals = value.split(".")[1]?.length ?? 0;
  const isShortened = !isFocused && decimals > DISPLAY_DECIMALS;

  return (
    <input
      type="text"
      inputMode="decimal"
      value={isShortened ? formatDisplayAmount(value, DISPLAY_DECIMALS) : value}
      title={isShortened ? value : undefined}
      onFocus={() => setIsFocused(true)}
      onBlur={() => setIsFocused(false)}
      onChange={(e) => onChange(e.target.value)}
      placeholder="0.00"
      disabled={disabled}
      className={cn(
        "flex-1 min-w-0 bg-transparent mono text-base outline-none ring-0 focus:outline-none focus:ring-0",
        "placeholder:text-[var(--muted-foreground)]/50 disabled:cursor-not-allowed disabled:opacity-50",
      )}
    />
  );
}
