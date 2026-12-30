import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { RouteMessages } from "@/i18n/route-messages";

type BigScreenParams = { locale: string };

export async function generateMetadata({
  params,
}: {
  params: Promise<BigScreenParams> | BigScreenParams;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "bigScreen" });
  return {
    title: t("pageTitle"),
    description: t("pageDescription"),
  };
}

export default async function BigScreenLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<BigScreenParams>;
}) {
  const { locale } = await params;
  return (
    <RouteMessages locale={locale} select={({ bigScreen }) => ({ bigScreen })}>
      {children}
    </RouteMessages>
  );
}
