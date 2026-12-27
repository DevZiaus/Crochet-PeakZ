"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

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
 * polite live region. No role="status" is used so pages can keep one primary
 * status live region.
 */
export function CopyableValue({
  value,
  label,
  display,
  mono = false,
  className,
}: CopyableValueProps) {
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState("");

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
      setAnnouncement(`${label} copied.`);
    } catch {
      setCopied(false);
      setAnnouncement(`Could not copy ${label.toLowerCase()}.`);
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
