"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/touring/settlements", label: "Show Settlements" },
  { href: "/touring/withholding", label: "Withholding Tax" },
  { href: "/touring/advances", label: "Label Advances" },
  { href: "/touring/intercompany", label: "Intercompany" },
  { href: "/touring/loans", label: "Loans and Splits" },
];

/**
 * The five music and touring tools, one tap apart, for screens where the
 * sidebar is collapsed. On a desktop the sidebar already lists them.
 */
export function TouringNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Music and touring" className="no-print scroll-thin -mx-1 mb-5 overflow-x-auto px-1 lg:hidden">
      <ul className="flex w-max items-center gap-1 rounded-lg border border-border bg-card p-1">
        {TABS.map((tab) => {
          const active = pathname === tab.href || pathname.startsWith(`${tab.href}/`);
          return (
            <li key={tab.href}>
              <Link
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-7 items-center rounded-md px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors",
                  active ? "bg-primary text-primary-foreground" : "text-foreground/70 hover:bg-accent hover:text-foreground",
                )}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
