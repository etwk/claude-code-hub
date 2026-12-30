"use client";

import {
  type AbstractIntlMessages,
  NextIntlClientProvider,
  useLocale,
  useMessages,
} from "next-intl";
import { type ReactNode, useMemo } from "react";

export function ClientMessages({
  children,
  messages,
}: {
  children: ReactNode;
  messages: AbstractIntlMessages;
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
