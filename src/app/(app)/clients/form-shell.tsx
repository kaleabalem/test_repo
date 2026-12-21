"use client";

import { useCallback, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

import { FormError } from "./form-kit";

/**
 * The frame every registry and settings edit form opens in: a dialog for short
 * forms, a side sheet for long ones. The form inside is mounted only while the
 * frame is open, so it always starts from the saved values.
 *
 * A click outside does not close it. A half-typed entity form is too easy to
 * lose that way. Cancel, the close button and Escape all still work.
 */
export function FormOverlay({
  kind = "dialog",
  trigger,
  children,
}: {
  kind?: "dialog" | "sheet";
  trigger: React.ReactNode;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  if (kind === "sheet") {
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>{trigger}</SheetTrigger>
        <SheetContent
          onInteractOutside={(e) => e.preventDefault()}
          className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
        >
          {children(close)}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        onInteractOutside={(e) => e.preventDefault()}
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
      >
        {children(close)}
      </DialogContent>
    </Dialog>
  );
}

/** Header, scrolling fields and a fixed footer with Cancel and Save. */
export function FormBody({
  title,
  description,
  submitLabel,
  pending,
  error,
  onSubmit,
  onCancel,
  className,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  submitLabel: string;
  pending: boolean;
  /** Why the server refused the last save, if it did. */
  error: string | null;
  onSubmit: () => void;
  onCancel: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <form
      noValidate
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <div className="border-b border-border px-4 py-3.5 pr-12">
        <DialogTitle className="text-base leading-snug font-semibold">{title}</DialogTitle>
        {description ? <DialogDescription className="mt-1 text-[13px]">{description}</DialogDescription> : null}
      </div>
      <div className={cn("scroll-thin min-h-0 flex-1 space-y-6 overflow-y-auto px-4 py-4", className)}>{children}</div>
      <div className="space-y-3 border-t border-border bg-muted/50 px-4 py-3">
        <FormError message={error} />
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" className="bg-card" onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? "Saving..." : submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}
