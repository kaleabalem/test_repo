"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";

/** Copy text to the clipboard, with a fallback for browsers that refuse the async clipboard. */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection method below.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/**
 * A button that copies exact text: a Claude for Chrome prompt or a memo.
 * Copying changes nothing in the app. It only puts text on the clipboard.
 */
export function CopyButton({
  text,
  label,
  copiedLabel = "Copied",
  copiedToast,
  children,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "onClick"> & {
  text: string;
  /** Accessible name when the button shows only an icon. */
  label?: string;
  copiedLabel?: string;
  /** Toast shown after a successful copy. */
  copiedToast?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  async function onCopy() {
    const ok = await copyText(text);
    if (!ok) {
      toast.error("The browser blocked the copy. Select the text and copy it by hand.");
      return;
    }
    setCopied(true);
    if (copiedToast) toast.success(copiedToast);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  }

  return (
    <Button type="button" onClick={onCopy} aria-label={label} title={label} data-copied={copied ? "true" : undefined} {...props}>
      {copied ? <Check /> : <Copy />}
      {children ? <span>{copied ? copiedLabel : children}</span> : null}
    </Button>
  );
}
