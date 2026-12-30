import {
  type AbstractIntlMessages,
  createTranslator,
  NextIntlClientProvider,
  useTranslations,
} from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import SettingsLayout from "@/app/[locale]/settings/layout";
import { RouteMessages } from "@/i18n/route-messages";
import type { AuthSession } from "@/lib/auth";
import en from "../../../messages/en";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn<() => Promise<AuthSession | null>>(),
  usePathname: vi.fn(() => "/en/settings/config"),
  redirect: vi.fn((href: string) => {
    throw new Error(href);
  }),
}));
vi.mock("@/lib/auth", () => ({ getSession: mocks.getSession }));
vi.mock("@/app/[locale]/dashboard/_components/dashboard-header", () => ({
  DashboardHeader: () => null,
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePathname: mocks.usePathname,
  redirect: mocks.redirect,
}));
vi.mock("next-intl/server", () => ({
  getMessages: async () => en,
  getTranslations: async ({ locale, namespace }: { locale: string; namespace: string }) =>
    createTranslator({ locale, messages: en as AbstractIntlMessages, namespace }),
}));

function SettingsHeading() {
  const t = useTranslations("settings.nav");
  return <h1>{t("config")}</h1>;
}

async function renderSettings() {
  const layout = await SettingsLayout({
    params: Promise.resolve({ locale: "en" }),
    children: <SettingsHeading />,
  });
  const tree = await RouteMessages(layout.props);
  const markup = renderToStaticMarkup(
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{ common: en.common, errors: en.errors }}
    >
      {tree}
    </NextIntlClientProvider>
  );
  return new DOMParser().parseFromString(markup, "text/html");
}

describe("settings route navigation", () => {
  beforeEach(() => {
    mocks.getSession.mockResolvedValue({ user: { role: "admin" } } as AuthSession);
  });

  test("renders one navigation per breakpoint, with active localized links and safe external links", async () => {
    const dom = await renderSettings();
    const navs = dom.querySelectorAll("nav");
    const [desktop, tablet, mobile] = Array.from(navs);
    expect(navs).toHaveLength(3);
    for (const nav of navs) {
      const active = nav.querySelector('a[aria-current="page"]');
      expect(active?.getAttribute("href")).toBe("/en/settings/config");
      expect(active?.textContent).toBe(en.settings.nav.config);
    }
    const apiDocs = desktop.querySelector('a[href="/api/v1/scalar"]');
    expect(apiDocs?.textContent).toBe(en.settings.nav.apiDocs);
    expect(apiDocs?.getAttribute("target")).toBe("_blank");
    expect(apiDocs?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(tablet.querySelector('a[href="/en/dashboard/audit-logs"]')).not.toBeNull();
    expect(mobile.querySelector('a[href="/en/settings/request-filters"]')).toBeNull();
    expect(dom.querySelector("main h1")?.textContent).toBe(en.settings.nav.config);
  });

  test.each([
    ["/en/settings/config/subpage", "location"],
    ["/en/settings/config-other", null],
  ] as const)("matches active navigation by segment: %s", async (pathname, current) => {
    mocks.usePathname.mockReturnValue(pathname);
    const dom = await renderSettings();
    for (const link of dom.querySelectorAll('a[href="/en/settings/config"]')) {
      expect(link.getAttribute("aria-current")).toBe(current);
    }
  });

  test.each([
    [null, "/ja/login"],
    [{ user: { role: "user" } } as AuthSession, "/ja/dashboard"],
  ] as const)("keeps settings access redirects", async (session, location) => {
    mocks.getSession.mockResolvedValue(session);
    await expect(
      SettingsLayout({ params: Promise.resolve({ locale: "ja" }), children: null })
    ).rejects.toThrow(location);
  });
});
