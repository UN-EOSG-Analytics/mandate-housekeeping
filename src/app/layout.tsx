import { Suspense } from "react";
import Footer from "@/components/core/Footer";
import { SITE_SUBTITLE, SITE_TITLE } from "@/components/core/Header";
import { AuthenticatedFeedbackButton } from "@/components/AuthenticatedFeedbackButton";
import { AnimatedLogo } from "@/components/AnimatedLogo";
import { ProductionAnalytics } from "@/components/core/ProductionAnalytics";
import { StagingRail } from "@/components/core/StagingRail";
import { deploymentEnvironment } from "@/lib/deployment/environment";
import { markTitle } from "@/lib/deployment/marks";
import type { Metadata, Viewport } from "next";
import { Roboto } from "next/font/google";
import "./globals.css";

// https://fonts.google.com/specimen/Roboto
// 100 (Thin), 300 (Light), 400 (Regular), 500 (Medium), 700 (Bold), 800 (ExtraBold), 900 (Black)
const roboto = Roboto({
  weight: ["100", "300", "400", "500", "700", "800", "900"],
  subsets: ["latin"],
});

// "[Staging] " before every tab title on staging, pages' own titles included
// (through the template); production's titles are unchanged. Static metadata,
// read when the server loads this module, so the head is rendered as before
// rather than streamed; every route is dynamic, so it is the running
// deployment's environment, not a build's.
const environment = deploymentEnvironment();
export const metadata: Metadata = {
  title: {
    template: markTitle(environment, "%s"),
    default: markTitle(environment, SITE_TITLE),
  },
  description: SITE_SUBTITLE,
  openGraph: {
    title: markTitle(environment, SITE_TITLE),
    description: SITE_SUBTITLE,
    type: "website",
    locale: "en_US",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#009edb",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${roboto.className} antialiased`}>
      <body className="flex min-h-screen flex-col bg-background">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:top-0 focus:left-0 focus:z-50 focus:rounded-br focus:bg-un-blue focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
        >
          Skip to main content
        </a>
        <StagingRail />
        <div id="main-content" className="flex flex-1 flex-col">
          {children}
        </div>
        <Footer />
        <AnimatedLogo />
        <Suspense fallback={null}>
          <AuthenticatedFeedbackButton />
        </Suspense>
        <ProductionAnalytics />
      </body>
    </html>
  );
}
