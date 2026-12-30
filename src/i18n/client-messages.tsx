"use client";

import { NextIntlClientProvider, useLocale, useMessages } from "next-intl";
import { type ReactNode, useMemo } from "react";

// Editable catalogs include lists consumed via next-intl's raw() API.
type ClientMessage = string | ClientMessageCatalog | readonly ClientMessage[];
export type ClientMessageCatalog = { readonly [key: string]: ClientMessage };

export function ClientMessages({
  children,
  messages,
}: {
  children: ReactNode;
  messages: ClientMessageCatalog;
}) {
  const locale = useLocale();
  const shared = useMessages();
  // next-intl does not merge messages across providers. Keep the shell namespaces
  // without sending a second copy, and inherit the shell's time zone and `now`.
  const combined = useMemo(() => ({ ...shared, ...messages }), [shared, messages]);

  return (
    <NextIntlClientProvider locale={locale} messages={combined}>
      {children}
    </NextIntlClientProvider>
  );
}
