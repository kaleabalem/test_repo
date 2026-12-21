import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { PageHeader } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { db } from "@/lib/db";
import { formatTimestamp, periodLabel } from "@/lib/format";
import { loadPackageData } from "@/lib/services/packages";

import { PackageBuilder } from "./builder";

export const metadata: Metadata = { title: "Package Builder" };

/** A name that already ends in a period ("Co.") does not get a second one when it closes a sentence. */
const endSentence = (text: string) => `${text.trim().replace(/\.+$/, "")}.`;

export default async function PackageBuilderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const store = await db();
  const pkg = await store.get("financial_packages", id);
  if (!pkg) notFound();
  const data = await loadPackageData(store, pkg);
  const sent = pkg.status === "sent";

  return (
    <>
      <PageHeader
        eyebrow={
          <Link href="/packages" className="inline-flex items-center gap-1 hover:text-foreground">
            <ArrowLeft className="size-3.5" aria-hidden />
            Packages
          </Link>
        }
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{data.title}</span>
            {data.combined ? <Pill tone="idle">Combined View</Pill> : null}
            {sent ? (
              <Pill tone="ok" solid>
                Sent
              </Pill>
            ) : (
              <Pill tone="idle">Draft</Pill>
            )}
            {data.preliminary ? <Pill tone="warn">Preliminary</Pill> : null}
          </span>
        }
        description={
          data.combined
            ? `${periodLabel(data.period, { long: true })} financial package for ${data.entities.map((e) => e.short_name).join(", ")}. This Combined View is the only place intercompany lines are eliminated. Every figure comes from the uploaded QBO reports.`
            : `${endSentence(`${periodLabel(data.period, { long: true })} financial package for ${data.client.name}`)} One entity only. Every figure comes from the uploaded QBO reports.`
        }
        actions={
          sent ? (
            <span className="text-xs text-muted-foreground">
              Sent <span className="num">{formatTimestamp(pkg.sent_at, data.timezone)}</span>
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">
              Last edited <span className="num">{formatTimestamp(pkg.updated_at, data.timezone)}</span>
            </span>
          )
        }
      />
      <PackageBuilder key={`${pkg.id}:${pkg.status}`} data={data} />
    </>
  );
}
