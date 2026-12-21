"use client";

import { useRouter } from "next/navigation";
import { useCallback, useTransition } from "react";
import { toast } from "sonner";

import type { ActionResult } from "@/lib/action";

/**
 * Run a server action from a client component: shows a pending state, toasts the
 * result and refreshes the page data.
 *
 *   const { pending, run } = useAction();
 *   <Button disabled={pending} onClick={() => run(() => approveHold(id))}>Approve</Button>
 */
export function useAction() {
  const [pending, start] = useTransition();
  const router = useRouter();

  const run = useCallback(
    <T,>(
      fn: () => Promise<ActionResult<T>>,
      opts: { onDone?: (data: T | undefined) => void; onError?: (error: string) => void; silent?: boolean } = {},
    ) => {
      start(async () => {
        let res: ActionResult<T>;
        try {
          res = await fn();
        } catch (err) {
          res = { ok: false, error: err instanceof Error ? err.message : "Something went wrong." };
        }
        if (res.ok) {
          if (res.message && !opts.silent) toast.success(res.message);
          opts.onDone?.(res.data);
          router.refresh();
        } else {
          toast.error(res.error);
          opts.onError?.(res.error);
        }
      });
    },
    [router],
  );

  return { pending, run };
}
