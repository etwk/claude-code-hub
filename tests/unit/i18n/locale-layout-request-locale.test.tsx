import type { AbstractIntlMessages } from "next-intl";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, test, vi } from "vitest";
import RootLayout from "@/app/[locale]/layout";

const nextIntlMocks = vi.hoisted(() => ({
  provider: vi.fn(({ children }: { children: ReactNode }) => children),
  getMessages: vi.fn(async () => ({
    common: { theme: "Theme" },
    errors: { INTERNAL_ERROR: "Try again later" },
    dashboard: { nav: { dashboard: "Dashboard" } },
  })),
  setRequestLocale: vi.fn(),
}));

vi.mock("next-intl", () => ({
  NextIntlClientProvider: nextIntlMocks.provider,
}));

vi.mock("next-intl/server", () => ({
  getMessages: nextIntlMocks.getMessages,
  setRequestLocale: nextIntlMocks.setRequestLocale,
}));

const requestHeaders = vi.hoisted(() => ({
  headers: vi.fn(async () => new Headers()),
}));

vi.mock("next/headers", () => requestHeaders);

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
}));

vi.mock("@/components/customs/footer", () => ({
  Footer: () => null,
}));

vi.mock("@/components/ui/sonner", () => ({
  Toaster: () => null,
}));

vi.mock("@/lib/layout-site-metadata", () => ({
  resolveDefaultLayoutTimeZone: vi.fn(async () => "UTC"),
  resolveDefaultSiteMetadataSource: vi.fn(async () => null),
}));

vi.mock("@/lib/public-status/layout-metadata", () => ({
  resolveLayoutTimeZone: vi.fn(async () => "Asia/Tokyo"),
  resolveSiteMetadataSource: vi.fn(async () => null),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    error: vi.fn(),
  },
}));

vi.mock("@/app/providers", () => ({
  AppProviders: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/app/globals.css", () => ({}));

type ProviderElement = ReactElement<{ children?: ReactNode; messages?: AbstractIntlMessages }>;

function findProviderElement(node: ReactNode): ProviderElement | null {
  if (!node || typeof node !== "object") {
    return null;
  }

  if (!("props" in node)) {
    return null;
  }

  const element = node as ProviderElement;

  if (element.type === nextIntlMocks.provider) {
    return element;
  }

  const children = element.props.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const match = findProviderElement(child);
      if (match) return match;
    }
    return null;
  }

  return findProviderElement(children);
}

describe("locale root layout", () => {
  test("pins next-intl request locale and provider locale to the route segment", async () => {
    const tree = await RootLayout({
      children: <main />,
      params: Promise.resolve({ locale: "en" }),
    });

    expect.soft(nextIntlMocks.setRequestLocale).toHaveBeenCalledWith("en");
    expect(nextIntlMocks.getMessages).toHaveBeenCalledWith({ locale: "en" });

    const provider = findProviderElement(tree);
    expect.soft(provider?.props).toMatchObject({
      locale: "en",
      timeZone: "UTC",
      now: expect.any(Date),
    });
    expect(provider?.props.messages).toEqual({
      common: { theme: "Theme" },
      errors: { INTERNAL_ERROR: "Try again later" },
    });
  });

  test("keeps the public status time zone and shared messages without serializing status labels twice", async () => {
    requestHeaders.headers.mockResolvedValueOnce(new Headers({ "x-cch-public-status": "1" }));
    const tree = await RootLayout({
      children: <main />,
      params: Promise.resolve({ locale: "ja" }),
    });

    expect(findProviderElement(tree)?.props).toMatchObject({
      locale: "ja",
      timeZone: "Asia/Tokyo",
      messages: { common: { theme: "Theme" }, errors: { INTERNAL_ERROR: "Try again later" } },
    });
  });

  test("rejects an unsupported route locale without loading messages", async () => {
    nextIntlMocks.getMessages.mockClear();
    await expect(
      RootLayout({ children: <main />, params: Promise.resolve({ locale: "de" }) })
    ).rejects.toThrow("notFound");
    expect(nextIntlMocks.getMessages).not.toHaveBeenCalled();
  });
});
