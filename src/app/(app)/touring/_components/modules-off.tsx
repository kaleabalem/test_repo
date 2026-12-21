import { Music2 } from "lucide-react";
import Link from "next/link";

import { EmptyState, PageHeader, Section } from "@/components/app/page-header";
import { Button } from "@/components/ui/button";

/** Shown on every music and touring page when no client in scope has the modules turned on. */
export function ModulesOff({ title, clientName }: { title: string; clientName: string | null }) {
  return (
    <>
      <PageHeader title={title} />
      <Section>
        <EmptyState
          icon={<Music2 />}
          title={
            clientName
              ? `The music and touring modules are off for ${clientName}`
              : "No client in scope has the music and touring modules turned on"
          }
          description="Settlements, withholding, label advances, intercompany pairs and loan splits are for touring artists, so standard business clients stay clean. Turn the modules on in the client's settings."
          action={
            <Button asChild variant="outline" className="bg-card">
              <Link href="/clients">Open Clients and Entities</Link>
            </Button>
          }
        />
      </Section>
    </>
  );
}
