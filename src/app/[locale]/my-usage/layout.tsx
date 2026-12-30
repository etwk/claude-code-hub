import type { ReactNode } from "react";
import { RouteMessages } from "@/i18n/route-messages";
import { redirect } from "@/i18n/routing";
import { getSession } from "@/lib/auth";

export default async function MyUsageLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const session = await getSession({ allowReadOnlyAccess: true });

  if (!session) {
    return redirect({ href: "/login?from=/my-usage", locale });
  }

  if (session.user.role === "admin" || session.key.canLoginWebUi) {
    return redirect({ href: "/dashboard", locale });
  }

  // My Usage also renders the dashboard log table and its lazy detail dialogs.
  return (
    <RouteMessages
      locale={locale}
      select={({ myUsage, dashboard, ipDetails, "provider-chain": providerChain }) => ({
        myUsage,
        dashboard,
        ipDetails,
        "provider-chain": providerChain,
      })}
    >
      <div className="min-h-[var(--cch-viewport-height,100vh)] bg-background">
        <main className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-6">{children}</main>
      </div>
    </RouteMessages>
  );
}
