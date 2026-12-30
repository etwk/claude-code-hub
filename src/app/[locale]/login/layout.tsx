import type { ReactNode } from "react";
import { RouteMessages } from "@/i18n/route-messages";

export default async function LoginLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  return (
    <RouteMessages locale={locale} select={({ auth, customs }) => ({ auth, customs })}>
      {children}
    </RouteMessages>
  );
}
