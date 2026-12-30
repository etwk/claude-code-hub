import {
  type AbstractIntlMessages,
  createTranslator,
  NextIntlClientProvider,
  useLocale,
  useNow,
  useTimeZone,
  useTranslations,
} from "next-intl";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import BigScreenLayout from "@/app/[locale]/internal/dashboard/big-screen/layout";
import DataGeneratorLayout from "@/app/[locale]/internal/data-gen/layout";
import LoginLayout from "@/app/[locale]/login/layout";
import MyUsageLayout from "@/app/[locale]/my-usage/layout";
import UsageDocLayout from "@/app/[locale]/usage-doc/layout";
import type { Locale } from "@/i18n/config";
import { RouteMessages } from "@/i18n/route-messages";
import type { AuthSession } from "@/lib/auth";
import en from "../../../messages/en";
import ja from "../../../messages/ja";
import ru from "../../../messages/ru";
import zhCN from "../../../messages/zh-CN";
import zhTW from "../../../messages/zh-TW";

const catalogs = { en, ja, ru, "zh-CN": zhCN, "zh-TW": zhTW };
const getSession = vi.hoisted(() => vi.fn<() => Promise<AuthSession | null>>(async () => null));
vi.mock("@/lib/auth", () => ({ getSession }));
vi.mock("next-intl/server", () => ({
  getMessages: async ({ locale }: { locale: Locale }) => catalogs[locale],
  getTranslations: async ({ locale, namespace }: { locale: Locale; namespace: string }) =>
    createTranslator({ locale, messages: catalogs[locale] as AbstractIntlMessages, namespace }),
}));

const now = new Date("2026-01-02T03:04:05Z");

async function renderScope(
  locale: Locale,
  layout: ReactElement<Parameters<typeof RouteMessages>[0]>,
  probe: ReactNode
) {
  const { common, errors } = catalogs[locale];
  const scoped = await RouteMessages({ ...layout.props, children: probe });
  const html = renderToStaticMarkup(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Tokyo"
      now={now}
      messages={{ common, errors }}
      onError={(error) => {
        throw error;
      }}
    >
      {scoped}
    </NextIntlClientProvider>
  );
  return new DOMParser().parseFromString(html, "text/html").body.textContent;
}

function LoginProbe({ error }: { error: string }) {
  const auth = useTranslations("auth");
  const customs = useTranslations("customs");
  const common = useTranslations("common");
  const errors = useTranslations("errors");
  return [
    auth(`errors.${error}`),
    customs("version.updateAvailable"),
    common("theme"),
    errors("INTERNAL_ERROR"),
    useLocale(),
    useTimeZone(),
    useNow().toISOString(),
  ].join("|");
}

function DocsProbe({ settingsKey }: { settingsKey: string }) {
  const usage = useTranslations("usage");
  const dashboard = useTranslations("dashboard.nav");
  const settings = useTranslations("settings");
  return [usage("pageTitle"), dashboard("documentation"), settings(settingsKey)].join("|");
}

function Probe({ namespace, id }: { namespace: string; id: string }) {
  return useTranslations(namespace)(id);
}

function layoutProps(locale: Locale) {
  return { params: Promise.resolve({ locale }), children: null };
}

describe("scoped client translations", () => {
  test.each(["en", "ja", "ru", "zh-CN", "zh-TW"] as const)(
    "login resolves dynamic errors and inherits shell config in %s",
    async (locale) => {
      const { auth, customs, common, errors } = catalogs[locale];
      const layout = await LoginLayout(layoutProps(locale));

      expect(await renderScope(locale, layout, <LoginProbe error="networkError" />)).toBe(
        [
          auth.errors.networkError,
          customs.version.updateAvailable,
          common.theme,
          errors.INTERNAL_ERROR,
          locale,
          "Asia/Tokyo",
          now.toISOString(),
        ].join("|")
      );
    }
  );

  test("public docs can resolve the documentation text", async () => {
    const layout = await UsageDocLayout(layoutProps("ja"));
    expect(await renderScope("ja", layout, <Probe namespace="usage" id="pageTitle" />)).toBe(
      ja.usage.pageTitle
    );
  });

  test("signed-in docs resolve shared navigation and dynamic settings submenu labels", async () => {
    getSession.mockResolvedValueOnce({ user: { role: "admin" } } as AuthSession);
    const layout = await UsageDocLayout(layoutProps("ja"));

    expect(await renderScope("ja", layout, <DocsProbe settingsKey="nav.apiDocs" />)).toBe(
      [ja.usage.pageTitle, ja.dashboard.nav.documentation, ja.settings.nav.apiDocs].join("|")
    );
  });

  test("My Usage keeps the shared provider-chain and IP detail dialog messages", async () => {
    getSession.mockResolvedValueOnce({
      user: { role: "user" },
      key: { canLoginWebUi: false },
    } as AuthSession);
    const layout = await MyUsageLayout(layoutProps("en"));
    const html = await renderScope(
      "en",
      layout,
      <>
        <Probe namespace="provider-chain" id="circuit.closed" />
        <Probe namespace="ipDetails" id="actions.copy" />
      </>
    );

    expect(html).toBe(`${en["provider-chain"].circuit.closed}${en.ipDetails.actions.copy}`);
  });

  test.each([
    [BigScreenLayout, "bigScreen", "pageTitle", en.bigScreen.pageTitle],
    [
      DataGeneratorLayout,
      "internal.dataGenerator",
      "params.title",
      en.internal.dataGenerator.params.title,
    ],
  ] as const)("keeps translations on internal route %s", async (layout, namespace, id, label) => {
    expect(
      await renderScope(
        "en",
        await layout(layoutProps("en")),
        <Probe namespace={namespace} id={id} />
      )
    ).toBe(label);
  });
});
