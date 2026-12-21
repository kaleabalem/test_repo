"use client";

import { FilePlus2 } from "lucide-react";
import { useRouter } from "next/navigation";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";

import { createPackageAction } from "./actions";

/** Starts the draft for an entity (or the Combined View) and opens the builder. Creating a draft sends nothing. */
export function BuildPackageButton({
  clientId,
  entityId,
  period,
  label = "Build package",
}: {
  clientId: string;
  /** Null for the Combined View. */
  entityId: string | null;
  period: string;
  label?: string;
}) {
  const { pending, run } = useAction();
  const router = useRouter();
  return (
    <Button
      size="sm"
      disabled={pending}
      data-action="build-package"
      onClick={() =>
        run(() => createPackageAction(clientId, entityId, period), {
          onDone: (data) => {
            if (data?.id) router.push(`/packages/${data.id}`);
          },
        })
      }
    >
      <FilePlus2 />
      {pending ? "Starting..." : label}
    </Button>
  );
}
