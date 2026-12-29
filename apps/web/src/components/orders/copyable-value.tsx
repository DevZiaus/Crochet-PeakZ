"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const COPIED_RESET_MS = 2000;
const REANNOUNCE_SETTLE_MS = 150;

/** Props for {@link CopyableValue}. */
export interface CopyableValueProps {
  /** The exact value written to the clipboard. */
  value: string;
  /** The human readable name of the copied value, such as Order number. */
  label: string;
  /** Optional display override while the clipboard value stays unchanged. */
  display?: string;
  /** Whether to render the value with monospace styling. */
  mono?: boolean;
  /** Additional classes for the wrapper. */
  className?: string;
}

/**
 * Displays a value with a Copy button and announces success or failure in a
 * polite live region. The copied state resets after a short confirmation so
 * the control can be used again, and repeat copies clear then re-set the
 * announcement so assistive technology announces every copy. No role="status"
 * is used so pages can keep one primary status live region.
 */
export function CopyableValue({
  value,
  label,
  display,
  mono = false,
  className,
}: CopyableValueProps) {
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState<ReactNode>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimer.current !== null) {
        clearTimeout(resetTimer.current);
      }
      if (clearTimer.current !== null) {
        clearTimeout(clearTimer.current);
      }
    };
  }, []);

  const announce = (message: string): void => {
    if (clearTimer.current !== null) {
      clearTimeout(clearTimer.current);
    }
    setAnnouncement(null);
    // Clearing first makes repeat copies change the live region content so
    // assistive technology announces each copy again.
    clearTimer.current = setTimeout(() => {
      setAnnouncement(message);
      clearTimer.current = null;
    }, REANNOUNCE_SETTLE_MS);
  };

  const handleCopy = async (): Promise<void> => {
    try {
      const clipboard = (
        navigator as {
          clipboard?: { writeText?: (text: string) => Promise<void> };
        }
      ).clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        throw new Error("Clipboard unavailable");
      }
      await clipboard.writeText(value);
      setCopied(true);
      if (resetTimer.current !== null) {
        clearTimeout(resetTimer.current);
      }
      resetTimer.current = setTimeout(() => {
        setCopied(false);
        resetTimer.current = null;
      }, COPIED_RESET_MS);
      announce(`${label} copied.`);
    } catch {
      setCopied(false);
      announce(`Could not copy ${label.toLowerCase()}.`);
    }
  };

  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)}>
      <span
        className={cn(
          "break-all text-sm font-medium text-foreground",
          mono && "font-mono",
        )}
      >
        {display ?? value}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11"
        onClick={() => {
          void handleCopy();
        }}
        aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
      >
        {copied ? (
          <Check className="size-4" aria-hidden="true" />
        ) : (
          <Copy className="size-4" aria-hidden="true" />
        )}
        <span>{copied ? "Copied" : "Copy"}</span>
      </Button>
      <span aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </span>
    </div>
  );
}
