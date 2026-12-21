"use client";

import { RotateCcw } from "lucide-react";
import { useState } from "react";

import { useAction } from "@/components/app/use-action";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

import { resetDemoDataAction } from "./actions";

/** Demo mode only: reseed the sample data, behind a confirmation. */
export function ResetDemoButton() {
  const { pending, run } = useAction();
  const [open, setOpen] = useState(false);

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" className="bg-card">
          <RotateCcw /> Reset demo data
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Reset the demo data?</AlertDialogTitle>
          <AlertDialogDescription>
            Every change made in this demo is discarded: uploads, hold decisions, rules, batches, questions, edits to clients and
            settings. The original sample data is loaded again. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Keep my changes</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={(e) => {
              e.preventDefault();
              run(() => resetDemoDataAction(), { onDone: () => setOpen(false) });
            }}
          >
            {pending ? "Resetting..." : "Reset demo data"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
