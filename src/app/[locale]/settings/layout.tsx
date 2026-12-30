import type { ReactNode } from "react";
import { RouteMessages } from "@/i18n/route-messages";
import { redirect } from "@/i18n/routing";

import { getSession } from "@/lib/auth";
import { DashboardHeader } from "../dashboard/_components/dashboard-header";
import { PageTransition } from "./_components/page-transition";
import { SettingsNav } from "./_components/settings-nav";
import { getTranslatedNavItems } from "./_lib/nav-items";

export default async function SettingsLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  // Await params to ensure locale is available in the async context
  const { locale } = await params;

  const session = await getSession();

  if (!session) {
    return redirect({ href: "/login", locale });
  }

  if (session.user.role !== "admin") {
    return redirect({ href: "/dashboard", locale });
  }

  // Get translated navigation items
  const translatedNavItems = await getTranslatedNavItems(locale);

  return (
    <RouteMessages locale={locale}>
      <div className="min-h-[var(--cch-viewport-height,100vh)] bg-background">
        <DashboardHeader session={session} locale={locale} />
        <main className="mx-auto w-full max-w-7xl px-4 py-6 md:px-6 md:py-8 pb-24 md:pb-8">
          <div className="lg:grid lg:gap-6 lg:grid-cols-[220px_1fr]">
            {/* One nav instance: sidebar in the grid, tabs above content, or fixed bottom bar. */}
            <div className="min-w-0 md:sticky md:top-16 md:z-10 lg:top-24 lg:z-auto lg:self-start">
              <SettingsNav items={translatedNavItems} />
            </div>
            <div className="min-w-0 space-y-6">
              <PageTransition>{children}</PageTransition>
            </div>
          </div>
        </main>
      </div>
    </RouteMessages>
  );
}
