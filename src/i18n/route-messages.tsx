import type { AbstractIntlMessages } from "next-intl";
import { getMessages } from "next-intl/server";
import type { ReactNode } from "react";
import type englishMessages from "../../messages/en";
import { ClientMessages } from "./client-messages";

type Catalog = typeof englishMessages;
type RouteCatalog = Omit<Catalog, "common" | "errors">;

/** Opt in to complete client namespaces; server translations still use the full catalog. */
export async function RouteMessages({
  children,
  locale,
  select,
}: {
  children: ReactNode;
  locale: string;
  select?: (catalog: RouteCatalog) => AbstractIntlMessages;
}) {
  const catalog = (await getMessages({ locale })) as Catalog;
  if (select) {
    return <ClientMessages messages={select(catalog)}>{children}</ClientMessages>;
  }

  // Dashboard and settings share many nested and lazy UI components. Keep their
  // catalog intact rather than try to track each component's translation keys.
  const { common, errors, ...messages } = catalog;
  return <ClientMessages messages={messages}>{children}</ClientMessages>;
}
